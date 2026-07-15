#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

import {
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_ROLLOVER_TOKENS,
  dependenciesSatisfied,
  featureExists,
  findOrder,
  listFeatures,
  newQueue,
  readLiveState,
  readQueue,
  resolveFeatureDir,
  resolveLogsDir,
  slugify,
  writeLiveState,
  writeQueue
} from "./lib/state.mjs";
import {
  isOrderFinished,
  parseLog,
  readExitCode,
  readResult,
  resolveApproval,
  resumeOrder,
  startFreshOrder
} from "./lib/codex.mjs";
import {
  attachCommand,
  killTmuxSession,
  sendPromptToSession,
  sendSlashCommand,
  startInteractiveSession,
  tmuxSessionAlive,
  tmuxSessionName,
  waitForInteractiveIdle
} from "./lib/interactive.mjs";

const VALID_SANDBOX = new Set(["read-only", "workspace-write", "danger-full-access"]);

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith("--")) {
      continue;
    }
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { command, flags };
}

function fail(message) {
  process.stderr.write(`workorders: ${message}\n`);
  process.exit(1);
}

function requireFlag(flags, name) {
  const value = flags[name];
  if (value === undefined || value === true) {
    fail(`--${name} is required`);
  }
  return value;
}

function resolveCwd(flags) {
  const cwd = flags.cwd ? path.resolve(flags.cwd) : process.cwd();
  if (!fs.existsSync(cwd)) {
    fail(`--cwd "${cwd}" does not exist`);
  }
  return cwd;
}

// --- init ---------------------------------------------------------------

function cmdInit(flags) {
  const cwd = resolveCwd(flags);
  const title = requireFlag(flags, "title");
  const featureId = flags["feature-id"] ? slugify(flags["feature-id"]) : slugify(title);
  const ordersFile = requireFlag(flags, "orders-file");
  const sandbox = flags.sandbox ?? "workspace-write";
  if (!VALID_SANDBOX.has(sandbox)) {
    fail(`--sandbox must be one of ${[...VALID_SANDBOX].join(", ")}`);
  }
  let approval;
  try {
    approval = resolveApproval(flags.yolo ? "yolo" : flags.approval);
  } catch (error) {
    fail(error.message);
  }
  if (featureExists(cwd, featureId)) {
    fail(`Feature "${featureId}" already exists. Pick a different --feature-id or /codex-workorders:resume it.`);
  }

  const rawOrders = JSON.parse(fs.readFileSync(path.resolve(ordersFile), "utf8"));
  if (!Array.isArray(rawOrders) || rawOrders.length === 0) {
    fail("--orders-file must contain a non-empty JSON array of work orders");
  }

  const ids = new Set();
  for (const order of rawOrders) {
    if (ids.has(order.id)) {
      fail(`Duplicate work order id "${order.id}"`);
    }
    ids.add(order.id);
  }
  for (const order of rawOrders) {
    for (const dep of order.dependsOn ?? []) {
      if (!ids.has(dep)) {
        fail(`Work order "${order.id}" depends on unknown order "${dep}"`);
      }
    }
  }

  const queue = newQueue({
    featureId,
    title,
    cwd,
    orders: rawOrders,
    rolloverThreshold: flags["rollover-threshold"] ? Number(flags["rollover-threshold"]) : DEFAULT_ROLLOVER_TOKENS,
    maxConcurrency: flags["max-concurrency"] ? Number(flags["max-concurrency"]) : DEFAULT_MAX_CONCURRENCY
  });
  queue.sandbox = sandbox;
  queue.approval = approval;

  fs.mkdirSync(resolveLogsDir(cwd, featureId), { recursive: true });
  writeQueue(cwd, featureId, queue);

  process.stdout.write(
    `Created feature "${featureId}" with ${queue.orders.length} work order(s) at ${resolveFeatureDir(cwd, featureId)}\n`
  );
}

// --- shared: finalize any orders whose codex process has exited ---------

