# codemode

> Run one JavaScript script in a sandboxed QuickJS/WASM VM where the only capability is calling tools. Only the script's output reaches the model.

## Source

- Tool class and schema: `packages/coding-agent/src/tools/codemode.ts`
- Sandbox, catalog, and nested dispatch: `packages/coding-agent/src/codemode/runtime.ts`
- Worker entry: `packages/coding-agent/src/codemode/worker-entry.ts`
- Settings: `tools.codemode` (`off` | `on` | `only`, default `off`), `packages/coding-agent/src/tools/settings.ts`

## Behavior

- The input is the raw body of an async function (`code`). No code fence, no JSON wrapper.
- Scripts call tools as `await tools.<name>(args)`, use `ALL_TOOLS`, `api()`, `text()`, `image()`, `exit()`, `store(key, value)` / `load(key)`, and `console.*`.
- `api()` is a global discovery helper; never declare a local `api` (use `const surface = await api()`), because the local shadows the global and fails with `ReferenceError: api is not initialized`.
- Nested calls run through the same bridge as `eval` `tool.*`: argument validation, the approval gate (`tools.approvalMode`, `tools.approval.<tool>`), extension `tool_call` hooks, and ACP permission all apply exactly as for a direct call. A denial rejects the promise inside the script.
- Structured tools resolve to data in scripts: `read` → `{ text, truncated, nextOffset? }`, `grep` → `{ matches: [{ path, line, text }], count, files, truncated }`, `glob` → `{ files, count, truncated, timedOut? }`, `bash` → `{ output, exit_code, timed_out, truncated, artifact? }` (`exit_code` is `number | null`: `null` when the command has no exit status yet, e.g. a background start or a timeout). The value is each tool's `details.structuredContent` — the tool-owned programmatic contract built-ins, MCP servers, and extension tools may all set; built-in projections are attached only for programmatic callers. A tool without one resolves to its text. An error result that carries `structuredContent` resolves to that value (so a non-zero `bash` exit returns `exit_code` instead of rejecting); an error result without one rejects the promise. `structuredContent: null` beside text is treated as no structured value.
- The script deadline pauses while a non-MCP nested tool (including an approval prompt or nested `task`) is in flight. Scripts started below a worker slot holder (e.g. a nested subagent) bypass the process-wide root worker cap so nested codemode cannot starve itself.
- Nested results never enter the transcript. Only `text()`, `console.*`, `image()` and the returned value are returned to the model.
- `store()` writes persist as `codemode-store` custom entries on the session branch; each branch sees its own values.
- The sandbox has no `process`, `require`, `fs`, `fetch`, `Bun`, `WebAssembly` or timers. Timeout, memory (`256 MiB` heap), and abort end the script; the session keeps running.
- Nested `task` usage is aggregated onto the outer result so `/session` stats count it once.

## Options

The first line may be `// @options: {"max_output_tokens": 10000, "timeout_ms": 60000}`.

- `timeout_ms`: deadline for the script's own runtime work, clamped to 1–3600 s and `tools.maxTimeout`; a clamped request emits the `[timeout clamped: …]` notice. Host waits pause it.
- `max_output_tokens`: budget for the script's own output (default 10 000, ~4 bytes/token; `0` means unlimited). Output over budget is middle-elided (head + tail kept); a session with an artifacts dir spills the full text to a `local://N.log` file the notice links.

## Settings

| Value | Effect |
| ----- | ------ |
| `off` (default) | No `codemode` tool. |
| `on` | Add `codemode` beside the direct tools. |
| `only` | Collapse direct tool declarations to `codemode` plus the loop/user-affordance essentials (`ask`, `todo`, `task`, `yield`, `wait`, `goal`). While a plan is being drafted, `write` and an enabled `edit` stay top-level too (the exception disappears on plan exit). Hidden tools stay registered and callable from scripts as `tools.<name>(args)` through the same approval-gated bridge. |

`tools.codemodeMaxWorkers` (default `2`) caps concurrent root codemode workers across the process; scripts started below a worker holder (nested `task` subagents) bypass the root cap.
