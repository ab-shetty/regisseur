import fs from "node:fs";
import path from "node:path";

export const STATE_DIRNAME = ".codex-workorders";
export const DEFAULT_ROLLOVER_TOKENS = 150000;
export const DEFAULT_MAX_CONCURRENCY = 3;

export function slugify(input) {
  const slug = String(input)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) {
    throw new Error(`Could not derive a feature id from "${input}". Pass --feature-id explicitly.`);
  }
  return slug.slice(0, 60);
}

export function resolveStateRoot(cwd) {
  return path.join(cwd, STATE_DIRNAME);
}

export function resolveFeatureDir(cwd, featureId) {
  return path.join(resolveStateRoot(cwd), featureId);
}

export function resolveQueueFile(cwd, featureId) {
  return path.join(resolveFeatureDir(cwd, featureId), "queue.json");
}

export function resolveLogsDir(cwd, featureId) {
  return path.join(resolveFeatureDir(cwd, featureId), "logs");
}

export function featureExists(cwd, featureId) {
  return fs.existsSync(resolveQueueFile(cwd, featureId));
}

export function readQueue(cwd, featureId) {
  const file = resolveQueueFile(cwd, featureId);
  if (!fs.existsSync(file)) {
    throw new Error(`No work-order queue found for feature "${featureId}" (expected ${file}).`);
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function writeQueue(cwd, featureId, queue) {
  const file = resolveQueueFile(cwd, featureId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(queue, null, 2));
  fs.renameSync(tmp, file);
}

export function listFeatures(cwd) {
  const root = resolveStateRoot(cwd);
  if (!fs.existsSync(root)) {
    return [];
  }
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((featureId) => featureExists(cwd, featureId));
}

export function newQueue({ featureId, title, cwd, orders, rolloverThreshold, maxConcurrency }) {
  return {
    featureId,
    title,
    cwd,
    createdAt: new Date().toISOString(),
    threadId: null,
    cumulativeInputTokens: 0,
    rolloverThreshold: rolloverThreshold ?? DEFAULT_ROLLOVER_TOKENS,
    maxConcurrency: maxConcurrency ?? DEFAULT_MAX_CONCURRENCY,
    orders: orders.map((order) => normalizeOrder(order))
  };
}

export function normalizeOrder(order) {
  if (!order.id || !order.title || !order.prompt) {
    throw new Error(`Each work order needs id, title, and prompt. Got: ${JSON.stringify(order)}`);
  }
  return {
    id: order.id,
    title: order.title,
    prompt: order.prompt,
    dependsOn: Array.isArray(order.dependsOn) ? order.dependsOn : [],
    parallel: Boolean(order.parallel),
    freshThread: Boolean(order.freshThread) || Boolean(order.parallel),
    interactive: Boolean(order.interactive),
    status: "pending",
    attempts: 0,
    pid: null,
    threadId: null,
    logFile: null,
    summaryFile: null,
    exitFile: null,
    exitCode: null,
    summary: null,
    startedAt: null,
    completedAt: null,
    tmuxSession: null,
    launchedAtMs: null
  };
}

// Standalone /codex-workorders:live sessions live outside the queue system
// entirely (no feature, no init) — just enough state on disk so a separate
// `live-watch` invocation can find the right session to wait on.

export function resolveLiveFile(cwd, sessionName) {
  return path.join(resolveStateRoot(cwd), "_live", `${sessionName}.json`);
}

export function writeLiveState(cwd, sessionName, state) {
  const file = resolveLiveFile(cwd, sessionName);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
}

export function readLiveState(cwd, sessionName) {
  const file = resolveLiveFile(cwd, sessionName);
  if (!fs.existsSync(file)) {
    throw new Error(`No live session "${sessionName}" found (expected ${file}). Did you run live-start first?`);
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function findOrder(queue, orderId) {
  const order = queue.orders.find((candidate) => candidate.id === orderId);
  if (!order) {
    throw new Error(`No work order "${orderId}" in feature "${queue.featureId}".`);
  }
  return order;
}

export function dependenciesSatisfied(queue, order) {
  return order.dependsOn.every((depId) => {
    const dep = queue.orders.find((candidate) => candidate.id === depId);
    return dep && dep.status === "completed";
  });
}
