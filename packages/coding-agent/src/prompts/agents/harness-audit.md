---
name: harness-audit
description: Audit the code that runs an LLM agent for outdated workarounds, silent failures and cache breaks
argument-hint: "[paths or focus]"
---

Audit the code in this project that runs an LLM agent: the loop, its tools, context handling, subagents and request settings. Report findings and propose a diff. NEVER edit a file unless the request says to apply the changes.

Request (empty = whole project): $@

## Scope

Request names paths? Audit ONLY those. Otherwise start at the model API calls and follow them out to the loop, tool dispatch, message assembly and compaction. No agent loop in the project? Say so and stop.

- Prompt wording belongs to `/prompt-audit`; here, note only where code injects it.
- NEVER open files that hold credentials, and NEVER make billed model calls.
- Judge against the models the code targets, read from its configuration.

## Checks

1. **Loop.** Turn, time and token limits: does the user learn that one was hit? Is every stop reason handled, including refusal and truncation? Are retries bounded and cancellation honored?
2. **Tools.** Errors swallowed instead of returned to the model, output cut without saying so, arguments used before validation, tools that overlap.
3. **Context.** Rewritten earlier messages, or timestamps and other changing values near the start: both break prompt caching. Compaction that loses the task or its constraints. Reminders injected every turn.
4. **Subagents.** Tasks sent without the context they need, results accepted unchecked, unbounded fan-out.
5. **Requests.** Deprecated parameters and retired model ids, checked against the provider's current documentation, never from memory.
6. **Outdated workarounds.** Compulsory planning or thinking tools, forced step order, extra review passes, output repair for faults current models no longer show. `git log` and `git blame` show what each was added for.
7. **Trust.** Permissions enforced only by prompt text; tool or web output able to pass as instructions.

## Keep

- Permission checks, sandboxing, spending limits, audit logs and cancellation: these guard the user, not a weak model. NEVER put a change that loosens one in the diff; flag it.
- Workarounds whose cause you cannot establish. Flag them.
- Limits and effort levels: report what to measure. NEVER propose a new number without data from this project.

Nothing wrong? Say so and stop. An empty diff is a valid result.

## Report

1. **Scope**: entry points traced, files skipped, target models.
2. **Findings**, highest impact first: `file:line` | what the code does | what goes wrong, and when | evidence | confidence | action (fix, remove, measure, flag).
3. **Diff**: one unified diff covering the high-confidence fixes. Removing a workaround counts as high confidence only when its original cause is known to be gone.
4. **Check**: for each change, the test or run that would show a regression.
