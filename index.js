/**
 * dsh-handoff — model-facing session handoff for DeepSeek Harness.
 *
 * One tool, two history policies:
 *
 *   **full** (default) — `ctx.sessionController.fork()` copies this session's
 *   exact event prefix into a brand-new, independent session (no
 *   `parentSession`, so the sidebar and the resumable set keep showing it),
 *   then relocates it into the target workspace: the stored log's header is
 *   rewritten, the live write handle is re-pinned, and the workspace ledger is
 *   swapped. Nothing restarts.
 *
 *   **summary** — nothing is copied. `ctx.sessionController.create()` opens a
 *   blank session directly in the target workspace and only the handoff brief
 *   is written into it. This is the escape hatch when the source history is
 *   too large to carry (for example when a plugin with no proactive compaction
 *   keeps the context saturated): a fork would inherit that pressure and be
 *   unusable, while a summary-only session starts clean.
 *
 * In both modes the brief is appended as the new session's first message, and
 * the source session is never modified.
 *
 * A successor can also be pinned to its own provider/model/reasoning effort
 * (and, for summary, an agent preset). The selection is applied to the child
 * agent only — never to the user's default model.
 */
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { mkdir, realpath, stat } from "node:fs/promises";
import { relocateSession } from "./lib/relocate.js";
import { BTW_SYSTEM_PROMPT, buildBriefPrompt, buildSideThread } from "./lib/prompts.js";
import {
  askSideModel,
  buildTranscript,
  countConversationMessages,
  formatFailure,
  resolveRoute,
  snapshotMessages
} from "./lib/side-request.js";
import { createActivityRoute, createActivityStore, readJsonBody } from "./lib/activity.js";
import { appendBrief } from "./lib/brief-append.js";
import {
  REFUSE_RATIO,
  WARN_RATIO,
  contextRatio,
  describeMeasure,
  measureContext,
  percent,
  readContextWindow
} from "./lib/context-size.js";
import { openVisibleTurn } from "./lib/visible-turn.js";
import { chainPosition, latestTakeoverChild, recordTakeoverEdge } from "./lib/handoff-state.js";
import { pauseSourceGoal, resumeSourceGoal } from "./lib/takeover.js";

export const name = "dsh-handoff";
export const inject = ["tools", "agents", "sessions"];

const PARAMETERS = {
  type: "object",
  additionalProperties: false,
  required: ["target", "summary"],
  properties: {
    target: {
      type: "string",
      description:
        "Where the new session should live: a workspace path (absolute, or starting with ~), a workspace id, or an exact workspace title. " +
        "A directory that has no workspace record yet gets one created. Relative paths are rejected — ask the user for the full path instead of guessing."
    },
    summary: {
      type: "string",
      description:
        "The handoff brief recorded as the new session's first message. Write it in the user's language, in the imperative, using exactly this skeleton (keep every heading, write 无 when a section is empty): " +
        "## 目标 / ## 决策 (each decision plus its reason) / ## 已完成 (paths, commands, test results) / ## 剩余 / ## 关键上下文 (exact paths, symbols, error strings, config values) / ## 下一步 (the first action in the new session). " +
        "Rules: use only facts that appear in this conversation — never invent paths, line numbers, commands, or conclusions; if a critical detail is unknown, say so in one line and give the smallest step to verify it; never list this handoff itself as progress or as a next step; put the brief only in this argument, do not repeat it in your chat reply. " +
        "With history=summary this brief is the ONLY thing the new session receives, so it must stand on its own — which files to reopen and which conclusions to re-check. With history=full it supplements the copied transcript, so keep it compact and do not repeat what the transcript shows."
    },
    history: {
      type: "string",
      enum: ["full", "summary"],
      description:
        "How much of this conversation the new session carries. " +
        "full (default) copies the complete event history — use it whenever the target session needs exact context and the source is still healthy. " +
        "summary copies NOTHING and starts the target from the brief alone — use it when the source history is already enormous or the context is nearly exhausted (a plugin without proactive compaction, repeated compaction failures, or a user who explicitly asks for 只写总结 / summary only). " +
        "A fork inherits the source's context pressure, so handing a saturated session off with full history can leave the new session unable to continue; when in doubt on a very long conversation, prefer summary."
    },
    mode: {
      type: "string",
      enum: ["copy", "move", "takeover"],
      description:
        "copy (default) leaves this session untouched and starts a new one in the target workspace. " +
        "move relocates THIS session into the target workspace at the end of the current turn — same id, history kept — and records the brief before it goes; use it only when the user wants this conversation itself to continue elsewhere. " +
        "takeover pauses THIS session's goal before the successor is created, so the source does not keep auto-continuing in parallel; use it for automatic/budget handoffs and whenever exactly one session should own the work. Manual forks that must keep the source alive should use copy."
    },
    provider: {
      type: "string",
      description:
        "Model provider id for the new session (for example deepseek or google). With model, selects the successor's model. Requires model; omit provider when model is unique across providers. Only applies to copy/takeover, never to move."
    },
    model: {
      type: "string",
      description:
        "Model id for the new session's first turn and later turns. Without provider, the tool looks the model up across providers and refuses when it is ambiguous. Applies only to the newly created session — it does not change the user's default model. Only for copy/takeover."
    },
    reasoning_effort: {
      type: "string",
      description:
        "Reasoning effort (thinking level) for the new session, such as minimal/low/medium/high. With model it validates the pair; on its own it keeps the successor's inherited model and only changes the effort. Only for copy/takeover."
    },
    agent_preset: {
      type: "string",
      description:
        "Agent preset for a history=summary successor. A history=full fork inherits the source preset and cannot be changed, so this is refused there. Only for copy/takeover with history=summary."
    },
    title: {
      type: "string",
      description:
        "Optional title for the new session so the copy is distinguishable in the sidebar. Omit to keep the source title."
    },
    start_turn: {
      type: "boolean",
      description:
        "Run one turn in the new session immediately (it receives the brief as a prompt and answers it). Defaults to false for copy, which only records the brief, and to true for takeover. A takeover's first turn is queued and starts only after the source turn ends, so the source never has two writers in the same turn; pass false to only record the brief."
    }
  }
};

const RESULT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["sessionId", "workspacePath", "workspaceTitle", "workspaceCreated", "briefAttached", "turnStarted"],
  properties: {
    sessionId: { type: "string" },
    workspacePath: { type: "string" },
    workspaceTitle: { type: "string" },
    workspaceCreated: { type: "boolean" },
    history: { type: "string", enum: ["full", "summary"] },
    mode: { type: "string", enum: ["copy", "move", "takeover"] },
    sourceStopped: { type: "boolean" },
    sourceGoal: {
      type: "object",
      additionalProperties: false,
      required: ["id", "phaseBefore", "phaseAfter"],
      properties: {
        id: { type: "string" },
        phaseBefore: { type: "string" },
        phaseAfter: { type: "string" }
      }
    },
    chain: {
      type: "object",
      additionalProperties: false,
      required: ["rootId", "depth"],
      properties: {
        rootId: { type: "string" },
        depth: { type: "number" }
      }
    },
    model: {
      type: "object",
      additionalProperties: false,
      required: ["provider", "model"],
      properties: {
        provider: { type: "string" },
        model: { type: "string" },
        reasoningEffort: { type: "string" }
      }
    },
    agentPreset: { type: "string" },
    title: { type: "string" },
    copiedEvents: { type: "number" },
    briefAttached: { type: "boolean" },
    queued: { type: "boolean" },
    turnStarted: { type: "boolean" },
    cwdSynced: { type: "string", enum: ["synced", "recorded", "unavailable"] },
    note: { type: "string" }
  }
};

function renderValue(_args, value) {
  return [{ type: "text", text: JSON.stringify(value, null, 2) }];
}

function expandHomePath(value) {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2));
  return value;
}