function finalizeRunningOrders(queue, cwd) {
  const featureId = queue.featureId;
  let changed = false;

  for (const order of queue.orders) {
    if (order.status !== "running" || order.interactive) {
      // Interactive orders are attended: they're finalized by watch-interactive
      // when the session goes idle, not by polling an exit-file sentinel here.
      continue;
    }
    if (!isOrderFinished(order.exitFile)) {
      continue;
    }

    const exitCode = readExitCode(order.exitFile);
    const { status, summary } = readResult(order.summaryFile);
    const { threadId, inputTokens } = parseLog(order.logFile);

    order.exitCode = exitCode;
    order.summary = summary;
    order.completedAt = new Date().toISOString();
    // exit code is a crash check only; codex's own reported status is what
    // decides success (see readResult in lib/codex.mjs for why).
    order.status = exitCode === 0 && status === "completed" ? "completed" : "failed";
    if (threadId) {
      order.threadId = threadId;
    }

    if (!order.freshThread) {
      if (threadId && !queue.threadId) {
        queue.threadId = threadId;
      }
      queue.cumulativeInputTokens += inputTokens;
    }

    changed = true;
  }

  if (changed) {
    writeQueue(cwd, featureId, queue);
  }
  return queue;
}

// --- dispatch -------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// One mechanical pass: finalize whatever finished, start whatever's ready.
// Shared by the single-shot `dispatch` command and the looping `run-queue`
// command below.
async function dispatchCycle(cwd, featureId) {
  let queue = readQueue(cwd, featureId);
  queue = finalizeRunningOrders(queue, cwd);

  const logsDir = resolveLogsDir(cwd, featureId);
  fs.mkdirSync(logsDir, { recursive: true });

  const dispatchedOrderIds = [];
  const dispatchedInteractiveOrderIds = [];
  const attachHints = [];

  const mainBusy = queue.orders.some((o) => o.status === "running" && !o.freshThread);
  const readyOrders = queue.orders.filter((o) => o.status === "pending" && dependenciesSatisfied(queue, o));

  const sequentialReady = readyOrders.filter((o) => !o.freshThread);
  if (!mainBusy && sequentialReady.length > 0) {
    const order = sequentialReady[0];
    const hint = await dispatchOne(queue, cwd, logsDir, order);
    dispatchedOrderIds.push(order.id);
    if (order.interactive) dispatchedInteractiveOrderIds.push(order.id);
    if (hint) attachHints.push(hint);
  }

  const runningParallel = queue.orders.filter((o) => o.status === "running" && o.freshThread).length;
  const parallelReady = readyOrders.filter((o) => o.freshThread);
  const capacity = Math.max(0, queue.maxConcurrency - runningParallel);
  for (const order of parallelReady.slice(0, capacity)) {
    const hint = await dispatchOne(queue, cwd, logsDir, order);
    dispatchedOrderIds.push(order.id);
    if (order.interactive) dispatchedInteractiveOrderIds.push(order.id);
    if (hint) attachHints.push(hint);
  }

  writeQueue(cwd, featureId, queue);

  const runningOrders = queue.orders.filter((o) => o.status === "running").map((o) => ({ id: o.id, interactive: o.interactive }));
  const pendingCount = queue.orders.filter((o) => o.status === "pending").length;
  const anyFailed = queue.orders.some((o) => o.status === "failed");

  return {
    queue,
    dispatchedOrderIds,
    dispatchedInteractiveOrderIds,
    attachHints,
    runningOrders,
    pendingCount,
    anyFailed,
    blockedOnDeps: dispatchedOrderIds.length === 0 && runningOrders.length === 0 && pendingCount > 0,
    done: runningOrders.length === 0 && pendingCount === 0
  };
}

async function cmdDispatch(flags) {
  const cwd = resolveCwd(flags);
  const featureId = requireFlag(flags, "feature-id");
  const cycle = await dispatchCycle(cwd, featureId);

  if (cycle.dispatchedOrderIds.length === 0) {
    if (cycle.runningOrders.length > 0) {
      process.stdout.write(`No new orders dispatched. ${cycle.runningOrders.length} still running. Call dispatch again shortly.\n`);
    } else if (cycle.pendingCount > 0) {
      process.stdout.write(`No new orders dispatched. ${cycle.pendingCount} pending order(s) are blocked on dependencies that did not complete.\n`);
    } else {
      process.stdout.write("Nothing to dispatch. All work orders are completed or failed.\n");
    }
  } else {
    process.stdout.write(`Dispatched: ${cycle.dispatchedOrderIds.join(", ")}\n`);
  }

  for (const hint of cycle.attachHints) {
    process.stdout.write(hint + "\n");
  }

  printStatus(cycle.queue);
}

