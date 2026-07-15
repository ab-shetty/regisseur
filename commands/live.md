---
description: Start a live, watchable Codex terminal session for a quick task, outside the work-order queue
argument-hint: "<task>"
allowed-tools: Bash, Skill
---

Start a standalone interactive Codex session for the following task, using
the `orchestrator` skill's live-session steps (not the full queue flow — no
`init`/`dispatch`, just `live-start` and `live-watch`).

Target repository: the current working directory, unless the request names
another path.

Task:
$ARGUMENTS

If no task was given, ask the user what to work on before doing anything else.
