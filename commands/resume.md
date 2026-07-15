---
description: Continue running an existing work-order queue after an interruption or a fixed failure
argument-hint: "<feature-id>"
allowed-tools: Bash, Skill
---

Use the `orchestrator` skill's dispatch loop (step 3 onward) to continue
feature `$ARGUMENTS` in the current repository. Do not re-decompose or
re-`init` the feature — it already exists.

First check its current state:

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/workorders.mjs" status --feature-id "$ARGUMENTS"`

- If any orders are `failed`, follow the skill's failure-handling step
  (retry with a clarified prompt, or ask the user) before resuming the loop.
- Otherwise resume calling `dispatch` until the queue drains, then run
  `report` and present it.

If `$ARGUMENTS` is empty, ask the user which feature to resume — list options
with `node "${CLAUDE_PLUGIN_ROOT}/scripts/workorders.mjs" list` first.
