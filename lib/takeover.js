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

/**
 * Read the source session goal. A missing agent means there is no goal to
 * stop; any other failure aborts the handoff instead of silently leaving a
 * goal running behind a brand-new root.
 */
export async function readSourceGoal({ goals, agent, sourceId }) {
  try {
    return await goals.get(agent);
  } catch (error) {
    if (isMissingAgentError(error)) return undefined;
    throw new Error(
      `handoff: 无法读取源会话 ${sourceId} 的 goal（${messageOf(error)}）。` +
        "为避免交接后源会话继续自动续跑，已取消这次交接。"
    );
  }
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
export async function pauseSourceGoal({ goals, agent, sourceId, previousChildId }) {
  const goal = await readSourceGoal({ goals, agent, sourceId });
  if (goal === undefined || goal === null) {
    return { sourceStopped: true, sourceGoal: null, paused: undefined, reason: "no-goal" };
  }
  if (goal.phase === "paused" && previousChildId !== undefined) {
    throw new Error(
      `handoff: 源会话 ${sourceId} 已经 takeover 交接给 ${previousChildId}，且它的 goal 仍是 paused。` +
        "请在后继会话里继续；如果确实要从源会话再交接一次，先在源会话里 resume 这个 goal。"
    );
  }
  if (goal.phase !== "active") {
    return { sourceStopped: true, sourceGoal: goalRef(goal), paused: undefined, reason: "not-active" };
  }

  let paused;
  try {
    paused = await goals.pause(agent, { id: goal.id, revision: goal.revision });
  } catch (error) {
    if (!isStaleGoalError(error)) {
      throw new Error(
        `handoff: 暂停源会话 ${sourceId} 的 goal 失败（${messageOf(error)}）；` +
          "没有创建后继会话，也没有改动源会话。"
      );
    }
    const fresh = await readSourceGoal({ goals, agent, sourceId });
    if (fresh === undefined || fresh === null || fresh.phase !== "active") {
      return {
        sourceStopped: true,
        sourceGoal: fresh === undefined || fresh === null ? null : goalRef(fresh),
        paused: undefined,
        reason: "not-active"
      };
    }
    try {
      paused = await goals.pause(agent, { id: fresh.id, revision: fresh.revision });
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
    reason: "paused"
  };
}

/**
 * Undo pauseSourceGoal. Only legal before a successor exists, so the paused
 * revision returned by pause is the one to resume.
 */
export async function resumeSourceGoal({ goals, agent, paused }) {
  if (paused === undefined) return { resumed: false };
  try {
    await goals.resume(agent, { id: paused.id, revision: paused.revision });
    return { resumed: true };
  } catch (error) {
    return { resumed: false, error };
  }
}
