---
description: Decompose a feature into work orders and run them through a continuing Codex thread
argument-hint: "<feature description>"
allowed-tools: Bash, Skill
---

Use the `orchestrator` skill to build the following feature by delegating
implementation work to Codex through `workorders.mjs`, following the skill's
steps in order: check Codex is ready, decompose into work orders, `init` the
queue, run the `dispatch` loop, handle any failures, then `report`.

Target repository: the current working directory, unless the request names
another path.

Feature request:
$ARGUMENTS

If no feature request was given, ask the user what to build before doing
anything else.
