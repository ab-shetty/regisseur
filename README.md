# codex-workorders

_Repo: [ab-shetty/regisseur](https://github.com/ab-shetty/regisseur) — the
plugin itself is named `codex-workorders` (that's the `/codex-workorders:*`
command prefix); the repo just has a different name._

A Claude Code plugin that turns Codex CLI into a background worker for
feature implementation. Claude decomposes a feature into a queue of
self-contained **work orders**, dispatches them to Codex one at a time
through a **continuing Codex thread**, and only ever pulls Codex's terse
completion summary back into its own context — never the full tool-call
transcript. Codex does the reading, editing, testing, and iterating; Claude
stays cheap to run and never sees the diffs.

This is a companion to (not a fork of) OpenAI's official [`codex`
plugin](https://github.com/openai/codex-plugin-cc). That plugin is a
single-shot "rescue" forwarder — one task in, one full result back. This
plugin is for driving a whole feature through several dependent Codex turns
without blowing up Claude's own context window.

## Why a continuing thread

Each work order after the first resumes the same Codex session
(`codex exec resume <thread-id>`) instead of starting fresh. Codex keeps
full memory of what it did in earlier orders — files touched, decisions
made — so later work-order prompts can be short ("now add X, building on
what you did") instead of Claude re-explaining prior state every time. This
mirrors how you'd actually pair with Codex manually across a feature.

The tradeoff: a single thread is serial, and its own context grows with
every turn. Work orders marked `parallel: true` always get their own fresh
thread instead (so independent orders can run concurrently), and
`workorders.mjs status` warns when the main thread's cumulative input
tokens cross a configurable threshold. What to do about the warning depends
on the order: for an **interactive** order, `compact` sends codex's own
in-TUI `/compact` into that live session — it summarizes the thread's
history in place under the same `session_id`, so continuity survives.
`codex exec` has no TUI to send that into, so a **batch** order's only
lever is `rollover` — abandon the thread and start a fresh one, which does
lose everything (the next order's prompt needs to restate any carryover
context by hand).

## Interactive mode: watch or steer Codex live

Not every step should run unattended. Mark a work order `interactive: true`
and `dispatch` opens a real interactive `codex` session in a detached tmux
window instead of a background `codex exec` — you get an attach command to
watch or type into it live, exactly like running Codex by hand.

The part that makes this more than "just use tmux yourself": Claude doesn't
poll or wait for you to say you're done. Every Codex session writes a live
transcript to `~/.codex/sessions/**/rollout-*.jsonl`, including a
`task_complete` event the instant a turn finishes and Codex goes idle at its
prompt. `watch-interactive` tails that file and blocks until it sees that
event, and Claude runs it with `run_in_background: true` — so the harness
notifies Claude automatically the moment Codex stops working, with its own
final message as the summary. No screen-scraping, no fixed poll interval,
and you don't need to be at your machine for Claude to notice Codex
finished.

For a quick one-off outside the whole queue/`init` ceremony, there's also
`/codex-workorders:live "<task>"`, backed by `live-start`/`live-watch` —
same mechanism, no feature or dependency tracking.

To keep building on the same live conversation ("now also add X") instead
of starting a new, unrelated session, use `live-continue` rather than
calling `live-start` again. It types the new prompt straight into the
existing tmux window (or, if that window got closed, reopens one resuming
the same underlying thread) and submits it — same session, same memory of
everything Codex already did.

Going idle isn't automatically success, either — Codex can end a turn
because it's stuck on an approval gate or has a question just as easily as
because it finished. So the idle watchers don't just trust "it stopped
talking": they fire one more structured-status turn on the same session
(same `--output-schema` trick as batch orders) before deciding
`completed` vs `failed`.

## Cancelling a work order

`cancel --feature-id <id> --cwd <repo> --order <id>` works for both batch
and interactive orders — it kills the underlying Codex process (or the tmux
session, for interactive orders) and marks the order `failed` immediately.
You can ask Claude to cancel a running order in chat at any time; it doesn't
need to wait for the current turn to finish first. A `watch-interactive`
already blocked on that order notices the session ended (see "session-death
detection" below) and backs off instead of clobbering the cancellation.
Standalone `/codex-workorders:live` sessions aren't tracked in a queue, so
just `tmux kill-session -t <session-name>` directly — `live-watch` handles
that the same way.

## Approval mode: sandbox restrictions and confirmation prompts

By default, sessions run under codex's normal `workspace-write` sandbox and
its own approval behavior, which can include an automatic risk-review step
showing up in the transcript (`Automatic approval review approved...`).
`init` (batch, queue-wide) and `live-start` (standalone) both accept:

- `--sandbox <read-only|workspace-write|danger-full-access>`
- `--approval <untrusted|on-request|never>` — codex's real approval-policy
  values (only meaningful for interactive sessions; `codex exec` has no
  approval prompts to configure, since there's no one to ask)
- `--yolo` — shorthand for codex's own
  `--dangerously-bypass-approvals-and-sandbox`: skips the sandbox and every
  confirmation prompt entirely. This is a real bypass, not just a quieter
  approval policy — use it when you trust the workspace (e.g. an already-
  sandboxed VM) and want zero friction.

These are set once per feature/session and hold for the whole thread: a
resumed turn can still be switched *to* `--yolo` (codex allows that
override even on resume), but the milder `--sandbox`/`--approval` choices
only take effect on that thread's first, fresh turn — there's no way to
change sandbox policy on an already-running thread short of `rollover`ing
to a new one.

To set a standing default instead of passing a flag every time, set
`CODEX_WORKORDERS_YOLO=1` or `CODEX_WORKORDERS_APPROVAL=<mode>` in the
environment — every `init`/`live-start` picks it up automatically, and an
explicit flag still overrides it.

You shouldn't need to set that yourself, though: the first time in a
session Claude is about to actually start a Codex session and neither this
nor your request has settled it, `SKILL.md` has Claude ask once (approval
mode, and interactive-vs-batch as the default for unspecified orders) via
`AskUserQuestion`, then `export` both answers so it's not asked again for
the rest of that session. That's deliberately *not* a `SessionStart`
hook — a hook fires on every session whether or not Codex gets used, and
can't ask an interactive question itself; asking only when it's actually
relevant, from inside the skill, is the point.

## Requirements

- Codex CLI installed and authenticated (`codex --version`, `codex login`).
- tmux (for interactive/live sessions — `codex exec` orders don't need it).
- Node.js (the CLI wrapper is dependency-free, plain `.mjs`).
- A git or non-git project directory to work in.

## Install

```
/plugin marketplace add ab-shetty/regisseur
/plugin install codex-workorders@codex-workorders
```

(Or, for local development, `/plugin marketplace add /path/to/this/checkout`
instead of the GitHub source.)

## Usage

```
/codex-workorders:build "Add a dark mode toggle to settings, persisted to localStorage, with a system-preference default"
/codex-workorders:status
/codex-workorders:status <feature-id>
/codex-workorders:resume <feature-id>
/codex-workorders:report <feature-id>
/codex-workorders:live "quick one-off task, watched live"
```

`/codex-workorders:build` runs the whole thing end to end: decomposes the
feature, dispatches the queue, retries or escalates failures, and reports
back — all without you needing to babysit it.

## How it works

- `scripts/workorders.mjs` is the CLI: `init`, `dispatch`, `run-queue`,
  `status`, `report`, `retry`, `rollover`, `compact`, `cancel`, `list`,
  `watch-interactive`, `live-start`, `live-watch`, `live-continue`.
- State lives in `.codex-workorders/<feature-id>/queue.json` plus a
  `logs/` directory (gitignored by default — the queue.json spec is worth
  keeping, the raw Codex transcripts aren't).
- `dispatch` does one finalize-and-start pass: it finalizes any orders whose
  Codex process has exited (reading its exit code and last-message file),
  then starts the next ready order(s) — one sequential order on the shared
  main thread, plus up to `maxConcurrency` parallel orders each on their own
  thread. `run-queue` calls that in a loop internally and only returns once
  something needs attention (an interactive order started, an order failed,
  or the queue is fully drained) — Claude runs it with
  `run_in_background: true` so driving a whole batch queue doesn't block the
  conversation, the same way `watch-interactive` already worked for
  interactive orders.
- Completion detection for batch orders doesn't poll process liveness —
  each background Codex run is wrapped so it writes its exit code to a
  sentinel file on exit. That's what `dispatch`/`status` check, so it also
  survives a Claude Code session restarting mid-run. Interactive orders use
  a different, session-native signal — see "Interactive mode" above.
- The `skills/orchestrator/SKILL.md` skill is the actual brain: it tells
  Claude how to size and write work orders, run the queue in the
  background, handle failures, and handle cancellation — and, critically,
  never to read the raw log files.

## Work order schema (the `--orders-file` passed to `init`)

```json
[
  {
    "id": "01-theme-context",
    "title": "Add a ThemeContext with light/dark/system modes",
    "prompt": "Self-contained instructions for Codex...",
    "dependsOn": [],
    "parallel": false
  }
]
```

- `dependsOn`: ids that must reach `completed` before this order is dispatched.
- `parallel`: forces its own fresh thread and allows concurrent execution;
  omit for anything that benefits from the shared thread's memory of prior orders.
- `interactive`: runs this order as a watchable/steerable tmux session
  instead of an unattended background run. See "Interactive mode" above.

## Notes from building this

- Codex's interactive TUI has its own `/compact` slash command
  ("summarize conversation to prevent hitting the context limit") that
  isn't listed in `codex --help` anywhere — it's only discoverable by
  typing `/` inside a running session. It compacts in place under the same
  `session_id` (confirmed by checking the rollout file: a `compacted` event
  appears with `replacement_history`, no new `session_meta`), which is why
  `compact`/`live-continue --prompt "/compact"` are meaningfully better
  than `rollover` for interactive orders — `rollover` abandons the thread
  entirely, `/compact` keeps it going. There's no non-interactive
  equivalent for `codex exec`, since exec mode has no TUI to send a slash
  command into.
- Codex's TUI silently rejects `/compact` while a task is running
  ("disabled while a task is in progress") instead of queuing or erroring
  loudly — `send-keys` can't tell accepted from rejected on its own, so
  `compact`/`live-continue` diff the pane before and after sending and
  report failure if a *new* rejection line shows up. Checking the pane
  naively after sending isn't enough: an earlier rejection's banner can
  still be sitting on screen unscrolled, and a later, actually-successful
  attempt gets misattributed to that stale message — caught this by sending
  `/compact` twice in a row and watching the second, genuinely-accepted
  attempt get reported as rejected. Also: a rejected slash command isn't
  necessarily discarded by the composer, so `sendPromptToSession` now
  clears the input line (`C-u`) before typing anything, to avoid leftover
  text from a previous rejected attempt concatenating with the next one.
- `codex exec` can exit `0` even when it failed to make the requested
  change (e.g. its own sandbox rejects a write, or it hits a wall it can't
  resolve) — exit code is not a reliable success signal on its own. This
  plugin passes `--output-schema schemas/work-order-result.schema.json` so
  Codex must report a structured `{"status":"completed"|"blocked","summary":...}`
  as its final message; `status` (not exit code) is what
  `dispatch`/`status` actually use to decide an order succeeded.
- If you're running inside a nested sandbox/container (e.g. Claude Code
  itself running sandboxed), Codex's own `workspace-write` sandbox can fail
  with something like `bwrap: loopback: Failed RTM_NEWADDR: Operation not
  permitted` — a bubblewrap network-namespace restriction, not a bug in this
  plugin. It'll show up as a `blocked` work order with that error in the
  summary. Workarounds: run outside the nested sandbox, pass a less
  restrictive `--sandbox` at `init` time if you trust the workspace, or use
  `--yolo`, which skips the bwrap sandbox helper entirely and routes around
  the issue.
- Session-death detection: an interactive session can end without a
  `task_complete` event — cancelled, `/quit`/Ctrl+D, or a crash all skip it.
  Without a separate check, `watch-interactive`/`live-watch` would hang
  forever waiting for an event that will never come. They also check tmux
  session liveness on every poll and treat "session gone, no task_complete
  seen" as a `failed` outcome instead of hanging.
- The `session_meta` line in a Codex rollout file embeds the full system
  prompt and routinely runs past 16KB — reading a fixed-size prefix to find
  it (the obvious first attempt) silently fails past that size. The rollout
  reader grows its read until it has a full line instead of assuming a
  fixed buffer covers it.
- The cwd+recency rollout discovery only works for a brand-new session — a
  *resumed* session (or, for `live-continue`, one that's just still open)
  keeps appending to its original file, whose `session_meta.timestamp` is
  from its very first launch. Anything continuing an existing session needs
  to look its rollout file up by the already-known thread id, not guess by
  recency; this bit both queue-based resume and `live-continue` before both
  were fixed to pass the known id through.
- `tmux send-keys -l "<text>"` immediately followed by `tmux send-keys Enter`
  races Codex's TUI: it buffers a burst of literal input like a paste, and
  an Enter that arrives before it's done processing gets absorbed into the
  paste instead of submitting — the text shows up in the input box but
  nothing happens until you press Enter yourself. `live-continue` inserts a
  short (0.4s) pause between the two sends to give the TUI time to finish
  processing before Enter arrives.

## Known v1 limitations

- Thread rollover is manual (`rollover` subcommand) — not triggered automatically.
- No cross-feature concurrency limits — `maxConcurrency` is per feature.
- Retry rewrites the same order's prompt with an appended clarification; it
  doesn't support forking a new plan mid-retry.
- Sandbox mode is fixed per feature at `init` time (default
  `workspace-write`); a resumed thread always inherits the sandbox its first
  turn started with, since `codex exec resume` doesn't accept `--sandbox`.
