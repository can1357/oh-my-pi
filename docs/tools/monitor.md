# monitor

> Block the tool call until a background job you own prints output matching a regex.

## Source

- Entry: `packages/coding-agent/src/tools/monitor.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/monitor.md`
- Output matching: `packages/coding-agent/src/async/notify.ts` (`compileNotifyPattern`, line matcher)

## Input

| Field | Required | Description |
| --- | --- | --- |
| `job` | yes | Background job id (`proc://` id from `bash`, `eval`, or `task`) |
| `pattern` | yes | Grep-style regex matched against complete output lines |
| `timeout` | no | Seconds to wait (default 300) |
| `reason` | no | Short UI label for what you are watching |
| `debounce_ms` | no | Milliseconds to batch nearby matches (default 200) |

## Behavior

- Essential, read-approved, interruptible tool; like `bash` `notify`, but the call **returns** when the pattern matches (or on timeout / job end / interrupt) instead of injecting a follow-up message.
- Only jobs visible to the caller (`ownerId`) are accepted; missing ids error with guidance to `proc://`.
- Watches the job's primary text stream (`widgetInputs` tap or `outputs` journal). Binary streams are skipped.
- While blocking, registers a delivery watch on the job (same family as `wait`) so completion is not lost.
- On match: returns the matching lines (capped like `notify`, with an omitted count when truncated).
- On job end without match: reports status without treating it as an error.
- On timeout: reports elapsed time and whether the job is still running.
- Tool interrupt (`steering`) returns `Monitor interrupted.` with `details.interrupted=true`.
- Prefer `monitor` over turn-by-turn `sleep`/`tail`/`read proc://` polling; pair with `bash` to start background work and `wait` for final delivery when appropriate.

## Related

- `bash` `notify`: async notices while the job runs; does not block the bash call.
- `wait`: idle ladder or job completion; not regex-selective.
- `github` `run_watch`: blocking CI polling when no local job output exists.