Run JavaScript in a sandbox: the input is the raw body of an async function (not JSON, no code fence). Tools are `await tools.<name>(args)`: the tools you are offered, and the tools and namespaces in the `codemode` section. Calls resolve to JSON values, or text for tools without an output type, and reject on failure, unless a tool with an output type resolves with a value reporting it (check its fields). Only what you `return` or `text()` comes back, so filter, join and count inside the script. The sandbox is plain JavaScript without Node or browser APIs (no `process`, `require`, `fs`, `fetch` or timers): reach files, commands and the network through tools.
Before first use, `return await api(...)` shows APIs: a namespace (signatures, or its tool names when it is large), tools by name (with their whole documentation), or `{ query: "what you want to do", namespace? }` to search. Ask for everything you need in one call; "…" marks text cut short.
Also: `console.log()`, `image(dataUrlOrImageBlock)`, `exit()`, `store(key, value)`/`load(key)` across calls, an optional first line `// @options: {"max_output_tokens": 10000, "timeout_ms": 60000}`.
`api()` is a global helper; do not declare a local variable named `api` (write `const surface = await api()`), because a local `api` shadows the global and fails before initialization.
A script without `// @options: {"timeout_ms": …}` stops after {{defaultSec}}s; a requested timeout clamps to 1–3600s. Output beyond `// @options: {"max_output_tokens": N}` (default {{defaultOutputTokens}}; 0 = unlimited) is middle-elided; a persistent session spills the full text to a `local://` artifact.{% if maxTimeout %} Configured `tools.maxTimeout`: {{maxTimeout}}s caps every script.{% endif %}{% if maxToolCalls %} One script may make at most {{maxToolCalls}} nested tool calls.{% endif %}
{% if section %}
## codemode

{{ section }}
{% endif %}
