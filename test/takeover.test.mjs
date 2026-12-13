import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../index.js";
import { handoffStateDir, maxChainDepth, readHandoffState, recordTakeoverEdge } from "../lib/handoff-state.js";

const settle = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

/** Every test gets its own state store; nothing here writes to ~/.dsh. */
const freshStateDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), "handoff-state-"));
  process.env.DSH_HANDOFF_STATE_DIR = dir;
  delete process.env.DSH_HANDOFF_MAX_CHAIN_DEPTH;
  return dir;
};

const makeHost = (services = {}) => {
  const tools = [];
  const listeners = [];
  const sessions = services.sessions ?? { get: () => undefined };
  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    tools: { register: (tool) => { tools.push(tool); return () => {}; } },
    sessions,
    agents: services.agents ?? { get: () => undefined },
    inject: (_names, callback) => {
      callback({
        effect: (factory) => { factory(); return () => {}; },
        webServer: { register: () => () => {} },
      });
    },
    on: (eventName, listener) => {
      if (eventName === "session/event") listeners.push(listener);
      return () => {};
    },
    get: (key, fallback) => {
      if (key === "commands") return { register: () => () => {} };
      return Object.hasOwn(services, key) ? services[key] : fallback;
    },
  };
  const emit = (session, event) => {
    for (const listener of listeners) listener(session, event);
  };
  return { ctx, tools, emit };
};

const workspace = { id: "ws-1", path: "/tmp/handoff-dest", title: "dest", created: false };
const registry = () => ({
  list: () => [workspace],
  resolveByPath: async () => workspace,
  create: async () => workspace,
});

const fakeSession = (overrides = {}) => ({
  id: "session-source",
  header: { cwd: "/tmp/source" },
  deriveMessages: () => [
    { role: "system", content: [{ type: "text", text: "system" }] },
    { role: "user", content: [{ type: "text", text: "do the work" }] },
    { role: "assistant", content: [{ type: "text", text: "done" }] },
  ],
  append: () => ({}),
  ...overrides,
});

const fakeGoals = ({ phase = "active", revision = 8, missing = false, none = false } = {}) => {
  const calls = [];
  const agents = [];
  let current = { id: "goal-1", phase, revision };
  return {
    calls,
    agents,
    get phase() { return current?.phase; },
    async get(agent) {
      calls.push({ op: "get" });
      agents.push(agent);
      if (missing) {
        const error = new Error("GOAL_AGENT_NOT_LIVE");
        error.code = "GOAL_AGENT_NOT_LIVE";
        throw error;
      }
      if (none) return undefined;
      return { ...current };
    },
    async pause(agent, ref) {
      calls.push({ op: "pause", revision: ref.revision });
      agents.push(agent);
      if (ref.revision !== current.revision) {
        const error = new Error("stale revision");
        error.code = "GOAL_STALE_REVISION";
        throw error;
      }
      current = { ...current, phase: "paused", revision: current.revision + 1 };
      return { ...current };
    },
    async resume(agent, ref) {
      calls.push({ op: "resume", revision: ref.revision });
      agents.push(agent);
      current = { ...current, phase: "active", revision: ref.revision + 1 };
      return { ...current };
    },
  };
};

const makeController = (hooks = {}) => {
  const calls = { created: 0, forked: 0, prompts: [], renames: [] };
  return {
    calls,
    async create() {
      calls.created += 1;
      if (hooks.onCreate !== undefined) await hooks.onCreate();
      return { sessionId: "session-child" };
    },
    async fork() {
      calls.forked += 1;
      return { sessionId: "session-child" };
    },
    async prompt(request) {
      calls.prompts.push(request);
      if (hooks.onPrompt !== undefined) await hooks.onPrompt(request);
    },
    async rename(request) {
      calls.renames.push(request);
      return { title: request.title };
    },
  };
};

