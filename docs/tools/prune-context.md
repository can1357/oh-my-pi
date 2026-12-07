# prune_context

> Inspect what fills the active context, then surgically drop stale images and bulky tool outputs.

## Source

- Entry: `packages/coding-agent/src/tools/prune-context.ts` (`PruneContextTool`)
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/prune-context.md`
- Entry mutation and rollback snapshots: `packages/coding-agent/src/session/context-prune.ts`
- Host, persistence, and pending-rollback bookkeeping: `packages/coding-agent/src/session/session-maintenance.ts`
- Provider-rejection rollback: `packages/coding-agent/src/session/turn-recovery.ts`, with request-shape classification in `AIError.isHistoryShapeRejection` (`packages/ai/src/error/flags.ts`)
- Registration: `packages/coding-agent/src/tools/registry.ts`

## Registration / Visibility

- Registration requires `pruneContext.enabled = true` (default `false`; **Settings → Tools → Prune Context**) and a session that exposes a context-prune host (every SDK-created session). `loadMode = "discoverable"`, so once enabled it is listed for discovery rather than loaded eagerly.
- Approval is `read` for `inspect` (or no mode) and `write` for every mutating mode.
- `strict = false`: the arguments that apply differ by mode.

## Inputs

| Field         | Type                                          | Modes             | Notes                                                                                                  |
| ------------- | --------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------ |
| `mode`        | `"inspect" \| "images" \| "elide" \| "shake"` | all               | Defaults to `inspect`.                                                                                 |
| `limit`       | integer ≥ 1                                   | `inspect`         | Tool results listed; default 15.                                                                       |
| `keepRecent`  | integer ≥ 0                                   | `images`, `elide` | `images`: newest images kept (default 0). `elide`: recent turns `minTokens` never touches (default 2). |
| `toolCallIds` | `string[]`                                    | `elide`           | Tool call ids taken from `inspect`.                                                                    |
| `minTokens`   | integer ≥ 1                                   | `elide`           | Also elide every result of at least this many tokens outside the recent turns.                         |
| `summary`     | string                                        | `elide`           | One-line note replacing the elided output.                                                             |

`elide` needs `toolCallIds`, `minTokens`, or both.

## Outputs

- `inspect`: totals (messages, images with estimated tokens, prunable tool results) and the heaviest unprotected tool results as `toolCallId · tool · turn · tokens · preview`. Changes nothing.
- `images`: count of replaced images and estimated tokens freed. Each image becomes a short text placeholder so the turn keeps its shape.
- `elide`: count of elided results, tokens freed, the `local://` artifact holding the originals, and any skipped ids (unknown, protected, already pruned, or too small).
- `shake`: tool results and blocks dropped, tokens freed, and the recovery artifact, using the same mechanical sweep as `/shake`.
- Details: `{ mode, inspection?, removed?, elided?, toolResultsDropped?, blocksDropped?, tokensFreed?, artifactId?, skippedIds? }`.

## Flow and Side Effects

1. Only the active context window is touched, resolved with the same `/clear` reset, model-readable compaction, and retained-tail rules as the prompt itself. Archived history stays as it was.
2. Before mutating, the host snapshots every entry it changes. The session journal is rewritten, the live agent history is replaced, and provider sessions that cache history are closed so the next request carries the pruned context.
3. The snapshot stays pending until a later provider response accepts the pruned history. If the next request fails with an HTTP 400/422 that looks like a request-shape rejection (not auth, rate limit, server, context overflow, effort/thinking, or tool-schema errors), every pending prune is restored in reverse order and the turn retries once on the same model. This rollback has its own once-per-prompt allowance and does not spend `retry.maxRetries`. When the rollback restores nothing, the failed request is not replayed unchanged; only a model fallback may run.
4. Pending rollbacks are dropped on a new session, fork, branch, or switch to another session or cwd.

## Limits and Errors

- A session without a context-prune host fails with a `ToolError`.
- Invalid counts (`limit`, `keepRecent`, `minTokens`) and `elide` without targets fail with a `ToolError`.
- Skill content, protected tools, and already-pruned results are never elided.
- `elide` fails when the recovery artifact cannot be allocated or written; a failed write restores the entries first.
- Cancellation is checked before each mutation.

## Related

The per-turn resource meter (`context.turnMeter`, off by default) appends one hidden line after each tool-continuing turn, e.g. `[meter] turn 12 | context 48K/200K (24%) | in 210K (cached 185K, 88%) out 9.1K | $0.42 | 3.4m`, so the model can decide when pruning is worth it. The last field is active work time: runs on the branch add up, and idle time between them (an overnight pause before a resume) never counts. Earlier meters are never rewritten, so the cached prompt prefix stays intact.
