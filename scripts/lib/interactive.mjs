import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

import { RESULT_SCHEMA, readResult } from "./codex.mjs";

const CODEX_HOME = process.env.CODEX_HOME ?? path.join(process.env.HOME ?? "/root", ".codex");
const SESSIONS_ROOT = path.join(CODEX_HOME, "sessions");
const IDLE_POLL_MS = 2000;
const ROLLOUT_DISCOVERY_RETRY_MS = 1500;
const ROLLOUT_DISCOVERY_TIMEOUT_MS = 30000;

export function tmuxSessionName(featureId, orderId) {
  return `wo-${featureId}-${orderId}`.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 60);
}

// Launches the real interactive `codex` TUI (not `codex exec`) inside a
// detached tmux session so a human can `tmux attach` and watch or steer it
// live. Uses an argv array, not a shell string, so the prompt is passed to
// codex literally with no quoting/injection concerns.
//
// `-s/--sandbox` and `-a/--ask-for-approval` only apply on a fresh launch —
// `codex resume` doesn't accept either (a resumed session keeps whatever
// its first turn set). `--dangerously-bypass-approvals-and-sandbox`
// ("yolo") is the one override available on both fresh and resumed
// launches, since it's not a sandbox-policy choice, it's a full bypass.
export function startInteractiveSession({ sessionName, cwd, prompt, threadId, sandbox, approval }) {
  const yolo = approval === "yolo";
  const args = ["new-session", "-d", "-s", sessionName, "-c", cwd, "codex"];

  if (threadId) {
    args.push("resume");
    if (yolo) args.push("--dangerously-bypass-approvals-and-sandbox");
    args.push(threadId);
  } else if (yolo) {
    args.push("--dangerously-bypass-approvals-and-sandbox");
  } else {
    if (sandbox) args.push("--sandbox", sandbox);
    if (approval) args.push("--ask-for-approval", approval);
  }

  args.push(prompt);

  const child = spawn("tmux", args, { stdio: "ignore" });
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("spawn", () => resolve({ sessionName }));
  });
}

const SEND_KEYS_SUBMIT_DELAY_SECONDS = "0.4";

// Types a follow-up prompt into an already-running interactive session and
// submits it — for continuing the same live conversation instead of
// spawning a new tmux window pointed at the same thread. `-l` sends the
// text literally (not interpreted as tmux key names); Enter is sent as a
// separate event so the text itself can contain anything, including
// something that happens to look like a key name.
//
// The two send-keys calls need a real pause between them: Codex's TUI (like
// most ratatui-style apps) buffers a burst of literal input as a paste and
// needs a moment to process it before a following Enter registers as
// "submit" rather than getting absorbed into the paste itself. Without the
// delay, the text appears in the input box but Enter does nothing — it has
// to be pressed manually.
export function sendPromptToSession(sessionName, prompt) {
  if (!tmuxSessionAlive(sessionName)) {
    throw new Error(`tmux session "${sessionName}" is not running — nothing to send the prompt to.`);
  }
  // If an attached human is scrolled back, the pane is in copy-mode and
  // literal keys get swallowed by the mode instead of reaching the
  // composer. -X cancel exits copy-mode; it fails harmlessly ("not in a
  // mode") when the pane is already normal.
  spawnSync("tmux", ["send-keys", "-t", sessionName, "-X", "cancel"]);
  // Clear the composer first (Ctrl+U): a rejected slash command from an
  // earlier send can be left sitting in the input line instead of being
  // discarded, and would otherwise get concatenated with whatever's typed
  // next.
  spawnSync("tmux", ["send-keys", "-t", sessionName, "C-u"]);
  spawnSync("tmux", ["send-keys", "-t", sessionName, "-l", "--", prompt]);
  // The paste-processing time grows with prompt size — a fixed delay drops
  // the Enter on long prompts, leaving the text sitting in the composer.
  const delaySeconds = Math.min(8, Number(SEND_KEYS_SUBMIT_DELAY_SECONDS) + Math.ceil(prompt.length / 1024));
  spawnSync("sleep", [String(delaySeconds)]);
  spawnSync("tmux", ["send-keys", "-t", sessionName, "Enter"]);
  // Verify the submit registered: a running turn shows codex's busy
  // indicator. If it hasn't appeared, the Enter was absorbed into the
  // paste — press it again (harmless no-op on an empty composer, since a
  // fast turn may already have finished).
  for (let attempt = 0; attempt < 3; attempt++) {
    spawnSync("sleep", ["2"]);
    if (/esc to interrupt/.test(capturePane(sessionName))) {
      return;
    }
    spawnSync("tmux", ["send-keys", "-t", sessionName, "Enter"]);
  }
}

function capturePane(sessionName) {
  return spawnSync("tmux", ["capture-pane", "-t", sessionName, "-p"], { encoding: "utf8" }).stdout ?? "";
}