const makeEnv = ({
  goals,
  controller,
  agents,
  source = fakeSession(),
  child = fakeSession({ id: "session-child" }),
} = {}) => {
  const liveAgent = { id: source.id, session: source };
  const host = makeHost({
    ...(goals === undefined ? {} : { goals }),
    agents: agents === undefined ? { get: (id) => (id === source.id ? liveAgent : undefined) } : agents,
    sessionController: controller,
    workspaceRegistry: registry(),
    sessionPersistence: {},
    sessions: {
      get: (id) => (id === source.id ? source : id === child.id ? child : undefined),
      flush: async () => {},
    },
  });
  apply(host.ctx);
  if (controller !== undefined) {
    const prompt = controller.prompt;
    controller.prompt = async (request) => {
      await prompt(request);
      // openVisibleTurn waits for the loop to close the turn it opened.
      setImmediate(() => host.emit(child, { type: "turn/end", data: { turn: 1 } }));
    };
  }
  const run = (args) =>
    host.tools[0].execute(
      { target: "ws-1", summary: "把工作交接过去。", ...args },
      { agent: { session: source }, sessionId: source.id },
    );
  return { host, run, source, child, liveAgent };
};

test("takeover pauses the source goal and starts the successor only after the source turn", async (t) => {
  const dir = await freshStateDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const goals = fakeGoals();
  let visibilityTurns = 0;
  const hooks = {
    onPrompt: (request) => {
      if (request.sessionId !== "session-child") return;
      visibilityTurns += 1;
      setImmediate(() => host.emit(child, { type: "turn/end", data: { turn: 1 } }));
    },
  };
  const controller = makeController(hooks);
  const { host, run, source, child } = makeEnv({ goals, controller });

  const result = await run({ mode: "takeover", history: "summary" });

  assert.equal(result.mode, "takeover");
  assert.equal(result.sourceStopped, true);
  assert.deepEqual(result.sourceGoal, { id: "goal-1", phaseBefore: "active", phaseAfter: "paused" });
  assert.deepEqual(result.chain, { rootId: source.id, depth: 1, maxDepth: 20 });
  assert.equal(result.queued, true);
  assert.equal(result.briefAttached, true, "the visible brief must be durable before turn/end");
  assert.equal(result.turnStarted, false);
  assert.equal(controller.calls.created, 1);
  assert.equal(goals.phase, "paused");
  assert.deepEqual(goals.calls.map((call) => call.op), ["get", "pause"]);
  assert.equal(visibilityTurns, 1, "the visibility turn closes without a model call");

  const state = JSON.parse(await readFile(join(dir, "state.json"), "utf8"));
  const edge = state.handoffs["session-child"];
  assert.equal(edge.from, source.id);
  assert.equal(edge.rootId, source.id);
  assert.equal(edge.depth, 1);

  host.emit(source, { type: "turn/end", data: { turn: 1 } });
  await settle();
  assert.equal(controller.calls.prompts.length, 2);
  assert.equal(controller.calls.prompts[1].sessionId, "session-child");
  assert.match(controller.calls.prompts[1].content[0].text, /交接现在生效/);
  assert.doesNotMatch(controller.calls.prompts[1].content[0].text, /^【Handoff 交接简报/);
});

test("start_turn=false records the brief without starting a second turn", async (t) => {
  const dir = await freshStateDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hooks = {};
  const controller = makeController(hooks);
  const { host, run, source, child } = makeEnv({ goals: fakeGoals(), controller });
  hooks.onPrompt = (request) => {
    if (request.sessionId === "session-child") {
      setImmediate(() => host.emit(child, { type: "turn/end", data: { turn: 1 } }));
    }
  };

  const result = await run({ mode: "takeover", history: "summary", start_turn: false });
  assert.equal(result.turnStarted, false);
  assert.equal(result.briefAttached, true);
  assert.equal(controller.calls.prompts.length, 1, "the visibility turn is the only prompt");
  host.emit(source, { type: "turn/end", data: { turn: 1 } });
  await settle();
  assert.equal(controller.calls.prompts.length, 1);
});

test("a failed pause creates no successor and leaves the source untouched", async (t) => {
  const dir = await freshStateDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const goals = fakeGoals();
  goals.pause = async () => { throw new Error("pause exploded"); };
  const controller = makeController();
  const { run } = makeEnv({ goals, controller });

  await assert.rejects(
    () => run({ mode: "takeover", history: "summary" }),
    /暂停源会话 session-source 的 goal 失败[\s\S]*pause exploded/,
  );
  assert.equal(controller.calls.created, 0);
  assert.equal(goals.phase, "active");
  await assert.rejects(() => readFile(join(dir, "state.json")));
});

