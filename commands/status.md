---
description: Show work-order queue status for this repository
argument-hint: "[feature-id]"
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/workorders.mjs" status --feature-id "$ARGUMENTS"`

If no feature id was given, the command above lists every feature queue in
this repository instead of one feature's detail. Present the output
verbatim. Do not read any files under `.codex-workorders/**/logs/` yourself.
