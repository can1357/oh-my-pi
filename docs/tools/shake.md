# shake

> Let the model shake its own context: elide old tool output, thinking or images before its next request.

## Source

- Entry: `packages/coding-agent/src/tools/shake.ts` (`ShakeTool`)
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/shake.md`
- Settings: `packages/coding-agent/src/session/context-settings.ts` (`compaction.shakeTool.*`), `packages/coding-agent/src/task/settings.ts` (`task.agentShakeToolOverrides`)
- Request consumption: `packages/coding-agent/src/session/agent-session.ts`
- Shake run: `packages/coding-agent/src/session/session-maintenance.ts` (`maintainContextMidRun`)

## Registration / Visibility

- Requires `compaction.shakeTool.enabled = true` (default `false`). Enable **Agent Shake Tool** under `/settings` → Context → Compaction; the running session gains the tool immediately.
- Metadata: `approval = "write"`, `strict = false`, `loadMode = "essential"`.
- While enabled, the tool is added to explicit `tools:` lists too, so an agent definition does not need to list it. Sessions with `restrictToolNames` keep their exact list.
- Subagents follow `task.agentShakeToolOverrides` (see below); without an entry they get the root session's `compaction.shakeTool.*` values.

## Inputs

| Field  | Type                                 | Required | Description                     |
| ------ | ------------------------------------ | -------- | ------------------------------- |
| `mode` | `"elide"` \| `"thinking"` \| `"images"` | No       | What to remove. Default `elide`. |

## Outputs

- Text: `Shake (<mode>) scheduled before your next request.`
- Details: `{ requested: true, mode }`.

The result acknowledges a request. The shake runs at the next tool-loop boundary, before the next provider request.

## Conditions

The tool refuses with a `ToolError` that states the reason when:

- context usage is below `compaction.shakeTool.minContextPercent` of the window (default `50`; `0` = always allowed), or the model's context window is unknown;
- fewer than `compaction.shakeTool.cooldownTurns` model requests have passed since the last accepted `shake` call on the current branch (default `10`; `0` = no cooldown). The count is read from the branch, so it survives a restart.

## Flow and Side Effects

1. Check the setting, the owning session, the context-usage floor and the cooldown.
2. Return the turn-local request.
3. At the next tool-loop boundary the session persists the finished turn and runs `shake(mode)`:
   - `elide` uses the automatic preset (`DEFAULT_SHAKE_CONFIG`) on tool results only: the newest ~16k tokens stay intact, a pass that would free under ~4k tokens changes nothing, and the originals go to a `local://N.log` artifact. No artifact, no elide. User and developer messages are never rewritten, so injected tool output cannot steer the model into erasing instructions.
   - `thinking` and `images` behave like `/shake thinking` and `/shake images`.
4. The shake appends branch edits like any other shake. The transcript keeps the original messages and shows a compaction divider.

An accepted request runs even with Auto-Compact or mid-turn compaction turned off, and when the turn ends in the same batch. A failed run shows a warning notice; a request that finds nothing eligible changes nothing.

Advisors do not get the tool: they borrow the primary's journal, and only the session that owns a journal runs its shakes. Eval cells cannot call it either: the session runs a shake from a direct `shake` tool result, which a `tool.shake()` call inside a cell does not produce.

## Per-agent configuration

`task.agentShakeToolOverrides` maps exact agent names to an object with any of `enabled`, `minContextPercent`, `cooldownTurns`. Missing fields come from the root session's `compaction.shakeTool.*`, never from a parent subagent's own entry.

```yaml
compaction:
   shakeTool:
      enabled: false
task:
   agentShakeToolOverrides:
      task: { enabled: true, cooldownTurns: 5 }
      task-complicated: { enabled: true }
```

Revived subagents keep the policy they were spawned with.

See [Compaction and Branch Summaries](../compaction.md#shake-method) for automatic and manual shakes.