test("a failure after pausing restores the source goal", async (t) => {
  const dir = await freshStateDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const goals = fakeGoals();
  const controller = makeController({ onCreate: async () => { throw new Error("create exploded"); } });
  const { run } = makeEnv({ goals, controller });

  await assert.rejects(
    () => run({ mode: "takeover", history: "summary" }),
    /create exploded[\s\S]*已恢复为 active/,
  );
  assert.equal(goals.phase, "active");
  assert.deepEqual(goals.calls.map((call) => call.op), ["get", "pause", "resume"]);
});

test("a successor that exists keeps the source paused even when recording fails", async (t) => {
  const dir = await freshStateDir();
  const readOnly = join(dir, "readonly");
  await mkdir(readOnly);
  await writeFile(join(readOnly, "state.json"), JSON.stringify({ version: 1, handoffs: {}, updatedAt: 0 }));
  await chmod(readOnly, 0o500);
  t.after(async () => {
    await chmod(readOnly, 0o700);
    await rm(dir, { recursive: true, force: true });
  });
  process.env.DSH_HANDOFF_STATE_DIR = readOnly;
  const goals = fakeGoals();
  const controller = makeController();
  const { run } = makeEnv({ goals, controller });

  await assert.rejects(
    () => run({ mode: "takeover", history: "summary" }),
    /记录交接链失败[\s\S]*保持 paused/,
  );
  assert.equal(controller.calls.created, 1);
  assert.equal(goals.phase, "paused");
  assert.equal(goals.calls.some((call) => call.op === "resume"), false);
});

test("takeover without a goals service degrades to copy", async (t) => {
  const dir = await freshStateDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const controller = makeController();
  const { run } = makeEnv({ controller });

  const result = await run({ mode: "takeover", history: "summary" });
  assert.equal(result.sourceStopped, false);
  assert.match(result.note, /退化为 copy/);
  assert.equal(result.chain.depth, 1);
  assert.equal(controller.calls.created, 1);
  assert.equal(result.turnStarted, false, "a degraded takeover does not start a turn by default");
  assert.equal(controller.calls.prompts.length, 1, "only the visibility turn runs");
  await assert.rejects(() => readFile(join(dir, "state.json")), "a degraded takeover records no chain edge");
});

test("a source session without a goal stops nothing", async (t) => {
  const dir = await freshStateDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const goals = fakeGoals({ none: true });
  const controller = makeController();
  const { run } = makeEnv({ goals, controller });

  const result = await run({ mode: "takeover", history: "summary" });
  assert.equal(result.sourceStopped, true);
  assert.equal("sourceGoal" in result, false);
  assert.match(result.note, /没有 goal/);
  assert.equal(goals.calls.length, 1);
});

test("the chain limit refuses before any goal is read or successor created", async (t) => {
  const dir = await freshStateDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = fakeSession();
  await writeFile(join(dir, "state.json"), JSON.stringify({
    version: 1,
    updatedAt: Date.now(),
    handoffs: { [source.id]: { from: "root", at: Date.now(), rootId: "root", depth: 20 } },
  }));
  const goals = fakeGoals();
  const controller = makeController();
  const { run } = makeEnv({ goals, controller, source });

  await assert.rejects(
    () => run({ mode: "takeover", history: "summary" }),
    /第 21 层交接链[\s\S]*上限 20/,
  );
  assert.equal(goals.calls.length, 0);
  assert.equal(controller.calls.created, 0);
});

test("a repeated takeover is refused while the source goal stays paused", async (t) => {
  const dir = await freshStateDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = fakeSession();
  await writeFile(join(dir, "state.json"), JSON.stringify({
    version: 1,
    updatedAt: Date.now(),
    handoffs: { "session-old": { from: source.id, at: Date.now(), rootId: source.id, depth: 1 } },
  }));
  const goals = fakeGoals({ phase: "paused", revision: 9 });
  const controller = makeController();
  const { run } = makeEnv({ goals, controller, source });

  await assert.rejects(
    () => run({ mode: "takeover", history: "summary" }),
    /已经 takeover 交接给 session-old/,
  );
  assert.equal(controller.calls.created, 0);
  assert.equal(goals.calls.some((call) => call.op === "pause"), false);
});

