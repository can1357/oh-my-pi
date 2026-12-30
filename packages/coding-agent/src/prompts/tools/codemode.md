# codemode

Run one JavaScript script in a sandboxed QuickJS/WASM VM where the only capability is calling tools. Only the script's output reaches the model.

## Calling tools

- The input is the raw body of an async function: no code fence, no JSON wrapper.
- Call tools as `await tools.<name>(args)`; `ALL_TOOLS` lists what is callable.
- `read` → `{ text, truncated, nextOffset? }`, `grep` → `{ matches: [{ path, line, text }], count, files, truncated }`, `glob` → `{ files, count, truncated, timedOut? }`, `bash` → `{ output, exit_code, timed_out, truncated, artifact? }` (`exit_code` is `null` when the command has no exit status yet). Any tool setting `details.structuredContent` returns that value; every other tool returns its text.
- Nested calls go through the same approval gate, extension hooks, and ACP permission as a direct call; a denial rejects the promise.
- MCP servers above `mcp.namespaceThreshold` appear as `tools.<namespace>.<method>` (or `tools.<namespace>__<method>`); a server still connecting appears as pending and its call waits for it.

## Script surface

- `text()`, `image()`, `console.*` and the returned value are the script's output.
- `store(key, value)` / `load(key)` persist on the session branch.
- No `process`, `require`, `fs`, `fetch`, `Bun`, `WebAssembly` or timers.
- `// @options: {"timeout_ms": 60000, "max_output_tokens": 10000}` on the first line overrides the deadline and output budget; output over budget is middle-elided and spilled to a `local://` artifact.
- `api()`, `searchTools()`, and `describeTool()` look up tools by name or query.