const DEFAULT_RUN_QUEUE_POLL_MS = 15000;

// Drives the queue to a stopping point in a single call, instead of Claude
// running a blocking foreground sleep loop. Meant to be launched with
// run_in_background: true (same pattern as watch-interactive) so the
// harness notifies Claude when something needs attention, and Claude's
// conversation with the user isn't blocked while batch orders run.
//
// Stops and returns (does not keep looping) when:
//  - an interactive order was just dispatched (needs its own watch-interactive
//    and, usually, a human to actually look at it)
//  - any order is failed (needs a retry decision, see SKILL.md step 4)
//  - the queue is fully drained (done)
//  - everything still running is an interactive order someone else is
//    already watching — nothing left for this loop to usefully wait on
async function cmdRunQueue(flags) {
  const cwd = resolveCwd(flags);
  const featureId = requireFlag(flags, "feature-id");
  const pollMs = flags["poll-interval-ms"] ? Number(flags["poll-interval-ms"]) : DEFAULT_RUN_QUEUE_POLL_MS;

  for (;;) {
    const cycle = await dispatchCycle(cwd, featureId);

    if (cycle.attachHints.length > 0) {
      process.stdout.write("Queue paused: interactive work order(s) started.\n");
      for (const hint of cycle.attachHints) process.stdout.write(hint + "\n");
      printStatus(cycle.queue);
      return;
    }

    if (cycle.anyFailed) {
      process.stdout.write("Queue paused: a work order failed and needs attention (see SKILL.md step 4 — retry or ask the user).\n");
      printStatus(cycle.queue);
      return;
    }

    if (cycle.done) {
      process.stdout.write("Queue complete — all work orders are completed or failed.\n");
      printStatus(cycle.queue);
      return;
    }

    const onlyInteractiveRunning =
      cycle.runningOrders.length > 0 && cycle.runningOrders.every((o) => o.interactive);
    if (cycle.dispatchedOrderIds.length === 0 && onlyInteractiveRunning) {
      process.stdout.write(
        "Queue paused: everything left to wait on is an interactive order already in progress — " +
          "make sure watch-interactive is running for it, then call run-queue again once it finishes.\n"
      );
      printStatus(cycle.queue);
      return;
    }

    await sleep(pollMs);
  }
}

async function dispatchOne(queue, cwd, logsDir, order) {
  if (order.interactive) {
    return dispatchInteractiveOne(queue, cwd, order);
  }

  const attempt = order.attempts + 1;
  const logFile = path.join(logsDir, `${order.id}.attempt${attempt}.log`);
  const summaryFile = path.join(logsDir, `${order.id}.attempt${attempt}.summary.txt`);
  const exitFile = path.join(logsDir, `${order.id}.attempt${attempt}.exit`);

  let pid;
  if (!order.freshThread && queue.threadId) {
    ({ pid } = resumeOrder({
      threadId: queue.threadId,
      prompt: order.prompt,
      cwd,
      approval: queue.approval,
      logFile,
      summaryFile,
      exitFile
    }));
  } else {
    ({ pid } = startFreshOrder({
      prompt: order.prompt,
      cwd,
      sandbox: queue.sandbox,
      approval: queue.approval,
      logFile,
      summaryFile,
      exitFile
    }));
  }

  order.status = "running";
  order.attempts = attempt;
  order.pid = pid;
  order.logFile = logFile;
  order.summaryFile = summaryFile;
  order.exitFile = exitFile;
  order.startedAt = new Date().toISOString();
  order.exitCode = null;
  return null;
}

