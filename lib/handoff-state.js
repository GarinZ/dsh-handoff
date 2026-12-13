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
import { join } from "node:path";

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
  return typeof override === "string" && override.trim().length > 0 ? override.trim() : join(homeDir(), "handoff");
}

export function handoffStatePath() {
  return join(handoffStateDir(), "state.json");
}

export function maxChainDepth() {
  const raw = process.env.DSH_HANDOFF_MAX_CHAIN_DEPTH;
  const parsed = typeof raw === "string" ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_DEPTH;
}

const emptyState = () => ({ version: VERSION, handoffs: {}, updatedAt: 0 });

const validRecord = (record) =>
  record !== null &&
  typeof record === "object" &&
  typeof record.from === "string" &&
  Number.isFinite(record.at) &&
  Number.isFinite(record.depth);

export async function readHandoffState() {
  let raw;
  try {
    raw = await readFile(handoffStatePath(), "utf8");
  } catch {
    return emptyState();
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || parsed.handoffs === null || typeof parsed.handoffs !== "object") {
      return emptyState();
    }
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
  } catch {
    return emptyState();
  }
}

let writeQueue = Promise.resolve();
const serialized = (task) => {
  const next = writeQueue.then(task, task);
  writeQueue = next.then(() => undefined, () => undefined);
  return next;
};

function prune(state, now) {
  const kept = Object.entries(state.handoffs)
    .filter(([, record]) => now - record.at <= TTL_MS)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, KEEP_RECORDS);
  state.handoffs = Object.fromEntries(kept);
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
export async function chainPosition(sourceId) {
  const state = await readHandoffState();
  const parent = state.handoffs[sourceId];
  return {
    parent,
    rootId: parent?.rootId ?? sourceId,
    depth: (parent?.depth ?? 0) + 1,
    maxDepth: maxChainDepth()
  };
}

/** Latest successor this source already handed off to, if any. */
export async function latestTakeoverChild(sourceId) {
  const state = await readHandoffState();
  let best;
  for (const [childId, record] of Object.entries(state.handoffs)) {
    if (record.from !== sourceId) continue;
    if (best === undefined || record.at > best.at) best = { childId, ...record };
  }
  return best;
}
