/**
 * Durable bookkeeping for takeover handoffs.
 *
 * Only takeover edges are recorded. Keying by the *successor* id (not the
 * source) means each session has at most one takeover parent, so a source
 * that hands off twice never erases the earlier chain edge.
 *
 * The file is written through a temp file + rename; in-process writers are
 * serialized so two concurrent handoffs cannot read-modify-write over each
 * other.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const VERSION = 1;
const DEFAULT_MAX_DEPTH = 20;
const KEEP_RECORDS = 1000;
const TTL_MS = 30 * 24 * 60 * 60 * 1000;

const homeDir = () => {
  const home = process.env.DSH_HOME;
  return typeof home === "string" && home.trim().length > 0 ? home.trim() : join(homedir(), ".dsh");
};

export function handoffStateDir() {
  const override = process.env.DSH_HANDOFF_STATE_DIR;
  if (typeof override === "string" && override.trim().length > 0) {
    const dir = override.trim();
    if (!isAbsolute(dir)) {
      throw new Error(`handoff: DSH_HANDOFF_STATE_DIR 必须是绝对路径（当前为 "${dir}"）。`);
    }
    return dir;
  }
  return join(homeDir(), "handoff");
}

export function handoffStatePath() {
  return join(handoffStateDir(), "state.json");
}

export function maxChainDepth() {
  const raw = process.env.DSH_HANDOFF_MAX_CHAIN_DEPTH;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  // Strict digits: parseInt would silently accept "20abc" as 20.
  if (!/^[1-9]\d*$/.test(trimmed)) return DEFAULT_MAX_DEPTH;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : DEFAULT_MAX_DEPTH;
}

const emptyState = () => ({ version: VERSION, handoffs: {}, updatedAt: 0 });

const validRecord = (record) =>
  record !== null &&
  typeof record === "object" &&
  typeof record.from === "string" &&
  Number.isFinite(record.at) &&
  Number.isFinite(record.depth);

export async function readHandoffState() {
  const path = handoffStatePath();
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return emptyState();
    // A transient read failure must not look like "no chain yet": the next
    // write would replace the whole store and silently reset every chain.
    throw new Error(`handoff: 无法读取交接链状态 ${path}（${error instanceof Error ? error.message : String(error)}）。`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`handoff: 交接链状态文件 ${path} 已损坏，拒绝覆盖它（${error instanceof Error ? error.message : String(error)}）。`);
  }
  if (parsed === null || typeof parsed !== "object" || parsed.handoffs === null || typeof parsed.handoffs !== "object") {
    throw new Error(`handoff: 交接链状态文件 ${path} 结构不正确，拒绝覆盖它。`);
  }
  {
    const handoffs = {};
    for (const [childId, record] of Object.entries(parsed.handoffs)) {
      if (!validRecord(record)) continue;
      handoffs[childId] = {
        from: record.from,
        at: record.at,
        rootId: typeof record.rootId === "string" ? record.rootId : record.from,
        depth: record.depth
      };
    }
    return { version: VERSION, handoffs, updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0 };
  }
}

let writeQueue = Promise.resolve();
const serialized = (task) => {
  const next = writeQueue.then(task, task);
  writeQueue = next.then(() => undefined, () => undefined);
  return next;
};

function prune(state, now) {
  const recent = Object.entries(state.handoffs)
    .filter(([, record]) => now - record.at <= TTL_MS)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, KEEP_RECORDS);
  const kept = new Map(recent);
  // Keep an ancestor even after it expired: dropping the parent edge would
  // make its successor look like a chain root and reset its depth.
  const queue = recent.map(([childId]) => childId);
  for (let index = 0; index < queue.length; index += 1) {
    const parentId = state.handoffs[queue[index]]?.from;
    if (typeof parentId !== "string" || kept.has(parentId)) continue;
    const parent = state.handoffs[parentId];
    if (parent === undefined) continue;
    kept.set(parentId, parent);
    queue.push(parentId);
  }
  state.handoffs = Object.fromEntries(
    [...kept.entries()].sort((a, b) => b[1].at - a[1].at)
  );
}

export async function recordTakeoverEdge({ sourceId, childId, rootId, depth }) {
  return serialized(async () => {
    const state = await readHandoffState();
    const now = Date.now();
    state.handoffs[childId] = { from: sourceId, at: now, rootId, depth };
    state.updatedAt = now;
    prune(state, now);
    await mkdir(handoffStateDir(), { recursive: true });
    const path = handoffStatePath();
    const temp = `${path}.${process.pid}.${now}.tmp`;
    await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(temp, path);
    return state.handoffs[childId];
  });
}

/** Position of the handoff that would create a successor for `sourceId`. */
export function chainPosition(sourceId) {
  return serialized(async () => {
    const state = await readHandoffState();
    const parent = state.handoffs[sourceId];
    return {
      parent,
      rootId: parent?.rootId ?? sourceId,
      depth: (parent?.depth ?? 0) + 1,
      maxDepth: maxChainDepth()
    };
  });
}

/** Latest successor this source already handed off to, if any. */
export function latestTakeoverChild(sourceId) {
  return serialized(async () => {
    const state = await readHandoffState();
    let best;
    for (const [childId, record] of Object.entries(state.handoffs)) {
      if (record.from !== sourceId) continue;
      if (best === undefined || record.at > best.at) best = { childId, ...record };
    }
    return best;
  });
}