async function dispatchInteractiveOne(queue, cwd, order) {
  const sessionName = tmuxSessionName(queue.featureId, order.id);
  const threadId = !order.freshThread && queue.threadId ? queue.threadId : null;
  const launchedAtMs = Date.now();

  // Continue in the SAME tmux session when a previous main-thread
  // interactive order's window is still alive: the prompt is typed into
  // the existing Codex TUI (which already holds this thread), so the user
  // keeps watching one window per feature instead of chasing a new
  // session name for every order.
  if (threadId) {
    const prev = queue.orders
      .filter((o) => o.id !== order.id && o.interactive && o.threadId === threadId && o.tmuxSession)
      .pop();
    if (prev && tmuxSessionAlive(prev.tmuxSession)) {
      sendPromptToSession(prev.tmuxSession, order.prompt);
      order.status = "running";
      order.attempts += 1;
      order.tmuxSession = prev.tmuxSession;
      order.launchedAtMs = launchedAtMs;
      order.startedAt = new Date(launchedAtMs).toISOString();
      order.pid = null;
      order.threadId = threadId;
      return (
        `Interactive order "${order.id}" continues in the existing session: ${attachCommand(prev.tmuxSession)}\n` +
        `  To be notified the instant it goes idle, run in the background:\n` +
        `  node "${new URL("workorders.mjs", import.meta.url).pathname}" watch-interactive --feature-id "${queue.featureId}" --order "${order.id}" --cwd "${cwd}"`
      );
    }
  }

  await startInteractiveSession({
    sessionName,
    cwd,
    prompt: order.prompt,
    threadId,
    sandbox: queue.sandbox,
    approval: queue.approval
  });

  order.status = "running";
  order.attempts += 1;
  order.tmuxSession = sessionName;
  order.launchedAtMs = launchedAtMs;
  order.startedAt = new Date(launchedAtMs).toISOString();
  order.pid = null;
  // Known up front when resuming (we picked it), so watch-interactive can
  // look the rollout file up directly instead of guessing by recency —
  // a resumed session's rollout file keeps its original launch timestamp.
  order.threadId = threadId;

  return (
    `Interactive order "${order.id}" is live. Watch or steer it with: ${attachCommand(sessionName)}\n` +
    `  To be notified the instant it goes idle, run in the background:\n` +
    `  node "${new URL("workorders.mjs", import.meta.url).pathname}" watch-interactive --feature-id "${queue.featureId}" --order "${order.id}" --cwd "${cwd}"`
  );
}

// --- status / report ------------------------------------------------------

function printStatus(queue) {
  const lines = [];
  lines.push(`Feature: ${queue.featureId} — ${queue.title}`);
  if (queue.threadId) {
    lines.push(`Main thread: ${queue.threadId} (${queue.cumulativeInputTokens} input tokens)`);
    if (queue.cumulativeInputTokens > queue.rolloverThreshold) {
      lines.push(
        `WARNING: main thread has exceeded the ${queue.rolloverThreshold}-token rollover threshold. Consider a fresh thread for remaining sequential orders.`
      );
    }
  }
  for (const order of queue.orders) {
    const dep = order.dependsOn.length ? ` (needs: ${order.dependsOn.join(", ")})` : "";
    const kind = order.freshThread ? "fresh-thread" : "main-thread";
    lines.push(`  [${order.status}] ${order.id} — ${order.title} [${kind}]${dep}`);
    if (order.status === "failed") {
      lines.push(`    attempt ${order.attempts}, exit ${order.exitCode}: ${order.summary}`);
    }
  }
  process.stdout.write(lines.join("\n") + "\n");
}

function cmdStatus(flags) {
  const cwd = resolveCwd(flags);
  const featureId = flags["feature-id"];
  if (!featureId || featureId === true) {
    cmdList(flags);
    return;
  }
  let queue = readQueue(cwd, featureId);
  queue = finalizeRunningOrders(queue, cwd);
  printStatus(queue);
}

function cmdReport(flags) {
  const cwd = resolveCwd(flags);
  const featureId = requireFlag(flags, "feature-id");
  let queue = readQueue(cwd, featureId);
  queue = finalizeRunningOrders(queue, cwd);

  const incomplete = queue.orders.filter((o) => o.status !== "completed");
  const lines = [`# ${queue.title}`, ""];
  for (const order of queue.orders) {
    lines.push(`## ${order.id}: ${order.title} (${order.status})`);
    lines.push(order.summary ?? "(not yet run)");
    lines.push("");
  }
  if (incomplete.length > 0) {
    lines.push(`Incomplete: ${incomplete.map((o) => `${o.id} (${o.status})`).join(", ")}`);
  }
  process.stdout.write(lines.join("\n") + "\n");
}

// --- watch-interactive ------------------------------------------------------

