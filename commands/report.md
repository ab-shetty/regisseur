---
description: Show the consolidated completion summary for a work-order feature
argument-hint: "<feature-id>"
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/workorders.mjs" report --feature-id "$ARGUMENTS"`

Present the output verbatim as the feature's completion summary. Do not read
any files under `.codex-workorders/**/logs/` yourself — this report already
contains everything Codex reported back for each work order.
