/**
 * Source-goal ownership around a takeover handoff.
 *
 * A takeover creates a successor session before the source goal is handed
 * over, so the source goal is paused *before* any successor exists and is
 * resumed only if the successor was never created. Once a successor id is
 * known the source stays paused on purpose: resuming it would restart the
 * very auto-continuation loop the takeover is meant to stop.
 */

const messageOf = (error) => (error instanceof Error ? error.message : String(error));
const codeOf = (error) => (typeof error?.code === "string" ? error.code : "");

const isStaleGoalError = (error) =>
  codeOf(error) === "GOAL_STALE_REVISION" ||
  /GOAL_STALE_REVISION/.test(messageOf(error)) ||
  /stale revision/i.test(messageOf(error));

const isMissingAgentError = (error) =>
  codeOf(error) === "GOAL_AGENT_NOT_LIVE" || /GOAL_AGENT_NOT_LIVE/.test(messageOf(error));

const goalErrors = (sourceId) => ({
  unreadable: (error) =>
    new Error(
      `handoff: 无法读取源会话 ${sourceId} 的 goal（${messageOf(error)}）。` +
        "为避免交接后源会话继续自动续跑，已取消这次交接。"
    ),
  unconfirmed: () =>
    new Error(
      `handoff: 无法确认源会话 ${sourceId} 的 goal 状态：调用方 agent 不在 live registry 里。` +
        "无法判断源会话是否会自动续跑，为避免交接后留下两个写入者，已取消这次交接。"
    )
});

/**
 * Resolve the registry's live agent for the source session.
 *
 * A tool call can arrive with a proxy/foreign agent (the PTC executor wraps the
 * caller), in which case every goal mutation rejects with GOAL_AGENT_NOT_LIVE
 * even though the session is perfectly live. Treating that as "no goal" would
 * claim sourceStopped=true without ever confirming the pause, so retry once with
 * the live agent from the registry; if even that cannot be resolved, fail closed
 * and cancel the handoff. The returned agent must be used for pause/resume too.
 */
export async function resolveGoalAgent({ goals, agent, sourceId, resolveLiveAgent }) {
  const { unreadable, unconfirmed } = goalErrors(sourceId);
  try {
    return { agent, goal: await goals.get(agent) };
  } catch (error) {
    if (!isMissingAgentError(error)) throw unreadable(error);
    const live = resolveLiveAgent?.();
    if (live === undefined || live === null) throw unconfirmed();
    try {
      return { agent: live, goal: await goals.get(live) };
    } catch (retryError) {
      if (!isMissingAgentError(retryError)) throw unreadable(retryError);
      throw unconfirmed();
    }
  }
}

/**
 * Read the source session goal together with the agent that may mutate it.
 * Any other read failure aborts the handoff instead of silently leaving a goal
 * running behind a brand-new root.
 */
export async function readSourceGoal({ goals, agent, sourceId, resolveLiveAgent }) {
  return resolveGoalAgent({ goals, agent, sourceId, resolveLiveAgent });
}

const goalRef = (goal) => ({ id: goal.id, phaseBefore: goal.phase, phaseAfter: goal.phase });

/**
 * Pause the source goal before a successor is created.
 *
 * `previousChildId` is the latest successor recorded for this source. When
 * the source goal is still paused *and* such a successor exists, this is a
 * repeated handoff of a session that already handed over ownership; the
 * caller is told which successor owns the work now.
 */
export async function pauseSourceGoal({ goals, agent, sourceId, previousChildId, resolveLiveAgent }) {
  const resolved = await readSourceGoal({ goals, agent, sourceId, resolveLiveAgent });
  let writeAgent = resolved.agent;
  const goal = resolved.goal;
  if (goal === undefined || goal === null) {
    return { sourceStopped: true, sourceGoal: null, paused: undefined, reason: "no-goal", agent: writeAgent };
  }
  if (goal.phase === "paused" && previousChildId !== undefined) {
    throw new Error(
      `handoff: 源会话 ${sourceId} 已经 takeover 交接给 ${previousChildId}，且它的 goal 仍是 paused。` +
        "请在后继会话里继续；如果确实要从源会话再交接一次，先在源会话里 resume 这个 goal。"
    );
  }
  if (goal.phase !== "active") {
    return { sourceStopped: true, sourceGoal: goalRef(goal), paused: undefined, reason: "not-active", agent: writeAgent };
  }

  let paused;
  try {
    paused = await goals.pause(writeAgent, { id: goal.id, revision: goal.revision });
  } catch (error) {
    if (!isStaleGoalError(error)) {
      throw new Error(
        `handoff: 暂停源会话 ${sourceId} 的 goal 失败（${messageOf(error)}）；` +
          "没有创建后继会话，也没有改动源会话。"
      );
    }
    const fresh = await readSourceGoal({ goals, agent, sourceId, resolveLiveAgent });
    writeAgent = fresh.agent;
    if (fresh.goal === undefined || fresh.goal === null || fresh.goal.phase !== "active") {
      return {
        sourceStopped: true,
        sourceGoal: fresh.goal === undefined || fresh.goal === null ? null : goalRef(fresh.goal),
        paused: undefined,
        reason: "not-active",
        agent: writeAgent
      };
    }
    try {
      paused = await goals.pause(writeAgent, { id: fresh.goal.id, revision: fresh.goal.revision });
    } catch (retryError) {
      throw new Error(
        `handoff: 源会话 ${sourceId} 的 goal 在读取后又被改动，暂停失败（${messageOf(retryError)}）；` +
          "没有创建后继会话。"
      );
    }
  }
  return {
    sourceStopped: true,
    sourceGoal: {
      id: paused?.id ?? goal.id,
      phaseBefore: "active",
      phaseAfter: paused?.phase ?? "paused"
    },
    paused,
    reason: "paused",
    agent: writeAgent
  };
}

/**
 * Undo pauseSourceGoal. Only legal before a successor exists, so the paused
 * revision returned by pause is the one to resume.
 */
export async function resumeSourceGoal({ goals, agent, paused }) {
  if (paused === undefined) return { resumed: false };
  const resume = (ref) => goals.resume(agent, { id: ref.id, revision: ref.revision });
  try {
    await resume(paused);
    return { resumed: true };
  } catch (error) {
    if (!isStaleGoalError(error)) return { resumed: false, error };
    // Another writer (a user resume, or a goal round) touched the goal between
    // our pause and this compensation. Re-read and resume only if it is still
    // paused; an active goal needs no compensation.
    let fresh;
    try {
      fresh = await goals.get(agent);
    } catch (readError) {
      return { resumed: false, error: readError };
    }
    if (fresh === undefined || fresh === null || fresh.phase !== "paused") {
      return { resumed: false, error };
    }
    try {
      await resume(fresh);
      return { resumed: true };
    } catch (retryError) {
      return { resumed: false, error: retryError };
    }
  }
}
