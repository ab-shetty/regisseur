---
name: orchestrator
description: Decompose a feature into work orders and run them through workorders.mjs, keeping only terse summaries in Claude's own context
---

# Work Order Orchestrator

This skill drives `${CLAUDE_PLUGIN_ROOT}/scripts/workorders.mjs`, which delegates
implementation work to the Codex CLI running in the background. Codex does the
reading, editing, and testing. Claude's job is to plan the work orders, kick
off the queue, and relay terse results — not to inspect diffs or logs itself.

## Core rule: protect Claude's context

Never `cat`, `Read`, or `tail` a work order's `logFile` or the raw
`.codex-workorders/**/logs/*.log` files. Those hold full Codex tool-call
transcripts and can be huge — that defeats the entire point of this plugin.
The only things that should enter Claude's context are the stdout of
`workorders.mjs status` / `report` (which already extract just the terse
per-order summary) and, on failure, the last few lines the CLI itself
surfaces. If you need more detail than that to decide on a retry, that's a
sign the work order itself was underspecified — fix the prompt, don't go
spelunking in the log.

Same rule for interactive orders (step 3b): don't `tmux capture-pane` a
session to read its output yourself. `watch-interactive`/`live-watch`
already hand back Codex's own final message once it goes idle — that's the
summary. Only use `capture-pane` if the user explicitly asks you to peek at
what's currently on screen.

## Cancelling a running order (any time)

If the user asks to stop, kill, or cancel a work order at any point — while
`run-queue`/`watch-interactive` is running in the background, or mid-turn —
run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/workorders.mjs" cancel --feature-id "<slug>" --cwd "<repo>" --order "<id>"
```

This works the same way for batch and interactive orders — it kills the
underlying Codex process (or the tmux session, for interactive orders) and
marks the order `failed` immediately, without waiting for the current turn
to finish. Any `watch-interactive` already blocked on that order notices the
session ended and backs off instead of overwriting the cancellation, so it's
safe to cancel even while a watcher is in flight. If you don't know the
order id, run `status` first.

## Approval mode: sandbox restrictions and confirmation prompts

By default, orders run with codex's normal sandbox (`workspace-write`) and
its own approval behavior — which can include prompts or an automatic
low-risk-review step showing up in the session. If the user asks for less
friction — "no approval prompts", "just let it run", "yolo mode", "stop
asking me to approve things" — pass `--yolo` (or `--approval never` /
`--approval untrusted` / `--approval on-request` for something less than
full bypass) to whichever command starts the session:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/workorders.mjs" init ... --sandbox workspace-write --yolo
node "${CLAUDE_PLUGIN_ROOT}/scripts/workorders.mjs" live-start ... --yolo
```

`--yolo` maps to codex's own `--dangerously-bypass-approvals-and-sandbox` —
it removes the sandbox entirely, not just approval prompts, so only use it
when the user has actually asked for it, not by default. It's set once per
feature (at `init`) or per live session (at `live-start`) and applies to
every order/turn in that thread; a resumed turn can still be switched to
`--yolo` later (codex allows that override even on resume) but can't be
un-yolo'd or switched to a milder policy mid-thread — the milder policies
(`untrusted`/`on-request`/`never`, or a specific `--sandbox` mode) only take
effect on that thread's first, fresh turn.

If the user wants this as their standing default for the whole VM/session
rather than something to type every time, tell them about
`CODEX_WORKORDERS_YOLO=1` (or `CODEX_WORKORDERS_APPROVAL=<mode>`) as an
environment variable — every `init`/`live-start` picks it up automatically
without needing the flag, and an explicit flag still overrides it.

## 1. Check Codex is ready

```bash
codex --version
```