test("copy leaves the source goal and the chain store alone", async (t) => {
  const dir = await freshStateDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hooks = {};
  const controller = makeController(hooks);
  const goals = fakeGoals();
  const { host, run, child } = makeEnv({ goals, controller });
  hooks.onPrompt = (request) => {
    if (request.sessionId === "session-child") {
      setImmediate(() => host.emit(child, { type: "turn/end", data: { turn: 1 } }));
    }
  };

  const result = await run({ history: "summary" });
  assert.equal(result.mode, "copy");
  assert.equal(result.sourceStopped, undefined);
  assert.equal(goals.calls.length, 0);
  await assert.rejects(() => readFile(join(dir, "state.json")));
});

test("the state store keeps 1000 recent edges and drops expired ones", async (t) => {
  const dir = await freshStateDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const now = Date.now();
  const handoffs = {};
  for (let index = 0; index < 1005; index += 1) {
    handoffs[`old-${index}`] = { from: "x", at: now - 1000, rootId: "x", depth: 1 };
  }
  handoffs.stale = { from: "x", at: now - 31 * 24 * 60 * 60 * 1000, rootId: "x", depth: 1 };
  await writeFile(join(dir, "state.json"), JSON.stringify({ version: 1, updatedAt: now, handoffs }));

  await recordTakeoverEdge({ sourceId: "src", childId: "new-child", rootId: "src", depth: 1 });
  const state = await readHandoffState();
  assert.equal(Object.keys(state.handoffs).length, 1000);
  assert.ok(state.handoffs["new-child"]);
  assert.equal(state.handoffs.stale, undefined);
});

test("a stale revision is retried once with the freshly read goal", async (t) => {
  const dir = await freshStateDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pauses = [];
  let gets = 0;
  const goals = {
    async get() {
      gets += 1;
      return { id: "goal-1", phase: "active", revision: gets === 1 ? 1 : 2 };
    },
    async pause(_agent, ref) {
      pauses.push(ref.revision);
      if (pauses.length === 1) {
        const error = new Error("stale revision");
        error.code = "GOAL_STALE_REVISION";
        throw error;
      }
      return { id: "goal-1", phase: "paused", revision: 3 };
    },
  };
  const controller = makeController();
  const { run } = makeEnv({ goals, controller });

  const result = await run({ mode: "takeover", history: "summary" });
  assert.equal(result.sourceStopped, true);
  assert.deepEqual(pauses, [1, 2]);
  assert.equal(gets, 2);
});

test("a foreign caller agent is retried through the live registry", async (t) => {
  const dir = await freshStateDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seen = [];
  const goals = {
    async get(agent) {
      seen.push(agent);
      if (agent?.id !== "session-source") {
        const error = new Error("GOAL_AGENT_NOT_LIVE");
        error.code = "GOAL_AGENT_NOT_LIVE";
        throw error;
      }
      return { id: "goal-1", phase: "active", revision: 3 };
    },
    async pause(agent, ref) {
      seen.push(agent);
      return { id: ref.id, phase: "paused", revision: ref.revision + 1 };
    },
    async resume() { throw new Error("unexpected resume"); },
  };
  const controller = makeController();
  const { run, liveAgent } = makeEnv({ goals, controller });

  const result = await run({ mode: "takeover", history: "summary" });
  assert.equal(result.sourceStopped, true);
  assert.deepEqual(result.sourceGoal, { id: "goal-1", phaseBefore: "active", phaseAfter: "paused" });
  assert.ok(seen.length >= 2);
  assert.notEqual(seen[0], liveAgent, "the first read uses the calling proxy");
  assert.ok(seen.slice(1).every((agent) => agent === liveAgent), "the retry and mutations use the live agent");
});