// Slash commands like /compact can be silently rejected by codex's TUI
// (e.g. "'/compact' is disabled while a task is in progress") instead of
// queuing or erroring loudly — send-keys itself can't tell the difference
// between "accepted" and "rejected", so this checks the pane immediately
// after sending. This is a narrow, code-level exception to "don't
// capture-pane" — it's verifying our own command was accepted, not reading
// Codex's actual output/summary.
//
// Diffs against a snapshot taken *before* sending rather than just scanning
// the pane afterward: an earlier rejection's banner can still be visible on
// screen (nothing since has redrawn over it), and a naive post-send scan
// would misattribute that stale message to this attempt.
export function sendSlashCommand(sessionName, command) {
  const before = new Set(capturePane(sessionName).split("\n"));
  sendPromptToSession(sessionName, command);
  spawnSync("sleep", ["1"]);
  const after = capturePane(sessionName).split("\n");

  const newRejection = after.find((line) => !before.has(line) && /disabled while a task is in progress/i.test(line));
  if (newRejection) {
    return { accepted: false, reason: newRejection.trim() };
  }
  return { accepted: true };
}

export function tmuxSessionAlive(sessionName) {
  const result = spawnSync("tmux", ["has-session", "-t", sessionName]);
  return result.status === 0;
}

export function killTmuxSession(sessionName) {
  if (!tmuxSessionAlive(sessionName)) {
    return false;
  }
  spawnSync("tmux", ["kill-session", "-t", sessionName]);
  return true;
}

export function attachCommand(sessionName) {
  return `tmux attach -t ${sessionName}`;
}

function walkRolloutFiles() {
  const files = [];
  if (!fs.existsSync(SESSIONS_ROOT)) {
    return files;
  }
  for (const year of fs.readdirSync(SESSIONS_ROOT)) {
    const yearDir = path.join(SESSIONS_ROOT, year);
    if (!fs.statSync(yearDir).isDirectory()) continue;
    for (const month of fs.readdirSync(yearDir)) {
      const monthDir = path.join(yearDir, month);
      if (!fs.statSync(monthDir).isDirectory()) continue;
      for (const day of fs.readdirSync(monthDir)) {
        const dayDir = path.join(monthDir, day);
        if (!fs.statSync(dayDir).isDirectory()) continue;
        for (const file of fs.readdirSync(dayDir)) {
          if (file.endsWith(".jsonl")) {
            files.push(path.join(dayDir, file));
          }
        }
      }
    }
  }
  return files;
}

const SESSION_META_MAX_BYTES = 8 * 1024 * 1024;