// Blocks until the given interactive order's Codex session goes idle (its
// rollout log records a task_complete event), then finalizes it into the
// queue exactly like a batch order. Meant to be launched with
// run_in_background: true right after `dispatch` starts an interactive
// order, so Claude gets notified the moment Codex stops working instead of
// polling or waiting for the user to check back in.
async function cmdWatchInteractive(flags) {
  const cwd = resolveCwd(flags);
  const featureId = requireFlag(flags, "feature-id");
  const orderId = requireFlag(flags, "order");

  const queue = readQueue(cwd, featureId);
  const order = findOrder(queue, orderId);
  if (!order.interactive) {
    fail(`Work order "${orderId}" is not an interactive order.`);
  }
  if (order.status !== "running") {
    fail(`Work order "${orderId}" is "${order.status}", not "running". Nothing to watch.`);
  }
  const sessionName = order.tmuxSession;

  const result = await waitForInteractiveIdle({
    cwd,
    sinceMs: order.launchedAtMs,
    knownSessionId: order.threadId,
    sessionName
  });

  // Re-read: this call can block for a long time, and a concurrent `cancel`
  // may have already finalized this order while we were waiting. Don't
  // clobber that with a stale result.
  const freshQueue = readQueue(cwd, featureId);
  const freshOrder = findOrder(freshQueue, orderId);
  if (freshOrder.status !== "running") {
    process.stdout.write(
      `Work order "${orderId}" was already finalized elsewhere (status: ${freshOrder.status}). Nothing to do.\n`
    );
    return;
  }

  // Going idle isn't success on its own (e.g. codex can idle out waiting on
  // an approval it can't get) — waitForInteractiveIdle already forced a
  // structured status classification, so trust that, not just "it stopped."
  freshOrder.status = result.status === "completed" ? "completed" : "failed";
  freshOrder.summary = result.lastAgentMessage;
  freshOrder.completedAt = new Date().toISOString();
  freshOrder.threadId = result.sessionId;

  if (!freshOrder.freshThread) {
    if (!freshQueue.threadId) {
      freshQueue.threadId = result.sessionId;
    }
    freshQueue.cumulativeInputTokens += result.inputTokens;
  }

  writeQueue(cwd, featureId, freshQueue);
  order.status = freshOrder.status;

  const sessionStillAlive = tmuxSessionAlive(order.tmuxSession);
  process.stdout.write(
    `Interactive order "${orderId}" went idle and is now ${order.status}.\n` +
      `Summary: ${result.lastAgentMessage}\n` +
      (sessionStillAlive
        ? `The tmux session "${order.tmuxSession}" is still alive: ${attachCommand(order.tmuxSession)}\n`
        : `The tmux session "${order.tmuxSession}" has ended.\n`) +
      (order.status === "completed"
        ? "Call dispatch to continue the queue.\n"
        : "This needs attention before continuing — steer it in the tmux session yourself, or retry it once you know what to change.\n")
  );
}

// --- live-start / live-watch (standalone, no queue) ------------------------

function defaultLiveSessionName() {
  return `wo-live-${Date.now()}`;
}

async function cmdLiveStart(flags) {
  const cwd = resolveCwd(flags);
  const prompt = requireFlag(flags, "prompt");
  const sessionName = flags["session-name"] && flags["session-name"] !== true
    ? tmuxSessionName("live", flags["session-name"])
    : defaultLiveSessionName();
  const sandbox = flags.sandbox && flags.sandbox !== true ? flags.sandbox : undefined;
  if (sandbox && !VALID_SANDBOX.has(sandbox)) {
    fail(`--sandbox must be one of ${[...VALID_SANDBOX].join(", ")}`);
  }
  let approval;
  try {
    approval = resolveApproval(flags.yolo ? "yolo" : flags.approval);
  } catch (error) {
    fail(error.message);
  }

  const launchedAtMs = Date.now();
  await startInteractiveSession({ sessionName, cwd, prompt, threadId: null, sandbox, approval });
  writeLiveState(cwd, sessionName, { sessionName, cwd, prompt, launchedAtMs, sandbox, approval });

  process.stdout.write(
    `Live session "${sessionName}" started. Watch or steer it with: ${attachCommand(sessionName)}\n` +
      `To be notified the instant it goes idle, run in the background:\n` +
      `  node "${new URL("workorders.mjs", import.meta.url).pathname}" live-watch --session-name "${sessionName}" --cwd "${cwd}"\n`
  );
}