test("an unresolvable caller agent cancels the takeover", async (t) => {
  const dir = await freshStateDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const goals = {
    async get() {
      const error = new Error("GOAL_AGENT_NOT_LIVE");
      error.code = "GOAL_AGENT_NOT_LIVE";
      throw error;
    },
    async pause() { throw new Error("unexpected pause"); },
    async resume() { throw new Error("unexpected resume"); },
  };
  const controller = makeController();
  const { run } = makeEnv({ goals, controller, agents: { get: () => undefined } });

  await assert.rejects(
    () => run({ mode: "takeover", history: "summary" }),
    /无法确认源会话 session-source 的 goal 状态/,
  );
  assert.equal(controller.calls.created, 0);
});

test("a corrupt chain store refuses to be silently replaced", async (t) => {
  const dir = await freshStateDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "state.json");
  await writeFile(path, "{not json");
  const controller = makeController();
  const { run } = makeEnv({ goals: fakeGoals(), controller });

  await assert.rejects(
    () => run({ mode: "takeover", history: "summary" }),
    /已损坏，拒绝覆盖它/,
  );
  assert.equal(await readFile(path, "utf8"), "{not json");
  assert.equal(controller.calls.created, 0);
});

test("pruning keeps the expired ancestor of a recent edge", async (t) => {
  const dir = await freshStateDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const now = Date.now();
  await writeFile(join(dir, "state.json"), JSON.stringify({
    version: 1,
    updatedAt: now,
    handoffs: {
      "old-root": { from: "x", at: now - 31 * 24 * 60 * 60 * 1000, rootId: "x", depth: 1 },
      child: { from: "old-root", at: now, rootId: "old-root", depth: 2 },
    },
  }));

  await recordTakeoverEdge({ sourceId: "child", childId: "grand", rootId: "old-root", depth: 3 });
  const state = await readHandoffState();
  assert.ok(state.handoffs["old-root"], "the ancestor must survive pruning so depth is not reset");
  assert.ok(state.handoffs.child);
  assert.ok(state.handoffs.grand);
});

test("the chain-depth override accepts only plain positive integers", () => {
  const previous = process.env.DSH_HANDOFF_MAX_CHAIN_DEPTH;
  try {
    process.env.DSH_HANDOFF_MAX_CHAIN_DEPTH = "7";
    assert.equal(maxChainDepth(), 7);
    process.env.DSH_HANDOFF_MAX_CHAIN_DEPTH = "20abc";
    assert.equal(maxChainDepth(), 20);
    process.env.DSH_HANDOFF_MAX_CHAIN_DEPTH = "0";
    assert.equal(maxChainDepth(), 20);
    process.env.DSH_HANDOFF_MAX_CHAIN_DEPTH = " 9 ";
    assert.equal(maxChainDepth(), 9);
  } finally {
    if (previous === undefined) delete process.env.DSH_HANDOFF_MAX_CHAIN_DEPTH;
    else process.env.DSH_HANDOFF_MAX_CHAIN_DEPTH = previous;
  }
});

test("the state store follows DSH_HOME when no explicit dir is set", async () => {
  const previous = process.env.DSH_HANDOFF_STATE_DIR;
  const previousHome = process.env.DSH_HOME;
  try {
    delete process.env.DSH_HANDOFF_STATE_DIR;
    process.env.DSH_HOME = "/tmp/dsh-home-for-test";
    assert.equal(handoffStateDir(), "/tmp/dsh-home-for-test/handoff");
  } finally {
    if (previous === undefined) delete process.env.DSH_HANDOFF_STATE_DIR;
    else process.env.DSH_HANDOFF_STATE_DIR = previous;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  }
});

test("a failed deferred start keeps a summary brief in memory instead of appending it", async (t) => {
  const dir = await freshStateDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const appended = [];
  const child = fakeSession({ id: "session-child", append: (...args) => { appended.push(args); return {}; } });
  const hooks = { onPrompt: async () => { throw new Error("loop unavailable"); } };
  const controller = makeController(hooks);
  const { host, run, source } = makeEnv({ goals: fakeGoals(), controller, child });

  const result = await run({ mode: "takeover", history: "summary" });
  assert.equal(result.briefAttached, false);
  assert.equal(controller.calls.prompts.length, 1, "the visibility turn was attempted");
  host.emit(source, { type: "turn/end", data: { turn: 1 } });
  await settle();
  assert.equal(appended.length, 0, "an empty summary session cannot take an appended brief");
});