// The session_meta line embeds codex's full system prompt (base_instructions)
// and routinely runs well past a few KB, so we grow the read until we've
// captured a full first line instead of assuming a fixed buffer covers it.
function readSessionMeta(file) {
  const fd = fs.openSync(file, "r");
  try {
    let chunkSize = 64 * 1024;
    while (chunkSize <= SESSION_META_MAX_BYTES) {
      const buf = Buffer.alloc(chunkSize);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      const text = buf.slice(0, bytesRead).toString("utf8");
      const newlineIndex = text.indexOf("\n");
      if (newlineIndex !== -1 || bytesRead < chunkSize) {
        const firstLine = newlineIndex !== -1 ? text.slice(0, newlineIndex) : text;
        const event = JSON.parse(firstLine);
        if (event.type !== "session_meta") return null;
        return event.payload;
      }
      chunkSize *= 4;
    }
    return null;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

// A resumed session (`codex resume <threadId>`) keeps appending to its
// original rollout file, whose session_meta.timestamp is from the session's
// very first launch — not "now". So resumed sessions are found by the
// thread id we already know, never by recency; only a brand-new session
// needs the cwd+timestamp guess below, since we don't have its id yet.
function resolveRolloutFileById(sessionId) {
  const match = walkRolloutFiles().find((file) => file.endsWith(`${sessionId}.jsonl`));
  if (!match) {
    throw new Error(`No rollout file found for known session id "${sessionId}"`);
  }
  return match;
}

// Interactive sessions (and their internal subagents, e.g. the "guardian"
// reviewer) all write their own rollout file. We only want the top-level
// user-driven session for the tmux window we just launched: match on cwd and
// launch time, and reject anything with a `source.subagent` (those are
// Codex's own internal helper threads, not the session we started).
async function discoverRolloutFile({ cwd, sinceMs }) {
  const deadline = Date.now() + ROLLOUT_DISCOVERY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const candidates = walkRolloutFiles()
      .map((file) => ({ file, meta: readSessionMeta(file) }))
      .filter(({ meta }) => meta && meta.cwd === cwd && !meta.source?.subagent)
      .filter(({ meta }) => new Date(meta.timestamp).getTime() >= sinceMs - 5000)
      .sort((a, b) => new Date(b.meta.timestamp).getTime() - new Date(a.meta.timestamp).getTime());

    if (candidates.length > 0) {
      return { file: candidates[0].file, sessionId: candidates[0].meta.session_id };
    }
    await sleep(ROLLOUT_DISCOVERY_RETRY_MS);
  }
  throw new Error(`No Codex session found for cwd "${cwd}" started after ${new Date(sinceMs).toISOString()}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Blocks (by polling) until either the rollout file records a task_complete
// event timestamped after `sinceMs` (codex finished a turn and is idle,
// waiting at its prompt) or the tmux session ends without one — e.g. the
// user cancelled it, quit normally (/quit, Ctrl+D) without finishing a turn,
// or the process crashed. Without this check the watcher would otherwise
// hang forever, since none of those ways of ending a session produce a
// task_complete event. Returns the task_complete payload, or null if the
// session ended without one.
async function waitForTaskComplete(rolloutFile, sinceMs, sessionName) {
  let offset = 0;
  for (;;) {
    const stat = fs.statSync(rolloutFile);
    if (stat.size > offset) {
      const fd = fs.openSync(rolloutFile, "r");
      const buf = Buffer.alloc(stat.size - offset);
      fs.readSync(fd, buf, 0, buf.length, offset);
      fs.closeSync(fd);
      offset = stat.size;

      for (const line of buf.toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (
          event.type === "event_msg" &&
          event.payload?.type === "task_complete" &&
          new Date(event.timestamp).getTime() >= sinceMs
        ) {
          return event.payload;
        }
      }
    }
    if (sessionName && !tmuxSessionAlive(sessionName)) {
      return null;
    }
    await sleep(IDLE_POLL_MS);
  }
}

function lastTurnInputTokens(rolloutFile) {
  const lines = fs.readFileSync(rolloutFile, "utf8").split("\n").filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const event = JSON.parse(lines[i]);
      if (event.type === "event_msg" && event.payload?.type === "token_count") {
        return event.payload.info?.last_token_usage?.input_tokens ?? 0;
      }
    } catch {
      continue;
    }
  }
  return 0;
}

// Going idle is not the same as succeeding — codex can end a turn because it
// hit an approval gate, an error, or an open question just as easily as
// because it actually finished (same lesson as exit-code-vs-status for
// batch orders; see readResult in codex.mjs). So instead of trusting
// task_complete alone, fire one more non-interactive turn on the same
// session asking codex to self-report a structured status, the same schema
// batch orders already use.
function classifyOutcome({ sessionId, cwd }) {
  const tmpSummary = path.join(os.tmpdir(), `wo-live-classify-${randomUUID()}.json`);
  const prompt =
    'Report the outcome of the interactive session that just ended: status "completed" if you fully finished what was asked, or "blocked" if you did not (e.g. still waiting on approval, hit an error, or have an open question) — plus a one-paragraph summary of what happened.';

  const result = spawnSync(
    "codex",
    ["exec", "resume", sessionId, "--skip-git-repo-check", "--output-schema", RESULT_SCHEMA, "-o", tmpSummary, prompt],
    { cwd, encoding: "utf8" }
  );

  const hadSummary = fs.existsSync(tmpSummary);
  const parsed = readResult(tmpSummary);
  fs.rmSync(tmpSummary, { force: true });

  if (result.status !== 0 && !hadSummary) {
    return { status: "blocked", summary: `(status classification call failed: ${result.stderr || "unknown error"})` };
  }
  return parsed;
}

// The full flow for one interactive turn: find the session's rollout file,
// block until it goes idle, then classify what actually happened. Meant to
// be run as its own CLI subcommand invocation via Bash with
// run_in_background: true, so the harness notifies Claude the moment this
// resolves instead of Claude having to poll or the user having to notice
// and report back manually.
export async function waitForInteractiveIdle({ cwd, sinceMs, knownSessionId, sessionName }) {
  let file, sessionId;
  if (knownSessionId) {
    file = resolveRolloutFileById(knownSessionId);
    sessionId = knownSessionId;
  } else {
    ({ file, sessionId } = await discoverRolloutFile({ cwd, sinceMs }));
  }

  const taskComplete = await waitForTaskComplete(file, sinceMs, sessionName);
  const turnTokens = lastTurnInputTokens(file);

  if (taskComplete === null) {
    // Session ended (cancelled, /quit, crash) without finishing a turn —
    // don't spend another turn classifying a session that's already gone.
    return {
      sessionId,
      rolloutFile: file,
      status: "failed",
      lastAgentMessage: "The Codex session ended (cancelled or exited) before finishing this turn.",
      inputTokens: turnTokens
    };
  }

  const { status, summary } = classifyOutcome({ sessionId, cwd });
  return {
    sessionId,
    rolloutFile: file,
    status,
    lastAgentMessage: summary,
    inputTokens: turnTokens
  };
}
