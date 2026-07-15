import fs from "node:fs";
import { spawn } from "node:child_process";

// codex exec resume does not accept --sandbox or --cd; a resumed session
// keeps the working root and sandbox policy of the thread it started with.
// codex exec (fresh) needs both set explicitly since there is no prior turn to inherit from.

function spawnBackground(scriptBody, positionalArgs, { cwd }) {
  const child = spawn("sh", ["-c", scriptBody, "workorders", ...positionalArgs], {
    cwd,
    detached: true,
    stdio: "ignore"
  });
  child.unref();
  return child.pid;
}

export const RESULT_SCHEMA = new URL("../../schemas/work-order-result.schema.json", import.meta.url).pathname;

// "yolo" is our own shorthand, not a real codex flag — it maps to
// --dangerously-bypass-approvals-and-sandbox, which skips both the sandbox
// and all confirmation prompts. `codex exec` has no -a/--ask-for-approval
// at all (it can't interactively ask anyone), so for batch orders the only
// thing "approval" affects is whether that bypass flag is set.
export const VALID_APPROVAL_MODES = new Set(["untrusted", "on-request", "never", "yolo"]);

// Resolution order: explicit value (a CLI flag) > CODEX_WORKORDERS_APPROVAL
// env var > CODEX_WORKORDERS_YOLO=1 shorthand > null (codex's own default,
// current behavior, unchanged for anyone who hasn't opted in).
export function resolveApproval(explicit) {
  if (explicit) {
    if (!VALID_APPROVAL_MODES.has(explicit)) {
      throw new Error(`approval must be one of ${[...VALID_APPROVAL_MODES].join(", ")}, got "${explicit}"`);
    }
    return explicit;
  }
  const fromEnv = process.env.CODEX_WORKORDERS_APPROVAL;
  if (fromEnv) {
    if (!VALID_APPROVAL_MODES.has(fromEnv)) {
      throw new Error(
        `CODEX_WORKORDERS_APPROVAL must be one of ${[...VALID_APPROVAL_MODES].join(", ")}, got "${fromEnv}"`
      );
    }
    return fromEnv;
  }
  if (process.env.CODEX_WORKORDERS_YOLO === "1" || process.env.CODEX_WORKORDERS_YOLO === "true") {
    return "yolo";
  }
  return null;
}

export function startFreshOrder({ prompt, cwd, sandbox, approval, logFile, summaryFile, exitFile }) {
  const yolo = approval === "yolo";
  const scriptBody = yolo
    ? 'codex exec --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox --cd "$1" --output-schema "$2" -o "$3" "$4" > "$5" 2>&1; echo $? > "$6"'
    : 'codex exec --json --skip-git-repo-check --sandbox "$1" --cd "$2" --output-schema "$3" -o "$4" "$5" > "$6" 2>&1; echo $? > "$7"';
  const positionalArgs = yolo
    ? [cwd, RESULT_SCHEMA, summaryFile, prompt, logFile, exitFile]
    : [sandbox, cwd, RESULT_SCHEMA, summaryFile, prompt, logFile, exitFile];
  const pid = spawnBackground(scriptBody, positionalArgs, { cwd });
  return { pid };
}

export function resumeOrder({ threadId, prompt, cwd, approval, logFile, summaryFile, exitFile }) {
  const yolo = approval === "yolo";
  const scriptBody = yolo
    ? 'codex exec resume "$1" --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox --output-schema "$2" -o "$3" "$4" > "$5" 2>&1; echo $? > "$6"'
    : 'codex exec resume "$1" --json --skip-git-repo-check --output-schema "$2" -o "$3" "$4" > "$5" 2>&1; echo $? > "$6"';
  const pid = spawnBackground(
    scriptBody,
    [threadId, RESULT_SCHEMA, summaryFile, prompt, logFile, exitFile],
    { cwd }
  );
  return { pid };
}

export function isOrderFinished(exitFile) {
  return fs.existsSync(exitFile);
}

export function readExitCode(exitFile) {
  const raw = fs.readFileSync(exitFile, "utf8").trim();
  const code = Number.parseInt(raw, 10);
  return Number.isFinite(code) ? code : null;
}

// The final-message file is constrained by --output-schema to
// {"status":"completed"|"blocked","summary":"..."}. Exit code 0 only means
// the codex process itself didn't crash — it does NOT mean the work order
// succeeded (e.g. a sandbox write can fail while codex still exits cleanly
// after reporting the failure in its final message). status is the
// authoritative success signal; exit code is a secondary crash check.
export function readResult(summaryFile) {
  if (!fs.existsSync(summaryFile)) {
    return { status: "blocked", summary: "(codex produced no final message)" };
  }
  const raw = fs.readFileSync(summaryFile, "utf8").trim();
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.summary === "string" && (parsed.status === "completed" || parsed.status === "blocked")) {
      return { status: parsed.status, summary: parsed.summary };
    }
  } catch {
    // fall through
  }
  return { status: "blocked", summary: raw || "(codex produced no final message)" };
}

// Parses the JSONL event log for a single exec/resume call. Each call is one
// turn, but we scan defensively in case a future codex version emits more than one.
export function parseLog(logFile) {
  let threadId = null;
  let inputTokens = 0;
  let sawTurnCompleted = false;

  if (!fs.existsSync(logFile)) {
    return { threadId, inputTokens, sawTurnCompleted };
  }

  const lines = fs.readFileSync(logFile, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      continue;
    }
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (event.type === "thread.started" && event.thread_id) {
      threadId = event.thread_id;
    }
    if (event.type === "turn.completed") {
      sawTurnCompleted = true;
      const usage = event.usage ?? {};
      if (Number.isFinite(usage.input_tokens)) {
        inputTokens += usage.input_tokens;
      }
    }
  }

  return { threadId, inputTokens, sawTurnCompleted };
}

export function tailLines(file, maxLines = 20) {
  if (!fs.existsSync(file)) {
    return [];
  }
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
  return lines.slice(-maxLines);
}