async function cmdLiveWatch(flags) {
  const cwd = resolveCwd(flags);
  const sessionName = requireFlag(flags, "session-name");
  const state = readLiveState(cwd, sessionName);

  const result = await waitForInteractiveIdle({
    cwd,
    sinceMs: state.launchedAtMs,
    sessionName,
    knownSessionId: state.sessionId
  });

  writeLiveState(cwd, sessionName, {
    ...state,
    idleAt: new Date().toISOString(),
    sessionId: result.sessionId,
    status: result.status,
    lastAgentMessage: result.lastAgentMessage
  });

  process.stdout.write(
    `Live session "${sessionName}" went idle (${result.status}).\n` +
      `Summary: ${result.lastAgentMessage}\n` +
      `Still attachable if you want to keep going: ${attachCommand(sessionName)}\n`
  );
}

// Continues the same live conversation with a new prompt, instead of
// starting a fresh session. If the tmux window is still open, types the
// prompt straight into it (the same as if the user typed it themselves). If
// it's gone (closed terminal, etc.) but we know the underlying Codex thread
// from a previous live-watch, opens a new tmux window resuming that same
// thread so continuity isn't lost just because the window died.
async function cmdLiveContinue(flags) {
  const cwd = resolveCwd(flags);
  const sessionName = requireFlag(flags, "session-name");
  const prompt = requireFlag(flags, "prompt");
  const state = readLiveState(cwd, sessionName);

  const launchedAtMs = Date.now();

  if (tmuxSessionAlive(sessionName)) {
    if (prompt.startsWith("/")) {
      // Slash commands like /compact can be silently rejected mid-turn
      // ("disabled while a task is in progress") instead of queuing —
      // verify it was actually accepted before reporting success.
      const result = sendSlashCommand(sessionName, prompt);
      if (!result.accepted) {
        fail(`Codex rejected "${prompt}": ${result.reason} Wait until it's idle and try again.`);
      }
    } else {
      sendPromptToSession(sessionName, prompt);
    }
  } else if (state.sessionId) {
    await startInteractiveSession({
      sessionName,
      cwd,
      prompt,
      threadId: state.sessionId,
      sandbox: state.sandbox,
      approval: state.approval
    });
  } else {
    fail(
      `Live session "${sessionName}" isn't running and there's no known Codex thread to resume. Start a new one with live-start.`
    );
  }

  writeLiveState(cwd, sessionName, { ...state, prompt, launchedAtMs });

  process.stdout.write(
    `Sent follow-up to live session "${sessionName}". Watch or steer it with: ${attachCommand(sessionName)}\n` +
      `To be notified the instant it goes idle, run in the background:\n` +
      `  node "${new URL("workorders.mjs", import.meta.url).pathname}" live-watch --session-name "${sessionName}" --cwd "${cwd}"\n`
  );
}

// --- retry / cancel / list -------------------------------------------------

function cmdRetry(flags) {
  const cwd = resolveCwd(flags);
  const featureId = requireFlag(flags, "feature-id");
  const orderId = requireFlag(flags, "order");
  const clarification = requireFlag(flags, "prompt");

  const queue = readQueue(cwd, featureId);
  const order = findOrder(queue, orderId);
  if (order.status !== "failed") {
    fail(`Work order "${orderId}" is "${order.status}", not "failed". Only failed orders can be retried.`);
  }

  order.prompt = `${order.prompt}\n\n---\nPrevious attempt failed. Additional guidance:\n${clarification}`;
  order.status = "pending";
  order.pid = null;
  order.exitCode = null;

  writeQueue(cwd, featureId, queue);
  process.stdout.write(`Requeued "${orderId}" for retry. Call dispatch to run it.\n`);
}

function cmdRollover(flags) {
  const cwd = resolveCwd(flags);
  const featureId = requireFlag(flags, "feature-id");
  const queue = readQueue(cwd, featureId);

  if (queue.orders.some((o) => o.status === "running" && !o.freshThread)) {
    fail("A main-thread order is still running. Wait for it to finish before rolling over.");
  }

  const previousThreadId = queue.threadId;
  queue.threadId = null;
  queue.cumulativeInputTokens = 0;
  writeQueue(cwd, featureId, queue);
  process.stdout.write(
    `Rolled over. Next main-thread order will start a fresh Codex thread (previous: ${previousThreadId ?? "none"}). ` +
      "Make sure the next order's prompt restates any carryover context Codex needs to remember.\n"
  );
}