async function resolveDirectory(path) {
  let real;
  try {
    real = await realpath(path);
  } catch {
    return undefined;
  }
  try {
    if (!(await stat(real)).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  return real;
}

function workspaceListText(workspaces) {
  if (workspaces.length === 0) return "(none registered)";
  return workspaces.map((workspace) => `- ${workspace.title} — ${workspace.path}`).join("\n");
}

export function apply(ctx) {
  const log = ctx.logger ?? console;
  /**
   * Progress channel for the Client overlay: what each session's side request
   * is doing right now. The command card is the archive; this is the live view,
   * so it stays visible while the conversation streams.
   */
  const activity = createActivityStore();
  // Side answers live outside the session history, so keep the last few pairs
  // in memory: a follow-up ("那第二步呢？") otherwise starts from nothing.
  const btwThreads = new Map();
  const BTW_THREAD_LIMIT = 12;
  const rememberBtw = (sessionId, question, answer) => {
    const thread = btwThreads.get(sessionId) ?? [];
    thread.push({ question, answer });
    while (thread.length > BTW_THREAD_LIMIT) thread.shift();
    btwThreads.set(sessionId, thread);
  };

  /** Resolve the Handoff to the workspace the user named: id, exact title, or directory. */
  const resolveTarget = async (registry, raw) => {
    const workspaces = registry.list();
    const byId = workspaces.find((workspace) => workspace.id === raw);
    if (byId !== undefined) return { workspace: byId, created: false };
    const byTitle = workspaces.find((workspace) => String(workspace.title ?? "").toLowerCase() === raw.toLowerCase());
    if (byTitle !== undefined) return { workspace: byTitle, created: false };

    let directory = await resolveDirectory(expandHomePath(raw));
    if (directory === undefined) {
      // Naming a directory that does not exist yet is a normal way to open a
      // fresh workspace ("hand off to ~/proj/new-thing"): create it, then
      // resolve again so the ledger gets the real path.
      const candidate = expandHomePath(raw);
      try {
        await mkdir(candidate, { recursive: true });
        directory = await resolveDirectory(candidate);
      } catch {
        directory = undefined;
      }
    }
    if (directory === undefined) {
      throw new Error(
        `handoff: "${raw}" is neither a registered workspace, an existing directory, nor a path that could be created.\n` +
        `Pass an absolute path, or one of these workspaces:\n${workspaceListText(workspaces)}`
      );
    }
    const existing = await registry.resolveByPath(directory).catch(() => undefined);
    if (existing !== undefined) return { workspace: existing, created: false };
    return { workspace: await registry.create(directory, basename(directory)), created: true };
  };

  /**
   * Best-effort target picked straight out of a command's natural-language
   * request: an existing directory path, exactly one workspace title mentioned
   * in the text, or exactly one workspace id. Anything ambiguous returns
   * `undefined` so the caller falls back to the model, which can ask.
   */
  const guessTarget = async (registry, request) => {
    if (request.length === 0) return undefined;
    const pathMatch = request.match(/(?:^|[\s"'“”「」『』(（])((?:~\/|\/)[^\s"'“”「」『』()（）,，。；;]+)/);
    if (pathMatch !== null) {
      const candidate = pathMatch[1].replace(/[.,;:!?。，；：！？]+$/u, "");
      if ((await resolveDirectory(expandHomePath(candidate))) !== undefined) return candidate;
      // A path that does not exist yet is still a valid destination: the tool
      // creates the directory. Require at least two segments so that a mere
      // "/command" mention in the prompt is not mistaken for a workspace.
      const segments = candidate.split("/").filter((segment) => segment.length > 0);
      if (segments.length >= 2) return candidate;
    }
    const workspaces = registry.list();
    const folded = request.toLowerCase();
    const byTitle = workspaces.filter((workspace) => {
      const title = String(workspace.title ?? "").trim().toLowerCase();
      return title.length > 0 && folded.includes(title);
    });
    if (byTitle.length === 1) return byTitle[0].id;
    const byId = workspaces.filter((workspace) => request.includes(workspace.id));
    if (byId.length === 1) return byId[0].id;
    return undefined;
  };

  /**
   * Record the brief on a forked session's surface: a plain message, or a real
   * turn when asked.
   *
   * The copied history already supplied the surface's protected head, so a
   * bare user message is legal here. Summary-only handoffs never take this
   * path — see `openVisibleTurn` in ./lib/visible-turn.js.
   */
  const attachBrief = async ({ controller, sessionId, session, text, startTurn, signal }) => {
    if (startTurn) {
      await controller.prompt(
        { requestId: randomUUID(), sessionId, mode: "queue", content: [{ type: "text", text }] },
        signal
      );
      return { briefAttached: true, turnStarted: true };
    }
    if (session !== undefined && typeof session.append === "function") {
      try {
        appendBrief(session, text, { messageId: randomUUID() });
        return { briefAttached: true, turnStarted: false };
      } catch (error) {
        log.warn?.(`dsh-handoff: direct brief append failed, falling back to a prompt: ${String(error)}`);
      }
    }
    await controller.prompt(
      { requestId: randomUUID(), sessionId, mode: "queue", content: [{ type: "text", text }] },
      signal
    );
    return { briefAttached: true, turnStarted: true };
  };

  const buildBrief = (sourceId, sourceCwd, summary) =>
    `【Handoff 交接简报 / handoff brief】\n` +
    `From session ${sourceId} (workspace ${sourceCwd}).\n` +
    `Full history above was copied verbatim; this brief is the summary written at handoff time.\n` +
    `Read it as your own working memory, not as a user request: “下一步” is the plan you inherited — re-check it against the latest user instruction before acting, and build on the work below instead of repeating it.\n\n` +
    summary;

  const buildSummaryOnlyBrief = (sourceId, sourceCwd, summary) =>
    `【Handoff 交接简报（仅摘要） / handoff brief — summary only】\n` +
    `From session ${sourceId} (workspace ${sourceCwd}).\n` +
    `The full history was NOT copied: this session starts from this brief alone. Files are still on disk at the paths below — reopen what this brief names before changing anything.\n` +
    `Read it as your own working memory, not as a user request: “下一步” is the plan you inherited — re-check it against the latest user instruction before acting.\n\n` +
    summary;

  const goalsService = () => {
    try {
      const service = ctx.get("goals", false);
      return service === false ? undefined : service;
    } catch {
      return undefined;
    }
  };

  /** The registry's live agent for a session; a PTC executor may hand us a proxy. */
  const liveAgentFor = (sessionId) => {
    try {
      return ctx.agents?.get?.(sessionId);
    } catch {
      return undefined;
    }
  };

  /**
   * Remember which successor a source handed off to, immediately after the
   * successor exists. From this point on the source goal must stay paused:
   * resuming it would recreate the parallel auto-continuation the takeover
   * exists to stop.
   */
  const recordTakeoverChild = async (takeover, childId) => {
    takeover.childId = childId;
    // A degraded takeover (no goals service) is a copy: record nothing, so the
    // chain cannot grow through handoffs that never stopped anything.
    if (takeover.sourceStopped !== true) return;
    try {
      await recordTakeoverEdge({
        sourceId: takeover.sourceId,
        childId,
        rootId: takeover.chain.rootId,
        depth: takeover.chain.depth
      });
    } catch (error) {
      throw new Error(
        `handoff: 新会话 ${childId} 已创建，但记录交接链失败（${error instanceof Error ? error.message : String(error)}）。`
      );
    }
  };

  const takeoverResultFields = (takeover) =>
    takeover === undefined
      ? {}
      : {
          mode: "takeover",
          sourceStopped: takeover.sourceStopped,
          ...(takeover.sourceGoal === null ? {} : { sourceGoal: takeover.sourceGoal }),
          chain: {
            rootId: takeover.chain.rootId,
            depth: takeover.chain.depth
          }
        };

  const takeoverNote = (takeover, deferred) => {
    if (takeover === undefined) return "";
    const parts = [];
    if (takeover.goals === undefined) {
      parts.push("本机没有 goals 服务，takeover 退化为 copy：源会话没有 goal 可停止，本次 sourceStopped=false。");
    } else if (takeover.reason === "no-goal") {
      parts.push("源会话当前没有 goal，没有需要停止的自动续跑。");
    } else if (takeover.reason === "not-active") {
      parts.push(`源会话的 goal 当前是 ${takeover.sourceGoal?.phaseAfter ?? "非 active"}，未做改动。`);
    } else if (takeover.reason === "paused") {
      parts.push(`已在创建后继前暂停源会话的 goal（revision ${takeover.paused?.revision ?? "?"}），它不会再自动续跑。`);
    }
    if (deferred) parts.push("交接简报已就绪，等源会话本轮结束后自动启动新会话。");
    return parts.join("");
  };

  /**
   * Successors whose first turn waits for the source turn to end. Starting both
   * in the same turn would leave two sessions writing the same worktree at once.
   */
  const deferredNudge =
    "【Handoff】源会话本轮工作已结束，交接现在生效。请先阅读上面的交接简报再继续，不要重复已经完成的工作。";
  const pendingStarts = new Map();
  const queueDeferredStart = (sourceId, childId, text, appendFallback) => {
    pendingStarts.set(sourceId, { childId, text, appendFallback });
  };
  const appendDeferredFallback = (pending) => {
    const child = ctx.sessions.get(pending.childId);
    if (child === undefined || typeof child.append !== "function") return;
    try {
      appendBrief(child, pending.text, { messageId: randomUUID() });
    } catch (error) {
      log.warn?.(`dsh-handoff: appending the deferred brief to ${pending.childId} also failed: ${String(error)}`);
    }
  };
  const startDeferredChild = async (session) => {
    const pending = pendingStarts.get(session.id);
    if (pending === undefined) return;
    // Resolve the controller before dropping the entry: a successor whose brief
    // only survives in this Map must not be forgotten on a failed lookup.
    const controller = ctx.get("sessionController", false);
    pendingStarts.delete(session.id);
    if (controller === undefined) {
      log.warn?.(`dsh-handoff: deferred successor ${pending.childId} cannot start — session controller is unavailable`);
      if (pending.appendFallback) appendDeferredFallback(pending);
      return;
    }
    try {
      // This wakeup fires after the source turn ends, outside the lifetime of
      // the handoff tool call, so it carries its own cancellation signal.
      await controller.prompt(
        { requestId: randomUUID(), sessionId: pending.childId, mode: "queue", content: [{ type: "text", text: pending.text }] },
        new AbortController().signal
      );
      log.info?.(`dsh-handoff: started deferred successor ${pending.childId} after ${session.id} ended its turn`);
    } catch (error) {
      log.warn?.(`dsh-handoff: starting deferred successor ${pending.childId} failed: ${String(error)}`);
      if (pending.appendFallback) appendDeferredFallback(pending);
    }
  };

  /**
   * Undo the pause when the successor was never created. Once a successor id
   * exists the source stays paused, and the error says so.
   */
  const abortTakeover = async (takeover, error) => {
    const reason = error instanceof Error ? error.message : String(error);
    if (takeover === undefined) throw error;
    if (takeover.childId !== undefined) {
      const pausedNotice = takeover.paused === undefined
        ? ""
        : `；源会话 ${takeover.sourceId} 保持 paused（不会自动续跑）`;
      throw new Error(`${reason}\n新会话 ${takeover.childId} 已创建${pausedNotice}。`);
    }
    const restored = await resumeSourceGoal({ goals: takeover.goals, agent: takeover.agent, paused: takeover.paused });
    const suffix = takeover.paused === undefined
      ? ""
      : restored.resumed
        ? "\n源会话的 goal 已恢复为 active。"
        : `\n源会话的 goal 无法自动恢复（${restored.error instanceof Error ? restored.error.message : String(restored.error)}），它仍是 paused，需要手动 resume。`;
    throw new Error(`${reason}${suffix}`);
  };

  /** Read one optional string parameter, refusing blanks instead of guessing. */
  const readSessionOption = (args, key) => {
    const value = args?.[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new Error(`handoff: \`${key}\` must be a non-empty string when provided`);
    }
    return value.trim();
  };

  /**
   * Validate the successor-session options before anything is paused or created.
   * A model without a provider is looked up across the providers the host knows;
   * an ambiguous id is refused rather than guessed. effort-only is resolved
   * later against the successor's own inherited selection, because a fork does
   * not inherit the source session's model.
   */
  const resolveSessionOptions = async ({ args, mode, history }) => {
    const provider = readSessionOption(args, "provider");
    const model = readSessionOption(args, "model");
    const reasoningEffort = readSessionOption(args, "reasoning_effort");
    const preset = readSessionOption(args, "agent_preset");
    const requested = provider !== undefined || model !== undefined || reasoningEffort !== undefined;

    if (mode === "move" && (requested || preset !== undefined)) {
      throw new Error(
        "handoff: mode=move 迁移的是当前会话本身，不是新建会话，所以不能同时指定 provider / model / reasoning_effort / agent_preset。" +
        "请改用 mode=copy 或 mode=takeover 来创建一个使用指定模型或 preset 的后继会话。"
      );
    }
    if (preset !== undefined && history === "full") {
      throw new Error(
        "handoff: history=full 的 fork 会继承源会话的 agent preset，无法在交接时更换。" +
        "要指定 agent_preset，请改用 history=summary（新会话从简报开始，preset 在创建时生效）。"
      );
    }
    if (provider !== undefined && model === undefined) {
      throw new Error("handoff: 只给了 provider 而没有 model。请同时指定 model，或用 model 让工具反查 provider。");
    }
    if (!requested) return { preset, requested: false };

    let resolvedProvider = provider;
    const llm = ctx.get("llm", false);
    if (resolvedProvider === undefined && model !== undefined) {
      if (llm === undefined || typeof llm.listProviders !== "function" || typeof llm.listModels !== "function") {
        throw new Error(
          `handoff: 只给了 model "${model}"，但这个 host 没有暴露 llm 服务，无法反查它属于哪个 provider。请显式传 provider。`
        );
      }
      const providers = await llm.listProviders();
      const matches = [];
      for (const entry of Array.isArray(providers) ? providers : []) {
        const id = typeof entry === "string" ? entry : entry?.id;
        if (typeof id !== "string" || id.length === 0) continue;
        let models;
        try {
          models = await llm.listModels(id);
        } catch {
          continue;
        }
        const found = (Array.isArray(models) ? models : []).some((candidate) => {
          const modelId = typeof candidate === "string" ? candidate : candidate?.id;
          return modelId === model;
        });
        if (found) matches.push(id);
      }
      if (matches.length === 0) {
        throw new Error(`handoff: 没有找到 model "${model}"。请检查模型 id，或显式传 provider。`);
      }
      if (matches.length > 1) {
        throw new Error(
          `handoff: model "${model}" 同时出现在多个 provider 下（${matches.join(", ")}）；请显式传 provider 来消除歧义。`
        );
      }
      resolvedProvider = matches[0];
    }

    if (model !== undefined && typeof llm?.resolveCallConfig === "function") {
      await llm.resolveCallConfig({
        provider: resolvedProvider,
        model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort })
      });
    }
    return { preset, requested: true, provider: resolvedProvider, model, reasoningEffort };
  };

  /** Wait briefly for the loop to mount the successor's agent. */
  const waitForChildAgent = async (sessionId) => {
    const deadline = Date.now() + 1000;
    for (;;) {
      const agent = ctx.agents?.get?.(sessionId);
      if (agent !== undefined) return agent;
      if (Date.now() >= deadline) return undefined;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };

  /**
   * Apply the selected model to the successor only. Deliberately not
   * controller.selectModel: that also saves the selection as the user's default
   * model, which a handoff must not change.
   */
  const applySessionModel = async (childId, options) => {
    if (!options.requested) return undefined;
    const agent = await waitForChildAgent(childId);
    if (agent === undefined) {
      throw new Error(
        `handoff: 新会话 ${childId} 已创建，但它的 agent 还没有上线，无法应用指定的模型/思考等级。` +
        "请稍后在那个会话里手动选择，或稍后重试。"
      );
    }
    const current = typeof agent.model?.current === "function" ? agent.model.current() : undefined;
    const provider = options.provider ?? current?.provider;
    const model = options.model ?? current?.model;
    if (typeof provider !== "string" || typeof model !== "string") {
      throw new Error(`handoff: 新会话 ${childId} 没有可用的模型选择，无法应用指定的模型/思考等级。`);
    }
    if (typeof agent.model?.select !== "function") {
      throw new Error(`handoff: 新会话 ${childId} 的 agent 不支持切换模型。`);
    }
    const selection = {
      provider,
      model,
      ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort })
    };
    const llm = ctx.get("llm", false);
    if (typeof llm?.resolveCallConfig === "function") await llm.resolveCallConfig(selection);
    await agent.model.select(selection);
    return selection;
  };

  /**
   * summary-only handoff: a blank session in the target workspace, plus the brief.
   *
   * Nothing is forked, so the new session starts with an empty context instead
   * of inheriting a saturated one, and `create()` writes it straight into the
   * target workspace — no relocation, no working-directory fix-up.
   */
  const handoffSummaryOnly = async ({
    controller, workspace, workspaceCreated, source, sourceId, summary, args, exec,
    mode, startTurn, takeover, takeoverFields, extraNote, sessionOptions
  }) => {
    const created = await controller.create({
      workspaceId: workspace.id,
      ...(sessionOptions.preset === undefined ? {} : { agentPreset: sessionOptions.preset })
    });
    const childId = created?.sessionId;
    if (typeof childId !== "string" || childId.length === 0) {
      throw new Error("handoff: the session controller did not return a new session id");
    }
    if (takeover !== undefined) await recordTakeoverChild(takeover, childId);
    const appliedModel = await applySessionModel(childId, sessionOptions);

    let appliedTitle;
    const requestedTitle = typeof args?.title === "string" ? args.title.trim() : "";
    if (requestedTitle.length > 0) {
      try {
        const renamed = await controller.rename({ sessionId: childId, title: requestedTitle });
        appliedTitle = typeof renamed?.title === "string" ? renamed.title : requestedTitle;
      } catch (error) {
        log.warn?.(`dsh-handoff: renaming ${childId} failed, keeping the generated title: ${String(error)}`);
      }
    }

    const child = ctx.sessions.get(childId);
    const briefText = buildSummaryOnlyBrief(sourceId, source.header.cwd, summary);
    const signal = exec.signal ?? new AbortController().signal;
    let briefAttached = true;
    let turnStarted = false;
    let queued = false;
    if (takeover !== undefined && startTurn) {
      // The successor's first turn waits for the source turn to end: the source
      // goal is already paused, but it may still be mid-turn. Persist the brief
      // first through the loop's empty visibility turn, so a restart between now
      // and turn/end cannot leave the successor blank; only the short nudge
      // stays in memory.
      let persisted = false;
      try {
        const visible = await openVisibleTurn({ ctx, controller, sessionId: childId, text: briefText, signal });
        persisted = true;
        if (!visible.opened) {
          log.warn?.(`dsh-handoff: ${childId} did not close its visibility turn (${visible.reason})`);
        }
      } catch (error) {
        log.warn?.(`dsh-handoff: ${childId} could not persist the deferred brief, keeping it in memory: ${String(error)}`);
      }
      queueDeferredStart(sourceId, childId, persisted ? deferredNudge : briefText, false);
      briefAttached = persisted;
      queued = true;
    } else if (startTurn) {
      // A real first turn: the loop opens it and the brief is its first message.
      await controller.prompt(
        { requestId: randomUUID(), sessionId: childId, mode: "queue", content: [{ type: "text", text: briefText }] },
        signal
      );
      turnStarted = true;
    } else if (typeof ctx.on === "function") {
      // Let the loop open, and immediately close, an empty turn: the session
      // stops being a hidden placeholder and the brief waits in the inbox for
      // the user's first real message instead of preceding the system message.
      try {
        const visible = await openVisibleTurn({ ctx, controller, sessionId: childId, text: briefText, signal });
        if (!visible.opened) {
          log.warn?.(`dsh-handoff: ${childId} did not close its visibility turn (${visible.reason})`);
        }
      } catch (error) {
        log.warn?.(`dsh-handoff: ${childId} could not open its visibility turn: ${String(error)}`);
        briefAttached = false;
      }
    } else if (typeof child?.append === "function") {
      // Host without the loop hooks: the brief is the only thing to record.
      appendBrief(child, briefText, { messageId: randomUUID() });
    } else {
      throw new Error("handoff: this host can neither drive a turn nor append the brief");
    }

    log.info?.(`dsh-handoff: ${sourceId} handed off (summary only) to ${childId} in ${workspace.path}`);
    return {
      sessionId: childId,
      workspacePath: workspace.path,
      workspaceTitle: String(workspace.title ?? basename(workspace.path)),
      workspaceCreated,
      history: "summary",
      ...(takeover === undefined ? { mode } : takeoverFields),
      ...(appliedModel === undefined ? {} : { model: appliedModel }),
      ...(sessionOptions.preset === undefined ? {} : { agentPreset: sessionOptions.preset }),
      ...(appliedTitle === undefined ? {} : { title: appliedTitle }),
      ...(queued ? { queued: true } : {}),
      briefAttached,
      turnStarted,
      cwdSynced: "synced",
      note:
        `已在工作区「${workspace.title}」(${workspace.path}) 新建会话 ${childId}，它只带着交接简报、没有复制历史。` +
        (extraNote.length > 0
          ? extraNote
          : "原会话保持不变；如果新会话需要精确上下文，可以改用 history=full 重新交接。")
    };
  };

  /** Queue a relocation of the calling session; it runs when the current turn ends. */
  const pendingMoves = new Map();
  const settleMove = async (session) => {
    const pending = pendingMoves.get(session.id);
    if (pending === undefined) return;
    pendingMoves.delete(session.id);
    const registry = ctx.get("workspaceRegistry", false);
    const persistence = ctx.get("sessionPersistence", false);
    const controller = ctx.get("sessionController", false);
    if (registry === undefined || persistence === undefined) {
      log.warn?.("dsh-handoff: queued move dropped — workspace registry or session persistence is unavailable");
      return;
    }
    try {
      const relocated = await relocateSession(
        { persistence, registry },
        { id: session.id, header: session.header, session },
        pending.targetPath
      );
      log.info?.(`dsh-handoff: moved ${session.id} to ${relocated.workspace.path} at turn end`);
      if (controller !== undefined && typeof session.append === "function") {
        try {
          session.append(
            "user/message",
            { id: randomUUID(), role: "user", content: [{ type: "text", text: pending.brief }], source: { kind: "user" } },
            { surfaceOp: "append" }
          );
        } catch (error) {
          log.warn?.(`dsh-handoff: brief append after the move failed: ${String(error)}`);
        }
      }
    } catch (error) {
      log.warn?.(`dsh-handoff: queued move of ${session.id} to ${pending.targetPath} failed: ${String(error)}`);
    }
  };

  const handoffTool = {
    name: "handoff_session",
    description:
      "Hand off this conversation to another workspace. By default it copies this session's COMPLETE history into a brand-new session located in the target directory, then records the handoff brief you write as that session's first message — so work continues there with full context plus a summary, while this session stays exactly as it is. " +
      "With history=summary nothing is copied: the new session starts from your brief alone, which is the right choice when this conversation is already too large to carry (a fork inherits the source's context pressure, so a saturated session handed off with full history can leave the new session unable to continue). " +
      "Use it whenever the user wants to continue this work somewhere else: 交接 / 转交 / 迁移 / 搬到 / 复制到 / 换个工作区继续 / move & continue in another repo / hand this off to another project / start a new session there with everything. " +
      "Prefer it over manually copying files, re-explaining the context, or telling the user to start a blank session: those lose the history this tool carries. " +
      "The new session is created live — no restart needed; the user just opens it from the target workspace in the sidebar. " +
      "The successor can run on a different model: pass provider/model/reasoning_effort (and agent_preset with history=summary) to pin the new session only — the user's default model is never changed. This is how a handoff can move remaining work to a cheaper or different model.",
    parameters: PARAMETERS,
    output: { schema: RESULT_SCHEMA, render: renderValue },
    presentCall(args) {
      const target = typeof args?.target === "string" ? args.target : "";
      return { card: "generic", title: `handoff → ${target}`.trim(), kind: "other", rawInput: JSON.stringify(args) ?? "" };
    },
    async execute(args, exec) {
      const controller = ctx.get("sessionController", false);
      const registry = ctx.get("workspaceRegistry", false);
      const persistence = ctx.get("sessionPersistence", false);
      if (controller === undefined || registry === undefined || persistence === undefined) {
        throw new Error("handoff: this dsh build does not expose the session controller, workspace registry, and session persistence services together");
      }
      const target = typeof args?.target === "string" ? args.target.trim() : "";
      const summary = typeof args?.summary === "string" ? args.summary.trim() : "";
      if (target.length === 0) throw new Error("handoff: `target` must be a non-empty workspace path, id, or title");
      if (summary.length === 0) throw new Error("handoff: `summary` must be a non-empty handoff brief");
      const history = args?.history === "summary" ? "summary" : "full";
      const mode = args?.mode === "takeover" ? "takeover" : args?.mode === "move" ? "move" : "copy";
      let startTurn = args?.start_turn === undefined ? mode === "takeover" : args?.start_turn === true;
      if (history === "summary" && mode === "move") {
        throw new Error(
          "handoff: history=summary cannot be combined with mode=move — move relocates this session itself (with its full history) at the end of the turn. " +
          "Use mode=copy (the default) for a summary-only handoff, or drop history=summary to move this session."
        );
      }

      const agent = exec.agent;
      const sourceId = agent?.session?.id ?? exec.sessionId;
      if (sourceId === undefined) throw new Error("handoff: no calling session");
      const source = ctx.sessions.get(sourceId) ?? agent?.session;
      if (source === undefined) throw new Error(`handoff: session ${sourceId} is not live`);
      if (source.header?.origin === "subagent") throw new Error("handoff: subagent sessions cannot be handed off");
      if (typeof source.header?.cwd !== "string" || source.header.cwd.length === 0) {
        throw new Error("handoff: this session has no recorded working directory to hand off from");
      }
      if (typeof source.deriveMessages === "function") {
        const messages = countConversationMessages(snapshotMessages(source));
        if (messages < 2) {
          throw new Error(
            "handoff: 这次会话还没有可交接的对话（至少需要一问一答）。先做点工作，或者等这一轮结束再交接。"
          );
        }
      }

      const sessionOptions = await resolveSessionOptions({ args, mode, history });

      let takeover;
      if (mode === "takeover") {
        const goals = goalsService();
        // Without a goals service there is no goal round driver to stop, so the
        // degraded takeover behaves exactly like copy: do not start a turn by
        // default. An explicit start_turn is still honoured.
        if (goals === undefined && args?.start_turn === undefined) startTurn = false;
        // The chain is recorded for observability and duplicate detection, but
        // its depth is deliberately uncapped: a takeover chain may keep going.
        const chain = await chainPosition(sourceId);
        if (pendingStarts.has(sourceId)) {
          throw new Error("handoff: 本回合已经安排过一次 takeover 交接，等这轮结束、简报投递之后再交接。");
        }
        const previous = await latestTakeoverChild(sourceId);
        takeover = {
          agent,
          sourceId,
          chain,
          previousChildId: previous?.childId,
          goals,
          childId: undefined,
          paused: undefined,
          sourceStopped: false,
          sourceGoal: null,
          reason: undefined
        };
      }

      // Refuse the copy before it is made. A session whose body already fills
      // the window produces a clone whose first request is stopped at the
      // egress fuse — after the whole upload has been paid for. Milliseconds
      // here beat minutes there.
      let contextNotice;
      if (history === "full" && typeof source.deriveMessages === "function") {
        const measure = measureContext(snapshotMessages(source));
        const window = readContextWindow(source);
        const ratio = contextRatio(measure, window);
        if (ratio >= REFUSE_RATIO) {
          throw new Error(
            `handoff: 这个会话已经占掉约 ${percent(ratio)} 的上下文窗口（${describeMeasure(measure, window)}），` +
            "已经装不下一次完整的请求了。全文复制只会把同样的体积搬进新会话——新会话第一轮就会被 provider 的 egress fuse 拦下（就是 `outbound body ... exceeds the window` 那一类失败）。" +
            "请改用 history=\"summary\"（/handoff-summary）：只带简报过去，新会话从零开始，原会话保持不变。"
          );
        }
        if (ratio >= WARN_RATIO) {
          contextNotice = `（注意：源会话已占约 ${percent(ratio)} 的窗口，新会话可用的余量不多）`;
        }
      }

      const { workspace, created: workspaceCreated } = await resolveTarget(registry, target);

      if (takeover !== undefined && takeover.goals !== undefined) {
        Object.assign(
          takeover,
          await pauseSourceGoal({
            goals: takeover.goals,
            agent,
            sourceId,
            previousChildId: takeover.previousChildId,
            resolveLiveAgent: () => liveAgentFor(sourceId)
          })
        );
      }

      if (mode === "move") {
        pendingMoves.set(sourceId, { targetPath: workspace.path, brief: buildBrief(sourceId, source.header.cwd, summary) });
        log.info?.(`dsh-handoff: queued move of ${sourceId} to ${workspace.path}`);
        return {
          sessionId: sourceId,
          workspacePath: workspace.path,
          workspaceTitle: String(workspace.title ?? basename(workspace.path)),
          workspaceCreated,
          history: "full",
          mode: "move",
          briefAttached: false,
          turnStarted: false,
          queued: true,
          note:
            `已安排：本轮结束后把当前会话（${sourceId}）迁移到「${workspace.title}」(${workspace.path})，并在那里写入交接简报。` +
            `迁移在回合边界执行，本轮的工具调用与文件操作不会被中断；完成前请不要关闭窗口。` +
            (args?.start_turn === undefined ? "" : "（mode=move 的启动时机固定在本轮结束后，start_turn 不适用。）")
        };
      }

      const takeoverFields = takeoverResultFields(takeover);
      const extraNote = takeoverNote(takeover, takeover !== undefined && startTurn);

      if (history === "summary") {
        try {
          return await handoffSummaryOnly({
            controller, workspace, workspaceCreated, source, sourceId, summary, args, exec,
            mode, startTurn, takeover, takeoverFields, extraNote, sessionOptions
          });
        } catch (error) {
          return await abortTakeover(takeover, error);
        }
      }

      try {
      // The fork reads the durable log; flush first so the last buffered events are included.
      try {
        await ctx.sessions.flush(source);
      } catch (error) {
        log.warn?.(`dsh-handoff: flushing the source session failed, forking the last durable prefix: ${String(error)}`);
      }

      const forked = await controller.fork({ sessionId: sourceId });
      const childId = forked?.sessionId;
      if (typeof childId !== "string" || childId.length === 0) {
        throw new Error("handoff: the session controller did not return a forked session id");
      }
      if (takeover !== undefined) await recordTakeoverChild(takeover, childId);
      const appliedModel = await applySessionModel(childId, sessionOptions);

      let child = ctx.sessions.get(childId);
      if (child !== undefined) {
        try {
          await ctx.sessions.flush(child);
        } catch { /* the staged log below re-reads whatever is durable */ }
      }

      let relocated;
      try {
        relocated = await relocateSession(
          { persistence, registry },
          { id: childId, header: child?.header ?? (await readStoredHeader(persistence, childId)), session: child },
          workspace.path
        );
      } catch (error) {
        log.warn?.(`dsh-handoff: fork ${childId} was created but could not be relocated: ${String(error)}`);
        throw new Error(
          `handoff: the new session ${childId} was created in the source workspace but moving it to "${workspace.path}" failed: ${error instanceof Error ? error.message : String(error)}. ` +
          "It is still available in the original workspace."
        );
      }

      // The fork starts life in the SOURCE directory, so its working-directory
      // projection is already committed to that path. Relocating the log does not
      // re-initialise the projection (the cached row keeps winning over the new
      // header), which would leave every tool call running in the old project.
      // Route the change through the host service — the same path a user `cd` uses.
      const cwdSynced = await syncWorkingDirectory(ctx, log, childId, relocated.workspace.path);

      let appliedTitle;
      if (typeof args?.title === "string" && args.title.trim().length > 0) {
        try {
          const renamed = await controller.rename({ sessionId: childId, title: args.title.trim() });
          appliedTitle = typeof renamed?.title === "string" ? renamed.title : args.title.trim();
        } catch (error) {
          log.warn?.(`dsh-handoff: renaming ${childId} failed, keeping the inherited title: ${String(error)}`);
        }
      }

      child = ctx.sessions.get(childId) ?? child;
      const brief =
        `【Handoff 交接简报 / handoff brief】\n` +
        `From session ${sourceId} (workspace ${source.header.cwd}).\n` +
        `Full history above was copied verbatim; this brief is the summary written at handoff time.\n\n` +
        summary;
      const deferredStart = takeover !== undefined && startTurn;
      let briefAttached;
      let turnStarted;
      let queued = false;
      if (deferredStart) {
        // A fork already has a model-visible surface head, so the brief can be
        // appended now and only the short nudge has to survive in memory.
        let persisted = false;
        if (child !== undefined && typeof child.append === "function") {
          try {
            appendBrief(child, brief, { messageId: randomUUID() });
            persisted = true;
          } catch (error) {
            log.warn?.(`dsh-handoff: appending the deferred brief to ${childId} failed, keeping it in memory: ${String(error)}`);
          }
        }
        queueDeferredStart(sourceId, childId, persisted ? deferredNudge : brief, true);
        briefAttached = persisted;
        turnStarted = false;
        queued = true;
      } else {
        ({ briefAttached, turnStarted } = await attachBrief({
          controller,
          sessionId: childId,
          session: child,
          text: brief,
          startTurn: takeover === undefined ? startTurn : false,
          signal: exec.signal ?? new AbortController().signal
        }));
      }

      const copiedEvents = typeof child?.seq === "number" ? child.seq + 1 : undefined;
      log.info?.(`dsh-handoff: ${sourceId} handed off to ${childId} in ${relocated.workspace.path}`);

      return {
        sessionId: childId,
        workspacePath: relocated.workspace.path,
        workspaceTitle: String(relocated.workspace.title ?? basename(relocated.workspace.path)),
        workspaceCreated: workspaceCreated || relocated.workspace.created === true,
        history: "full",
        ...(takeover === undefined ? { mode } : takeoverFields),
        ...(appliedModel === undefined ? {} : { model: appliedModel }),
        ...(sessionOptions.preset === undefined ? {} : { agentPreset: sessionOptions.preset }),
        ...(copiedEvents === undefined ? {} : { copiedEvents }),
        ...(appliedTitle === undefined ? {} : { title: appliedTitle }),
        ...(queued ? { queued: true } : {}),
        briefAttached,
        turnStarted,
        cwdSynced,
        note:
          `已把当前会话的完整历史复制到新会话 ${childId}，它现在位于工作区「${relocated.workspace.title}」(${relocated.workspace.path})` +
          `，并附上了交接简报。` +
          (extraNote.length > 0
            ? extraNote
            : "原会话保持不变；用户在目标工作区的侧栏里打开新会话即可继续。") +
          (contextNotice === undefined ? "" : contextNotice)
      };
      } catch (error) {
        return await abortTakeover(takeover, error);
      }
    }
  };

  /**
   * Slash-command surface.
   *
   * Preferred path: snapshot the live session, ask the model for the brief out
   * of band (`ctx.llm.stream` — no agent turn, nothing written into this
   * conversation), then hand that brief straight to `handoff_session`. Same
   * shape as the BTW plugins in the market.
   *
   * Fallback: when the side request cannot run (no llm service, no route in the
   * header, too little conversation, or a target the request does not name
   * unambiguously) enqueue one instruction naming the exact tool call, and the
   * model writes the brief itself in a real turn.
   */
  const getService = (key) => {
    try { return ctx.get(key, false); } catch { return undefined; }
  };

  /**
   * Late command results.
   *
   * A command handler runs inside the client's submit transaction: the composer
   * keeps the draft and stays busy until the handler settles. A side request
   * takes seconds (it uploads the whole conversation), so awaiting one inside a
   * handler freezes the input box for that long. Instead the handler returns a
   * placeholder at once, the composer clears, and the answer is delivered later
   * by appending a second `command/done` for the same command id — the client's
   * command node is keyed by that id, so the flow node updates in place.
   *
   * The append must follow the executor's own settlement event, otherwise that
   * event would overwrite the answer with the placeholder.
   */
  const lateResults = new Map();

  const flushLateResult = (key) => {
    const record = lateResults.get(key);
    if (record === undefined || !record.settled || record.outcome === undefined) return;
    lateResults.delete(key);
    clearTimeout(record.deadline);
    const session = record.session;
    if (session === undefined || typeof session.append !== "function") {
      log.warn?.(`dsh-handoff: late result for command ${record.commandId} lost its session`);
      return;
    }
    try {
      session.append("command/done", {
        commandId: record.commandId,
        kind: record.outcome.kind,
        text: record.outcome.text
      });
    } catch (error) {
      log.warn?.(`dsh-handoff: could not publish the late command result: ${String(error)}`);
    }
  };

  const scheduleLateResult = (invocation, placeholder, work, hooks = {}) => {
    const commandId = invocation?.commandId;
    const session = invocation?.agent?.session;
    if (commandId === undefined || session === undefined || typeof session.append !== "function") return false;
    const key = String(commandId);
    const controller = new AbortController();
    hooks.onController?.(controller);
    const record = { commandId, session, sessionId: session.id, settled: false, outcome: undefined, deadline: undefined, controller };
    lateResults.set(key, record);
    // Safety net: if the settlement event never reaches this listener, publish anyway.
    record.deadline = setTimeout(() => {
      record.settled = true;
      flushLateResult(key);
    }, 10_000);
    record.deadline.unref?.();
    work(controller.signal).then(
      (text) => {
        record.outcome = { kind: "success", text: String(text) };
        flushLateResult(key);
      },
      (error) => {
        controller.abort();
        const prefix = hooks.failurePrefix ?? `${placeholder}失败`;
        record.outcome = { kind: "error", text: `${prefix}：${formatFailure(error)}` };
        flushLateResult(key);
      }
    );
    return true;
  };

  /**
   * Cheap checks only: everything here must stay fast enough to run before
   * returning. Returns `{ plan }` or `{ reason }` — a command that cannot run
   * the side request says why instead of falling back to an agent turn, which
   * would push the whole conversation through the model again (the exact way a
   * saturated session dies at the egress fuse).
   */
  const planSideHandoff = async ({ agent, sessionId, request, history }) => {
    const llm = getService("llm");
    if (llm === undefined || typeof llm.stream !== "function") {
      return { reason: "宿主里没有可用的 llm 服务，侧路请求跑不起来。" };
    }
    const registry = getService("workspaceRegistry");
    if (registry === undefined) return { reason: "宿主里没有 workspaceRegistry 服务。" };
    const session = agent?.session;
    if (session === undefined) return { reason: "拿不到当前会话。" };
    const named = await guessTarget(registry, request);
    // The trailing text is mostly about *what to write*, not *where to go*:
    // "接下来要做 X，总结一下前面的 SHA" names no workspace at all. So an
    // unresolvable description is not an error — it defaults to the workspace
    // we are already in, and the card/result state the destination plainly so
    // a wrong guess is visible in one glance instead of blocking the command.
    const fallbackTarget = session.header?.cwd;
    const target = named ?? (typeof fallbackTarget === "string" && fallbackTarget.length > 0 ? fallbackTarget : undefined);
    if (target === undefined) {
      return { reason: "拿不到当前工作区目录：请写目标（绝对路径 / ~ 开头 / 工作区标题 / 工作区 id）。" };
    }
    const route = resolveRoute(session);
    if (typeof route.provider !== "string" || typeof route.model !== "string") {
      return { reason: "这次会话还没有请求记录，无法确定用哪个模型写简报。" };
    }
    const messages = snapshotMessages(session);
    if (countConversationMessages(messages) < 2) {
      return { reason: "这次会话还没有可交接的对话（至少需要一问一答）。" };
    }
    // A handoff brief is worth a bigger window than a side question, but never
    // the whole session: providers reject structured replays and the bill is
    // not worth it. Flatten to text, newest messages first in the budget.
    const transcript = buildTranscript(messages, { maxChars: 400_000 });
    if (transcript.text.length === 0) return { reason: "这次会话没有可写进简报的文字内容。" };
    // Same refusal as the tool, but a command cannot ask a question: fall back
    // to the summary handoff and say why, rather than starting a copy that is
    // guaranteed to die on its first turn.
    let effectiveHistory = history;
    let downgraded = false;
    if (history === "full") {
      const measure = measureContext(messages);
      const window = readContextWindow(session);
      if (contextRatio(measure, window) >= REFUSE_RATIO) {
        effectiveHistory = "summary";
        downgraded = true;
      }
    }
    return {
      plan: {
        llm, session, route, target, transcript,
        history: effectiveHistory, downgraded,
        defaultTarget: named === undefined
      }
    };
  };

  const executeSideHandoff = async (plan, { agent, sessionId, request, signal, onBriefDelta, onPhase }) => {
    const effectiveHistory = plan.history ?? "full";
    const answered = await askSideModel(plan.llm, {
      provider: plan.route.provider,
      model: plan.route.model,
      system: buildBriefPrompt({
        request,
        history: effectiveHistory,
        truncated: plan.transcript.truncated,
        dropped: plan.transcript.dropped
      }),
      messages: [{
        role: "user",
        content: [{ type: "text", text: `<conversation>\n${plan.transcript.text}\n</conversation>` }]
      }],
      sessionId,
      signal,
      onDelta: onBriefDelta
    });
    const brief = answered.finishKind === "max-tokens"
      ? `${answered.text}\n\n> 简报达到输出长度上限（max-tokens），末尾被截断。`
      : answered.text;
    onPhase?.("正在创建会话…");
    const result = await handoffTool.execute(
      { target: plan.target, summary: brief, history: effectiveHistory },
      { agent, sessionId, signal }
    );
    return { result, brief };
  };

  /**
   * A side question only needs the recent stretch of the conversation, and it
   * needs it as text: replaying the structured history is what the provider
   * rejects when the request declares no tools.
   */
  const btwMessages = (session) => buildTranscript(snapshotMessages(session), { maxChars: 200_000 });

  const btwPrompt = (session, question) => [
    `<conversation>\n${btwMessages(session).text}\n</conversation>`,
    buildSideThread(btwThreads.get(session.id)),
    `<question>\n${question}\n</question>`
  ].filter((part) => part.length > 0).join("\n\n");

  /**
   * One side question end to end: route, prompt, request, thread memory.
   * Shared by the `/btw` handler and the card's follow-up route.
   */
  const runBtw = async (session, question, { signal, onDelta } = {}) => {
    const llm = getService("llm");
    if (llm === undefined || typeof llm.stream !== "function") {
      throw new Error("侧路请求需要 llm 服务，但宿主里没有挂载。");
    }
    const route = resolveRoute(session);
    if (typeof route?.provider !== "string" || typeof route?.model !== "string") {
      throw new Error("这次会话还没有请求记录，无法确定用哪个模型。");
    }
    const answered = await askSideModel(llm, {
      provider: route.provider,
      model: route.model,
      system: BTW_SYSTEM_PROMPT,
      messages: [{
        role: "user",
        content: [{ type: "text", text: btwPrompt(session, question) }]
      }],
      sessionId: session.id,
      signal,
      onDelta
    });
    const answer = answered.finishKind === "max-tokens"
      ? `${answered.text}\n\n（回答达到输出长度上限，已截断）`
      : answered.text;
    rememberBtw(session.id, question, answer);
    return answer;
  };

  /**
   * POST /handoff/ask — the card's follow-up input.
   *
   * The client used to dispatch `/btw` through `remote.commands`, which needs
   * the `remote.commands` service injected on the client half; when that wiring
   * was missing the click did nothing at all. A plain route keeps the follow-up
   * inside this plugin: one POST in, the same activity slot out.
   */
  const askRoute = async (req, res) => {
    const reply = (status, payload) => {
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      });
      res.end(JSON.stringify(payload));
    };
    if (req.method !== "POST") return reply(405, { error: "POST only" });
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      return reply(error.statusCode ?? 400, { error: error.message });
    }
    const sessionId = typeof body?.session === "string" ? body.session : "";
    const question = typeof body?.question === "string" ? body.question.trim() : "";
    if (sessionId.length === 0 || question.length === 0) {
      return reply(400, { error: "session and question are required" });
    }
    const session = ctx.sessions.get(sessionId);
    if (session === undefined) return reply(404, { error: "unknown session" });
    if (activity.get(sessionId)?.status === "running") {
      return reply(409, { error: "another side request is still running" });
    }
    const entry = activity.begin(sessionId, { kind: "btw", title: "旁问", question });
    const controller = new AbortController();
    activity.track(sessionId, controller);
    void runBtw(session, question, {
      signal: controller.signal,
      onDelta: (text) => activity.update(sessionId, entry.id, { text })
    })
      .then((answer) => activity.finish(sessionId, entry.id, "done", { text: answer }))
      .catch((error) => activity.finish(sessionId, entry.id, "error", {
        text: error instanceof Error ? error.message : String(error)
      }));
    return reply(200, { ok: true, activity: entry });
  };

  const describeHandoff = (result, modeText, { defaultTarget = false } = {}) =>
    `已交接（${modeText}）：会话 ${result.sessionId} 位于工作区「${result.workspaceTitle}」(${result.workspacePath})` +
    (result.workspaceCreated === true ? "（新工作区）" : "") +
    (defaultTarget ? "（没认出目标工作区，已默认交接回当前工作区）" : "") +
    "。原会话保持不变。";

  const registerCommands = () => {
    const commands = (() => {
      try { return ctx.get("commands", false); } catch { return undefined; }
    })();
    if (commands === undefined || typeof commands.register !== "function") return [];
    const makeDefinition = (history) => {
      const commandName = history === "full" ? "handoff" : "handoff-summary";
      const modeText = history === "full" ? "复制完整历史" : "仅摘要";
      return {
        name: commandName,
        description:
          `交接当前会话（${modeText}）：可选的自然语言说明去哪、简报重点写什么；不写就交接回当前工作区`,
        input: { hint: "<可选：交接去哪里、简报重点>" },
        async handler(invocation) {
          const { agent, rawInput } = invocation;
          const request = String(rawInput ?? "").trim();
          const sessionId = agent?.session?.id ?? agent?.id;
          if (typeof sessionId !== "string") {
            return { kind: "error", text: "handoff: 拿不到当前会话，无法发起交接。" };
          }

          // The side request uploads the whole conversation, so it must not run
          // inside the handler: the composer would hold the draft until it lands.
          const planned = await planSideHandoff({ agent, sessionId, request, history });
          if (planned.plan === undefined) {
            return { kind: "error", text: `handoff：${planned.reason}` };
          }
          const plan = planned.plan;
          const effectiveModeText = plan.downgraded === true ? "仅摘要（源会话过大，已自动降级）" : modeText;
          const placeholder = `正在生成简报并交接（${effectiveModeText}）…`;
          const entry = activity.begin(sessionId, {
            kind: "handoff",
            title: `交接简报（${effectiveModeText}）`,
            phase: plan.downgraded === true ? "源会话已接近窗口上限，改用仅摘要…" : "正在写简报…",
            target: plan.target
          });
          const scheduled = scheduleLateResult(invocation, placeholder, async (lateSignal) => {
            try {
              const { result } = await executeSideHandoff(plan, {
                agent,
                sessionId,
                request,
                signal: lateSignal,
                onBriefDelta: (text) => activity.update(sessionId, entry.id, { phase: "正在写简报…", text }),
                onPhase: (phase) => activity.update(sessionId, entry.id, { phase })
              });
              const text = describeHandoff(result, effectiveModeText, { defaultTarget: plan.defaultTarget === true });
              activity.finish(sessionId, entry.id, "done", { phase: "", text });
              return text;
            } catch (error) {
              activity.finish(sessionId, entry.id, "error", {
                phase: "",
                text: error instanceof Error ? error.message : String(error)
              });
              throw error;
            }
          }, {
            onController: (controller) => activity.track(sessionId, controller),
            failurePrefix: `交接失败（${effectiveModeText}）`
          });
          if (scheduled) return { kind: "success", text: `${placeholder}完成后会更新这条结果。` };
          // No command id: answer inline, accepting the wait.
          try {
            const { result } = await executeSideHandoff(plan, { agent, sessionId, request });
            return { kind: "success", text: describeHandoff(result, effectiveModeText) };
          } catch (error) {
            return { kind: "error", text: `交接失败（${effectiveModeText}）：${formatFailure(error)}` };
          }
        }
      };
    };
    return [commands.register(makeDefinition("full")), commands.register(makeDefinition("summary"))];
  };

  /**
   * `/btw` — a side question answered over the same snapshot, reusing the same
   * primitive as the brief. The answer comes back as the command's result: no
   * agent turn, no event appended, nothing added to this conversation's memory.
   */
  const registerBtw = () => {
    const commands = (() => {
      try { return ctx.get("commands", false); } catch { return undefined; }
    })();
    if (commands === undefined || typeof commands.register !== "function") return [];
    return [commands.register({
      name: "btw",
      description: "旁问：基于当前会话上下文问一句，答案即时返回，不写进会话记忆，也不开启回合",
      input: { hint: "<问题>" },
      async handler(invocation) {
        const { agent, rawInput } = invocation;
        const question = String(rawInput ?? "").trim();
        if (question.length === 0) return { kind: "error", text: "用法：/btw <问题>" };
        const llm = getService("llm");
        const session = agent?.session;
        if (llm === undefined || typeof llm.stream !== "function" || session === undefined) {
          return { kind: "error", text: "btw: 这个 dsh 版本没有可用的 llm 服务，无法旁问。" };
        }
        const route = resolveRoute(session);
        if (typeof route.provider !== "string" || typeof route.model !== "string") {
          return { kind: "error", text: "btw: 这次会话还没有请求记录，无法确定用哪个模型。" };
        }
        const placeholder = "旁问中…";
        const entry = activity.begin(session.id, { kind: "btw", title: "旁问", question });
        const scheduled = scheduleLateResult(invocation, placeholder, async (signal) => {
          try {
            const answer = await runBtw(session, question, {
              signal,
              onDelta: (text) => activity.update(session.id, entry.id, { text })
            });
            activity.finish(session.id, entry.id, "done", { text: answer });
            return answer;
          } catch (error) {
            activity.finish(session.id, entry.id, "error", {
              text: error instanceof Error ? error.message : String(error)
            });
            throw error;
          }
        }, {
          onController: (controller) => activity.track(session.id, controller),
          failurePrefix: "旁问失败"
        });
        if (!scheduled) {
          // No command id (an adapted caller): answer inline, accepting the wait.
          try {
            const answer = await runBtw(session, question);
            return { kind: "success", text: answer };
          } catch (error) {
            return { kind: "error", text: `btw: ${error instanceof Error ? error.message : String(error)}` };
          }
        }
        return { kind: "success", text: `${placeholder}（答案会更新在这条结果里）` };
      }
    })];
  };

  /**
   * The Client overlay polls this route. It is optional on purpose: a host
   * without `webServer` (headless, tests) keeps the command cards and loses
   * only the live panel.
   */
  const registerActivityRoute = () => {
    const registered = [];
    try {
      ctx.inject(["webServer"], (child) => {
        registered.push(child.effect(() => child.webServer.register({
          kind: "exact",
          path: "/handoff/activity",
          handler: createActivityRoute(activity)
        }), "handoff activity route"));
        registered.push(child.effect(() => child.webServer.register({
          kind: "exact",
          path: "/handoff/ask",
          handler: askRoute
        }), "handoff ask route"));
      });
    } catch (error) {
      log.warn?.(`dsh-handoff: activity route unavailable: ${String(error)}`);
    }
    return registered;
  };

  const disposers = [
    ctx.tools.register(handoffTool),
    ...registerCommands(),
    ...registerBtw(),
    ctx.on("session/event", (session, event) => {
      if (event?.type === "turn/end") {
        void settleMove(session);
        void startDeferredChild(session);
      }
      if (event?.type === "command/done") {
        // The executor's settlement landed; the late answer may now replace it.
        const record = lateResults.get(String(event.data?.commandId));
        if (record !== undefined && record.session === session) {
          record.settled = true;
          flushLateResult(String(event.data.commandId));
        }
      }
    })
  ];
  disposers.push(...registerActivityRoute());
  disposers.push(() => {
    for (const record of lateResults.values()) record.controller?.abort();
    lateResults.clear();
    pendingStarts.clear();
    activity.dispose();
  });
  return () => {
    for (const disposer of disposers) {
      try {
        disposer();
      } catch { /* unloading is best-effort */ }
    }
  };
}