If this fails or auth looks broken (a run's summary mentions login/auth),
stop and tell the user to authenticate Codex, then retry.

## 2. Decompose the feature into work orders

Break the feature into a short ordered list of work orders. Each order must
be **self-contained** — Codex runs non-interactively via `codex exec` and
cannot ask clarifying questions mid-run. For each order write:

- `id`: short kebab-case slug, unique within the feature, ordered so reading
  the list top-to-bottom tells the implementation story (`01-...`, `02-...`).
- `title`: one line.
- `prompt`: everything Codex needs — the concrete change, the files/areas
  involved if known, acceptance criteria, and any constraints (e.g. "don't
  touch the public API", "add a test for this"). Since later orders resume
  the same Codex thread by default, you do not need to re-explain context
  Codex already has from an earlier order in this feature — only restate
  things that changed.
- `dependsOn`: array of order ids that must complete first. Omit or `[]` if
  none.
- `parallel`: `true` only if this order is genuinely independent of the
  others running at the same time (disjoint files/areas) and you want it to
  run concurrently. Leave `false`/omitted by default — most feature work
  benefits from Codex retaining context across orders, and that only happens
  on the shared main thread. `parallel: true` orders always get their own
  fresh Codex thread and cannot resume earlier context.
- `interactive`: `true` if the user should watch or steer this specific
  order live in a terminal, instead of it running unattended in the
  background. Use this when a step is ambiguous enough that mid-course
  correction is likely worth more than a tightly-specified prompt, or when
  the user asks to be hands-on for a step. Leave it `false`/omitted for
  everything else — most orders should run unattended. See step 3b.

Sizing: a work order should be one coherent, reviewable unit of work — not
"implement the whole feature" (too big to specify precisely, too big to
review as a summary) and not "add one import" (thread/turn overhead
dominates). When in doubt, err toward fewer, larger orders on the shared
thread rather than many tiny ones — sequential orders share the thread's
growing token cost.

Write the orders array to a JSON file (e.g. in the scratchpad), then:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/workorders.mjs" init \
  --title "<feature title>" \
  --feature-id "<slug>" \
  --cwd "<absolute path to the target repo>" \
  --orders-file "<path to the orders JSON>"
```

## 3. Run the queue

Don't drive the queue with a blocking foreground loop — that ties up your
whole turn for as long as the queue takes to drain, and the user can't talk
to you in the meantime. Instead launch `run-queue` with
`run_in_background: true`:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/workorders.mjs" run-queue --feature-id "<slug>" --cwd "<repo>"
```

`run-queue` internally does the finalize-and-dispatch-and-sleep loop by
itself (no need to wrap it in your own loop or add a `sleep`) and returns —
triggering a harness notification — the moment there's something for you to
actually do:

- **An interactive order started** — it prints the same attach/`watch-interactive`
  hints `dispatch` would. Follow step 3b for that order, and separately
  re-launch `run-queue` in the background too if there's other batch work
  the queue can still make progress on concurrently — `run-queue` only
  blocks on the interactive order once every other order it could dispatch
  is either running or genuinely depends on it.
- **An order failed** — go to step 4. After you resolve it (retry or the
  user weighs in), re-launch `run-queue` to keep going.
- **The queue is fully drained** — go to step 5.

Tell the user you've started it and you'll get back to them — then actually
stop and wait for the notification rather than checking on it yourself.

Watch the status output for the rollover warning line. If it appears, wait
for the current main-thread order to finish, then run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/workorders.mjs" rollover --feature-id "<slug>" --cwd "<repo>"
```

before writing the next order's prompt — restate any carryover context that
order still needs, since the new thread starts with no memory of the old one.

## 3b. Interactive work orders

`dispatch` starts an `interactive: true` order differently: instead of a
backgrounded `codex exec`, it opens a real interactive `codex` session in a
detached tmux window and prints an attach command. Its output also prints a
`watch-interactive` command — run that immediately with
`run_in_background: true`. That call blocks (by watching the session's own
transcript for the moment it goes idle, i.e. Codex finished and is sitting
at its prompt) and the harness will notify you automatically when it
returns — you do not need to poll it, sleep, or wait for the user to say
they're done. This is the mechanical fix for the exact problem of "I had to
be at my PC to notice Codex finished."

Tell the user the attach command so they can watch or type into the session
whenever they want; don't wait for them before starting the watcher. When
you're notified that `watch-interactive` finished, it has already written
the order's outcome (`completed` or, if Codex didn't actually finish —
still waiting on approval, hit an error, asked a question — `failed`) and
its own final message into the queue. If it completed, re-launch `run-queue`
(step 3) to continue with the rest of the queue. If it came back `failed`,
treat it like any other failure (step 4) — the summary will say why. The
tmux session itself is left running (not killed) either way, so the user
can keep talking to it if they want; that follow-up conversation isn't
tracked by the queue.

## 4. Handle failures

When an order's status is `failed`, its terse summary (from `status` output)
is your only diagnostic signal — read that, don't go to the log. Decide:

- **Fixable with a clarified instruction** → 
  `node .../workorders.mjs retry --feature-id "<slug>" --cwd "<repo>" --order "<id>" --prompt "<what to do differently>"`,
  then resume the dispatch loop. Because retries resume the same thread by
  default, Codex already remembers what it tried — the retry prompt only
  needs to say what went wrong and what to change, not repeat the whole task.
- **The plan itself was wrong** (missing prerequisite order, wrong scope,
  ambiguous requirement) → stop the loop and ask the user. Do not silently
  reshape the queue.
- Never implement the fix yourself in Claude's own context as a workaround —
  that reintroduces the context cost this plugin exists to avoid. If Codex
  genuinely cannot do it, say so and ask the user how to proceed.

## 5. Report

Once the queue is fully `completed` (or you've stopped on an unresolvable
failure):

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/workorders.mjs" report --feature-id "<slug>" --cwd "<repo>"
```

Present that output to the user as the final summary, in your own words if
useful, but do not go back to the logs for more detail.

## Standalone live sessions (no queue)

For `/codex-workorders:live` or any one-off task that doesn't warrant the
full `init`/`dispatch` ceremony, skip the queue entirely:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/workorders.mjs" live-start --cwd "<repo>" --prompt "<task>"
```

This prints an attach command and a `live-watch` command — same pattern as
step 3b: run `live-watch` immediately with `run_in_background: true` so you
get notified the instant the session goes idle, rather than polling or
waiting on the user. When notified, relay Codex's final message to the user
as the result.

**Continuing the same live conversation.** If the user wants to keep
building on what Codex just did in that session ("now also add X", "next
let's do Y") rather than starting fresh, don't call `live-start` again —
that opens an unrelated new session with no memory of the first one. Use:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/workorders.mjs" live-continue --session-name "<session-name>" --cwd "<repo>" --prompt "<next thing to do>"
```

This types the new prompt straight into the same tmux window the user may
already be watching — same session, same thread, same memory of everything
Codex did before — and submits it, exactly as if they'd typed it themselves.
If that tmux window happens to be closed but the session is known, it
reopens a window resuming the same thread instead of losing continuity.
After calling it, run `live-watch` again (same `run_in_background: true`
pattern) to get notified when this next turn finishes. Do not use
`tmux send-keys` yourself for this — `live-continue` already handles the
timing quirk where a bare Enter right after typed text can get absorbed by
the TUI's paste handling instead of submitting.

To cancel a standalone live session, there's no queue entry to update, so
just kill the tmux session directly: `tmux kill-session -t "<session-name>"`.
`live-watch`, if one is running in the background for it, will notice and
report that it ended rather than hang.