function cmdCancel(flags) {
  const cwd = resolveCwd(flags);
  const featureId = requireFlag(flags, "feature-id");
  const orderId = requireFlag(flags, "order");

  const queue = readQueue(cwd, featureId);
  const order = findOrder(queue, orderId);
  if (order.status !== "running") {
    fail(`Work order "${orderId}" is not running.`);
  }

  if (order.interactive) {
    // Killing the tmux session ends the codex process running inside it.
    // Any in-flight watch-interactive for this order will notice the
    // session is gone (see waitForTaskComplete's liveness check) and back
    // off instead of overwriting what we're about to write here.
    if (order.tmuxSession) {
      killTmuxSession(order.tmuxSession);
    }
  } else if (order.pid) {
    try {
      process.kill(-order.pid, "SIGTERM");
    } catch {
      try {
        process.kill(order.pid, "SIGTERM");
      } catch {
        // process already gone
      }
    }
  }
  order.status = "failed";
  order.summary = "Cancelled by user.";
  order.completedAt = new Date().toISOString();
  writeQueue(cwd, featureId, queue);
  process.stdout.write(`Cancelled "${orderId}".\n`);
}

// Sends codex's own in-TUI "/compact" command into a still-running
// interactive order's session. Unlike `rollover` (which abandons the
// thread entirely and needs a hand-written handoff note for the next
// order), this compacts the existing thread's history in place — same
// session id, same continuity, just a smaller footprint. Only meaningful
// for interactive orders: `codex exec` has no TUI to send a slash command
// into, so batch/exec threads still only have `rollover` as a lever.
function cmdCompact(flags) {
  const cwd = resolveCwd(flags);
  const featureId = requireFlag(flags, "feature-id");
  const orderId = requireFlag(flags, "order");

  const queue = readQueue(cwd, featureId);
  const order = findOrder(queue, orderId);
  if (!order.interactive) {
    fail(`Work order "${orderId}" is not interactive — there's no session to send /compact into. Use rollover instead.`);
  }
  // A completed order whose session is still alive is exactly when you'd
  // compact — between orders, before the next one resumes the thread.
  if (!order.tmuxSession || !tmuxSessionAlive(order.tmuxSession)) {
    fail(`Work order "${orderId}" has no live session to compact.`);
  }

  const result = sendSlashCommand(order.tmuxSession, "/compact");
  if (!result.accepted) {
    fail(
      `Codex rejected /compact for "${orderId}": ${result.reason} ` +
        "It's mid-turn right now — wait until it's idle (e.g. after a watch-interactive notification) and try again."
    );
  }
  process.stdout.write(
    `Sent /compact to "${orderId}"'s session (${order.tmuxSession}). ` +
      "This doesn't change the order's status — if it's running, wait for watch-interactive as usual.\n"
  );
}

function cmdList(flags) {
  const cwd = resolveCwd(flags);
  const features = listFeatures(cwd);
  if (features.length === 0) {
    process.stdout.write("No work-order features found in this repository.\n");
    return;
  }
  for (const featureId of features) {
    const queue = readQueue(cwd, featureId);
    const counts = queue.orders.reduce((acc, o) => {
      acc[o.status] = (acc[o.status] ?? 0) + 1;
      return acc;
    }, {});
    process.stdout.write(`${featureId} — ${queue.title} — ${JSON.stringify(counts)}\n`);
  }
}

// --- main -------------------------------------------------------------------

const { command, flags } = parseArgs(process.argv.slice(2));

const commands = {
  init: cmdInit,
  dispatch: cmdDispatch,
  "run-queue": cmdRunQueue,
  status: cmdStatus,
  report: cmdReport,
  retry: cmdRetry,
  rollover: cmdRollover,
  cancel: cmdCancel,
  list: cmdList,
  "watch-interactive": cmdWatchInteractive,
  "live-start": cmdLiveStart,
  "live-watch": cmdLiveWatch,
  "live-continue": cmdLiveContinue,
  compact: cmdCompact
};

const handler = commands[command];
if (!handler) {
  fail(`unknown command "${command}". Expected one of: ${Object.keys(commands).join(", ")}`);
} else {
  await handler(flags);
}