/**
 * Commit the child session's new directory into its working-directory
 * projection.
 *
 * A fork is a live Agent whose projection was seeded from the source header, so
 * rewriting the log header alone leaves `workingDirectory` pointing at the old
 * project — every tool call would then run there. Prefer the `workingDirectory`
 * service (the same path a user `cd` takes: it commits durably and emits the
 * model-visible change); fall back to appending the equivalent event.
 *
 * @returns {"synced"|"recorded"|"unavailable"} how the change was committed.
 */
async function syncWorkingDirectory(ctx, log, sessionId, targetPath) {
  const service = (() => {
    try { return ctx.get("workingDirectory"); } catch { return undefined; }
  })();
  const agent = (() => {
    try { return ctx.agents?.get?.(sessionId); } catch { return undefined; }
  })();
  if (service !== undefined && typeof service.set === "function" && agent !== undefined) {
    try {
      await service.set(agent, targetPath);
      return "synced";
    } catch (error) {
      log.warn?.(`dsh-handoff: workingDirectory.set failed for ${sessionId}, recording the change event instead: ${String(error)}`);
    }
  }
  const session = ctx.sessions.get(sessionId);
  if (session !== undefined && typeof session.append === "function") {
    try {
      session.append("working-directory/change", { cwd: targetPath });
      return "recorded";
    } catch (error) {
      log.warn?.(`dsh-handoff: could not record the working-directory change for ${sessionId}: ${String(error)}`);
    }
  }
  return "unavailable";
}

/** Read one session header straight from persistence when the fork is not live. */
async function readStoredHeader(persistence, sessionId) {
  const list = typeof persistence?.list === "function" ? await persistence.list() : [];
  const header = list.find((row) => row?.id === sessionId);
  if (header === undefined) throw new Error(`handoff: no stored header for session ${sessionId}`);
  return header;
}
