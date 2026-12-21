# eval

> Execute one Python or JavaScript cell in a persistent language runtime. One tool call is one cell; state survives later calls.

> **Notice:** Do not shell out to `python -c`, `bun -e`, or `node -e` through `bash` for ad-hoc code. `eval` provides retained state, rich `print` rendering, tool/subagent bridges, streaming, cancellation, and artifact-backed truncation.

## Source

- Entry and dynamic schema: `packages/coding-agent/src/tools/eval.ts`
- Backend enablement: `packages/coding-agent/src/tools/eval-backends.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/eval.md`
- Shared contracts: `packages/coding-agent/src/eval/backend.ts`, `types.ts`, `executor-base.ts`, `kernel-base.ts`
- Host bridges: `packages/coding-agent/src/eval/agent-bridge.ts`, `completion-bridge.ts`, `handle-bridge.ts`, `workpool-bridge.ts`, `judgment-bridge.ts`, `judgment-batch-bridge.ts`, `budget-bridge.ts`
- File/percent-command preparation: `packages/coding-agent/src/eval/input.ts`; extension preludes: `packages/coding-agent/src/eval/preludes.ts`
- JavaScript: `packages/coding-agent/src/eval/js/`
- Python: `packages/coding-agent/src/eval/py/`
- Output/truncation: `packages/coding-agent/src/tools/streaming-output.ts`
- Python internals: `docs/python-repl.md`

## Inputs

The params object is one cell. There is no `cells` array, header parser, language sniffing, or implicit fallback. Run incremental steps as separate tool calls; each language keeps its own state.

| Field      | Type           | Required | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------- | -------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `language` | `"py" \| "js"` | Yes      | Explicit backend token. Normally the live schema includes only enabled runtimes.                                                                                                                                                                                                                                                                                                                                                                                      |
| `code`     | `string`       | Yes      | Inline code, or one standalone `%load` / `%pip install` (py) / `%bun add` / `%environment` (js) command.                                                                                                                                                                                                                                                                                                                                                              |
| `title`    | `string`       | No       | Short transcript label.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `timeout`  | `number`       | No       | Active-runtime timeout window in seconds. Default 30; `0` disables it unless a positive `tools.maxTimeout` caps it. Nonzero values are clamped by the tool timeout policy (`TOOL_TIMEOUTS.eval`: 1–3600 s) and `tools.maxTimeout`. A supplied value that changes is disclosed as requested → effective at admission, in progress, and in the final result and `details.notice`. The `timeout` field schema includes the configured ceiling. Paused host waits resume with a fresh window, not the unused remainder. |
| `reset`    | `boolean`      | No       | Recreate this language's retained runtime before execution. Other language runtimes are untouched. Default `false`.                                                                                                                                                                                                                                                                                                                                                   |

Example across three calls:

```json
{ "language": "py", "title": "imports", "code": "import json\nfrom pathlib import Path" }
```

```json
{ "language": "py", "title": "load config", "code": "data = json.loads(read('package.json'))\nprint(data)" }
```

```json
{ "language": "py", "title": "reuse state", "code": "print(sorted(data['dependencies']))" }
```

## Scripts and dependencies

Save reusable setup in a file, then load it once:

```json
{ "language": "py", "code": "%load ./analysis.py" }
```

Later cells reuse its definitions. Calling `%load` again executes the current file again; editing it alone does not reload it. The host reads the file (quote paths containing spaces; `local://` files are supported) and runs it with its filename: Python sets `__file__`, puts the script directory on `sys.path`, and reports tracebacks against the script; JavaScript/TypeScript resolves relative imports from the script while eval keeps its working directory.

Python dependencies install with `%pip install pillow`: the runner's pip magic runs `python -m pip` for the kernel's own interpreter (in an interpreter without pip, such as a `uv venv` env, it first installs pip with `ensurepip`, or with `uv` when that fails and `uv` is on `PATH`), pauses the cell watchdog while it runs, and keeps kernel variables. A missing-module error reminds that distribution names can differ from import names (`PIL` belongs to `pillow`).

JavaScript dependencies install with `%bun add csv-parse` into an OMP-managed package environment shared by sessions in the same project; each worker keeps its own variables. Installation does not restart the worker; already imported modules stay cached until an explicit reset. Lifecycle scripts are disabled; packages needing native builds/postinstall must be prepared explicitly. `%environment project` selects the repository itself for package/lockfile changes; `%environment managed` returns to OMP-managed dependencies. The selection persists for later calls through that eval tool.

Percent commands are standalone cells, not extra tool arguments; quote requirements containing spaces.

`%load` requires a local script or an internal URL with a local backing file; remote HTTP scripts must be downloaded and inspected first. Virtual URL documents cannot be executed directly.

Compaction receives a bounded live-kernel snapshot with environment and successfully loaded paths, not variable values. Resuming in a fresh process does not restore historical kernel state.

## Backend availability

`resolveEvalBackends(...)` combines settings with environment overrides:

| Token | Runtime                              | Setting/default | Environment override | Additional prerequisite                                             |
| ----- | ------------------------------------ | --------------- | -------------------- | ------------------------------------------------------------------- |
| `py`  | retained IPython-style Python kernel | `eval.py=true`  | `PI_PY`              | working Python 3.8+ on PATH or configured with `python.interpreter` |
| `js`  | retained Bun worker VM               | `eval.js=true`  | `PI_JS`              | bundled JS runtime                                                  |

Disabled runtimes are removed from the session-scoped wire schema and model prompt. After a definitive failed Python probe, the next schema, description, and prelude also omit `py`; synchronous schema reads never run a probe. A successful explicit availability refresh restores Python, while changes to PATH, active environment, cwd, or the configured interpreter invalidate the advertised snapshot. Cancelled or deadline-limited probes do not establish permanent unavailability. Explicit Python calls retry failed probes, so a repaired interpreter can be picked up without restarting.

A requested unavailable runtime raises `ToolError` with the bounded, sanitized probe reason and a remedy: provide a working Python 3.8+ on PATH or set `python.interpreter`. The tool never substitutes another language. `eval.tools.enabled` (default off) independently controls whether kernel-defined tools and the `tools` subagent fields are advertised and usable.

`eval.autoProvision=true` lets the first `%bun add` create the managed JavaScript package environment; turning it off requires an existing environment or `%environment project`. Package installation pauses the compute watchdog but has its own ten-minute deadline and remains cancellable.

## Outputs

`execute()` returns one text content block plus any image blocks. `onUpdate` streams the active cell's output and details while it runs, coalesced at 50 ms intervals.

- Text is stdout/stderr (exactly what `print` and the trailing-expression echo wrote) plus image dimension notes, then the newest of the cell's `log()` lines under `log():` (failed and cancelled cells included), held to the inline output budget the rest of the result left. When the budget or the cell's bounded status-event list left lines out, the block keeps the newest that fit after a line saying earlier ones were not shown; when not even that line fits, the block is left out.
- Image-only success reports `(displayed N image(s); no text output)`; a cell with neither text nor `log()` lines reports `(no output)`.
- A nonzero backend exit appends `[exit code N]`, marks the cell `error`, and sets `details.isError`.
- Cancellation returns the captured output or `[aborted]`, with `details.isError=true`.

`EvalToolDetails`:

- `cells`: a one-element `EvalCellResult[]` with `index`, `title?`, `code`, backend `language`, `output`, `status`, `durationMs?`, `exitCode?`, `statusEvents?`, and `views?`. File-backed cells retain the original `%load` command for display rather than duplicating the script source.
- `language`: the backend used; `languages`: the distinct backend list. These retain the historical multi-cell-compatible shape, but a current call has one backend.
- `cells[].views`: pretty views of printed values, in print order, as `{ text, view }` where `text` is the exact span of `output` the value printed and `view` is a `table` (data frames, `console.table`), `json` (dicts/lists/plain objects printing longer than 80 chars or multiple lines), or `markdown` (Python objects with `_repr_markdown_`). Renderers show the view in place of the matching text; the model only sees the text. At most 16 views per cell are kept, and a view whose JSON exceeds 32 KiB is dropped; dropped views show as their text.
- `images`: present on live updates when images have arrived; final images are content blocks.
- `notice`: optional backend notice.
- `meta`: output truncation/artifact metadata supplied by `toolResult(...)`.
- `async`: present when the cell was auto-backgrounded as an async job (`{ state, jobId, type: "eval" }`).
- `isError`: set for backend failure or cancellation.

`mcp_progress` status lines show an MCP tool's name and its latest progress while an awaited call is running: the server's message with `progress/total` when a total exists, or the bare progress value when there is no message. Updates for one call replace one another, including after Eval auto-backgrounds; old MCP snapshots can be evicted under the status-log cap. Internal call ids are not displayed.

The renderer merges call and result inline, syntax-highlights from the declared language, renders cell views as tables, JSON trees, and Markdown in place of their text, and shows timeout/truncation metadata. `session.allocateOutputArtifact?.("eval")` backs spilled output; a `local://N.log` URL in `meta` reaches the full capture.

## Dedicated-tool routing (`toolInterceptor`)

`toolInterceptor` is an opt-in routing layer (`toolInterceptor.enabled` defaults to `false`). When enabled, `ExtensionToolWrapper` checks `toolInterceptor.rules` before prompting for approval and before executing the cell. Matching cells are refused with a guidance message redirecting the model to the appropriate tool.

```yaml
toolInterceptor:
  enabled: true
  rules:
    - tools: [eval]
      suggestedTool: read
      pattern: '\bjson\s*\.\s*loads?\s*\(|\bJSON\s*\.\s*parse\s*\('
      question: "Is this code primarily parsing or filtering JSON that could be queried with the read tool's ?q= selector?"
      message: "Do not use eval to parse JSON; use the read tool with a jq selector."
```

Each rule accepts `tools` (target tool name or `*` wildcard, or all tools when omitted), optional `suggestedTool` (replacement tool that must be active in the session), optional `whenPolicy` (`"prompt"` to run only when prompting, or `"allow"` to run only when already permitted without prompting), `pattern` (JavaScript regular expression, used as a standalone match or as a 0ms prefilter when paired with `question`), optional `flags`, `question` (natural-language yes/no question evaluated by the session `judge` model role), optional `threshold` (default `0.7`), and `message`. Like `bashInterceptor.patterns`, `toolInterceptor.rules` supports [path-scoped entries](../settings.md#path-scoped-arrays) and prepends project and `--config` overlay rules ahead of global rules (or the built-in `eval` rules when global rules are unset). Judge-backed rules fail open; see [Tool interceptor rules](../settings.md#tool-interceptor-rules).

## Execution flow

1. `EvalTool` builds a session-specific schema from enabled languages. It is essential, strict, `approval="exec"`, and waits for the batch's earlier writes and `eval` calls before running, but not for its earlier reads or shell commands.
2. `execute()` maps `py/js` to `python/js`, resolves availability, reads file-backed source once, and wraps the input in the renderer-compatible cell list. Runtime probing is bounded by the requested timeout and abort signal. The JS backend installs requested packages inside the cancellation/background lifecycle.
3. It obtains the retained executor id from `session.getEvalSessionId?.()` or `defaultEvalSessionId(session)`, allocates the output sink/artifact, and registers the run through `trackEvalExecution?.(...)`.
4. The timeout defaults to 30 seconds. `0` creates no watchdog. Otherwise `IdleTimeout` is combined with tool and session abort signals.
5. Agent/completion handle waits, `judge()`, judgment-batch drains, package installation, delegated `tool.task()`/`tool.wait()`, and browser/computer preludes pause the watchdog. Resuming starts a fresh timeout window. Compute, output, status helpers, and ordinary `tool.*` calls, including MCP tools that report progress, count against it.
6. The selected backend receives cwd, retained session id, session file, kernel owner, reset flag, callbacks, and cancellation signal.
7. Output chunks stream into an artifact-aware `OutputSink` and live tail. Runtime display outputs are separated into view, image, and status channels.
8. Success, nonzero exit, and cancellation are assembled into the result shapes above. The output sink is finalized even when execution fails.

## Auto-backgrounding

By default, an `eval` cell still running after 60 seconds returns a background job ID and keeps running in the same kernel. The foreground window ends one second before the cell's timeout if that comes sooner. A steering message can also move the cell to the background early. If the job limit is reached, the cell stays in the foreground.

Use `wait` to get the job's result before relying on changes it makes. Backgrounding does not extend the cell's timeout. In print and JSON modes, turning off `async.printWake` disables timed backgrounding unless the run uses `--wait-async`.

The deadline in the background notice is the active-runtime timeout, not the wall-clock time remaining. Agent and completion handle waits, `judge()`, judgment-batch drains, package installation, `tool.task()`, `tool.wait()`, and browser and computer preludes pause the timeout. Resuming starts a fresh timeout window. Ordinary `tool.*` calls, including MCP calls that report progress, do not pause it.

## Runtime behavior

### JavaScript (`js`)

- Persistent worker VM keyed by `js:${sessionId}`; `reset` recreates the VM and is destructive to concurrent users of that session id.
- Runs under Bun and exposes host globals including `Bun`, `Buffer`, `fetch`, `process`, `require`, `createRequire`, `fs`, and Web Crypto.
- Top-level `await` and bare `return` work through async wrapping.
- A trailing expression or top-level `return` value prints as `console.log` would. As in Python, other trailing statements print nothing: an assignment (`globalThis.items = items`, or a destructuring `({ a } = obj)`), a declaration, a loop or an `if` block. Assigned promises still settle within the run and report rejections. A parenthesized assignment prints its value, like Python's `(x := value)`.
- Static top-level imports and dynamic imports are rewritten through the local module loader. Local filesystem imports are cache-busted between cells; bare package and scheme/URL imports retain normal cache identity.
- Awaited regions can interleave with another session sharing the executor; synchronous code still blocks the worker event loop.

### Python (`py`)

- Retained kernels are keyed by `python:${sessionId}`, normalized cwd, and interpreter. `python.kernelMode="per-call"` instead creates and shuts down a fresh kernel for each invocation.
- The runner uses one persistent asyncio event loop, so top-level `await` works. `asyncio.run(...)` also works: the cell blocks while a worker thread runs the coroutine on a fresh loop, so main-thread-only APIs such as `loop.add_signal_handler()` fail inside it. An interrupt cancels the coroutine and settles the cell only once the call has stopped; a coroutine still running a second later gets `KeyboardInterrupt` raised in it, again every second. The call's cleanup is never interrupted, so the cell also waits for jobs the coroutine started with `asyncio.to_thread()` or `run_in_executor(None, …)`; one still running 5 s after the interrupt ends with the kernel.
- The runner replaces `builtins.print` for stdout: printed images (omp image dicts, matplotlib figures, PIL images, `_repr_png_`/`_repr_jpeg_` objects) attach as images, and DataFrames/Series, Markdown objects, and large dicts/lists/tuples add views. A non-`None` trailing expression prints its `repr` the same way.
- Interactive stdin is rejected with `[stdin unsupported]`.
- Synchronous blocks use the default executor with copied ContextVars; Python bytecode still contends on the GIL.

## Prelude helpers

All enabled runtimes expose equivalent helpers where the language permits:

- `print(...)` (Python) / `print(...)` and `console.*` (JS)
- `read(path, offset?, limit?)`, `write(path, content)`, `env(...)`, `output(...)`
- `tool.<name>(args)` for a normal session tool call (async in both runtimes: `await tool.read({...})`). In JS eval cells, `tool.<name>(args, { signal })` takes an `AbortSignal`: aborting it cancels just that call on the host (a running `bash` command is killed), while the cell and its other calls carry on. The call rejects with the signal's `reason` at once, even while the host tool is still stopping or ignores the cancel; the run itself still ends only once that tool does. A signal that is already aborted rejects with its `reason` without starting the call. Cells run by the browser tab, in-process browser and computer runtimes honor only that already-aborted check; aborting later does not cancel their host call.
- `@tool` / `tool(fn, {...})` to define kernel-local tools for subagents (`eval.tools.enabled`, default off)
- `judge(...)`, `judge_batch(...)` (Python) / `judgeBatch(...)` (JS), `completion(...)`
- `wait(...)` for agent/completion handles
- `agent(...)`, `workpool(...)` when spawning is allowed
- `log(message)`, `phase(title)`, `budget`

JS helpers are asynchronous; Python file helpers are synchronous while `tool.<name>()` is a coroutine. `read()` delegates non-`local://` schemes to the registered read tool, resolves `local://` through injected roots, and reads regular paths relative to cwd. `read("local://N.log")` reads a spill like any other `local://` file, through the injected `local` root, with `offset`/`limit` selecting lines; there is no artifact special case. `write()` accepts regular and `local://` paths but rejects other protocol URLs. Text writes go through the host, which journals them as `eval` writes so `commit.draft()` attributes them to the agent; JS binary data is written in place, unjournaled.

The prelude lists accepted session tool names, including unambiguous wire aliases such as `tool.apply_patch({ input: "..." })` for an enabled `edit` tool in apply-patch mode. Exact registered names shadow aliases; ambiguous aliases are unavailable. Both canonical and wire calls check the resolved tool's enablement and use its ordinary approval/ACP gate.

Bridge restrictions and bookkeeping use the resolved canonical tool, not the requested wire spelling. `checkpoint`, `rewind`, and `yield`, including their aliases, are omitted and rejected because their session changes or task completion require direct tool events. A tool command reached from a cell through `sh()` is refused for `checkpoint`, `rewind`, and `yield` with the same direct-tool diagnostic; commands the model's own `bash` calls run are unaffected, including those of subagents a cell starts through `tool.task`. Aliases of `todo` retain branch persistence, and aliases of `task`/`wait` pause the cell watchdog like their canonical calls.

Printing an image or figure attaches it to the result for both the model and the user. Images from a nested `tool.<name>()` call attach to the Eval result when that call returns, even without printing, and the nested result's `images` field holds only a placeholder. Printed data frames, `console.table`, Markdown objects, and large structured values also carry a pretty view for the user; the model sees the printed text.

Enabled extension preludes add globals (such as `browser`) with documentation at `help://eval/<name>`. Their host calls resolve approval and availability against the live session; disabling a prelude also prevents previously captured functions from retaining host access.

### `judge()` and judgment batches

`await judge(state, questions)` returns answers keyed by question id. State is a nonempty string, JSON object, or JSON array. Questions have `type: "choice"`, `"bool"`, or `"score"` plus nonempty `instructions`: choice needs at least two label/rubric entries; score needs at least two ordered level descriptions; bool returns a probability in `.bool`, not a boolean. The session's `judge` role resolves the backend.

For many states, Python's `await judge_batch(states, questions, concurrency=32, retries=1, min_ok=1, intent=None)` or JS's `await judgeBatch(states, questions, { concurrency?, retries?, minOk?, intent? })` creates a host-owned batch. States are a list/array (index keys) or keyed object. `await b.drain(...)` pulls newly settled `(key, item)` pairs with `item.answers` or `item.error`; Python takes `timeout` directly, JS takes `{ timeout }`. Item failures are retained, while whole-run failure raises after the drain cursor is exhausted. `status()`, `results()`, `failed()`, `cancel()`, and `close()` inspect/control the batch. Batches outlive cells and kernel resets; `judge_batch.attach(id)` / `judgeBatch.attach(id)` reconnects an owning session until close or owner disposal. Completion and judgment requests share a process-wide 32-request semaphore.

The full helper reference is `help://eval/judge`.

### MCP structured results

Direct MCP tool calls (`tool.mcp__example_page`) return an object with `text` and
MCP-specific `details`. Namespaced MCP helpers return their bare, structured, or
envelope value as documented in their generated help. For direct `tool.*` calls,
when the server supplies `structuredContent` as a plain JSON object (not an
array), it is available as `details.structuredContent`:

```js
const result = await tool.mcp__example_page({});
if (result.hasError) throw new Error(result.text);
const page = result.details.structuredContent;
if (page === undefined) throw new Error("Server did not return structured data");
console.log(page.next_cursor);
```

Python callers use `result["details"].get("structuredContent")`. The property is
absent when the server supplies no structured object, or supplies an array,
primitive, or `null`; OMP renders non-null non-object values in `text` and does
not infer the property from JSON-looking text. Error results can also carry
structured objects, so check `hasError` before treating a payload as a successful
result.

For direct `tool.*` calls, when an error result contains exactly one content block
and that text block is a single JSON payload (object or array), `text` preserves
the original JSON with `hasError: true`. Mixed replies keep the `Error:` prefix.
Direct model-facing content adds that prefix to the first block (tail-only output
truncation can later discard it), and appends a structured object only when its
value is not already echoed in the content, including a `{ result: ... }` wrapper.
Namespaced MCP helpers such as `github.search()` throw the model-facing error text
for server-returned tool refusals, including that `Error:` prefix; transport
failures throw an `MCP failure` diagnostic instead.

Otherwise, `text` concatenates the result's text blocks (including rendered
structured values). Image blocks are surfaced as display output and `images`
holds a placeholder string such as `(1 image displayed)` instead of base64. Eval
requests programmatic execution, so the wrapper does not spill large results or
append model-facing output notices: `details.meta` carries only metadata already
supplied by the tool, and MCP response metadata is in `details.mcpMeta`.
Model-facing output truncation can discard the head and its `Error:` prefix, while
programmatic eval gets the complete result before that truncation. Use
server-side pagination/bounds for large data and print only the fields needed
by the model. `details.structuredContent` is not validated against the server's
output schema or treated as trusted. Ordinary tools keep their existing return
shapes, including bare strings for text-only results without details.

### `completion()`

A stateless, tool-free one-shot model call that returns a `CompletionHandle` immediately:

- JS: `completion(prompt, { model?, system?, schema? })`; Python: keyword form with `model`, `system`, and `schema`.
- `model`: `"smol"`, `"default"`, or `"slow"` tier; default is the active/default tier.
- For the `"slow"` tier, configured role selectors honor explicit concrete effort suffixes including `:max` and `:off`; `:max` is clamped to the target model's supported levels. Bare, `:auto`, and `:inherit` primary selectors retain tier-default behavior, including recomputing the default for root fallback models. With an explicit concrete or `:off` primary effort, bare and `:auto` root fallbacks inherit that effective setting and clamp it for their model. Nested fallbacks inherit their immediate parent candidate's effective setting. An explicit concrete effort or `:off` fallback suffix overrides inheritance. `"smol"` and `"default"` retain their existing provider-option behavior.
- Effort extraction follows the shared selector grammar: strict suffixes such as `:low` and `:off` take precedence even when model matching retains that suffix in an exact model ID. Literal-ID protection applies to the ambiguous `:max` and `:auto` suffixes, with case-insensitive provider and model ID matching.
- `attempts` lists the fallback candidates tried so far, in order, without waiting: JS `await handle.attempts()`, Python `handle.attempts`. Each entry is `{ model, effort, outcome, error? }`: `effort` is the reasoning effort sent (`"off"` = disabled, `null` = provider default); `outcome` is `running`, `no-credentials`, `succeeded`, `failed`, or `cancelled`. The `succeeded` entry is the model that answered.
- `schema`: JSON Schema for a synthetic `respond` tool; `.wait()` then returns parsed data.
- Unresolved tier and invalid arguments fail handle allocation; JS's immediate pending-handle wrapper exposes that rejection when awaited/used. Missing credentials, error/abort stops, empty output, and invalid structured output surface from `.wait()`.
- Handles are process-local, owned by the calling agent, and evicted 30 minutes after settling (or when the owner session ends).

### `agent()`

Registers one background subagent job and returns an `AgentHandle` immediately:

- JS: `await agent(prompt, { agent?, label?, schema?, schemaMode?, isolated?, apply?, merge?, tools?, model? })`; Python uses keyword arguments (`schema_mode`).
- Preflight (spawn policy, unknown agent, `task.maxRecursionDepth`, hard turn budget, plan-mode isolation controls, unknown `tools` names) fails handle allocation; Python raises directly, JS's pending handle rejects when awaited/used. Execution failures surface from `.wait()`.
- `agent` defaults from the current spawn policy; `model` is the [per-call model](../task-agent-discovery.md#per-call-model): one exact operator-approved `provider/model-id[@upstream][:level]`, accepted when `task.perCallModel` is `eval` or `on`, rejected for an agent with a `task.agentModelOverrides` entry or a level-tagged `^provider/model:level` mention agent. `@upstream` pins an aggregator route and is part of the model identity. A workpool applies it to each worker's first turn (including every fresh worker); follow-up turns reuse that session. `schema` overrides agent/session schemas; `schemaMode`/`schema_mode` chooses `permissive` or `strict`.
- `isolated` requests isolation. `apply` controls whether captured changes are integrated; `merge=false` selects patch mode while the normal setting controls branch mode.
- `tools`: names of kernel-defined tools (see below) the child may call; each call executes inside the caller's kernel.
- Handle surface: `.id`, `.agent`, `.handle` (`agent://<id>`), `.status`, `.done()`, `.wait(timeout?)`, `.send(message)`, `.cancel()`, `.output()`. Python handles are awaitable; JavaScript uses `await handle.wait()`.
- The job is a regular async job owned by the calling agent: an unwaited result auto-delivers like a backgrounded `task`, and handle `.wait()` consumes the delivery so it is not replayed. Eval subagents are kept alive (message with `write agent://<id>`, read transcripts at `history://<id>`) and get their own eval executors, like every subagent.

### `wait()`

`wait(handles, timeout=None, raise_errors=True)` (JS: `wait(handles, { timeout, raiseErrors })`) blocks until every listed agent/completion handle settles and returns their values in input order. A handle still running after `timeout` raises `TimeoutError`; a failed or cancelled handle raises its error, or — with `raise_errors=False` — is returned in its slot as the error object. Waiting pauses the cell watchdog; waits involving agents defer destructive runtime abort until the host wait unwinds. An abort cancels the waited handles and waits for them to settle.

### `workpool()`

`workpool(agent=None, name=None, context=None, tools=None, model=None, fresh_agents=None)` (JS: `freshAgents`) creates a pool of keep-alive subagents bounded by the live `task.maxConcurrency`:

- `.push(*items)` returns item ids (`<pool>#<seq>`). An item goes to the idle worker with the lowest context usage, spawns a new worker while the pool has room, or is queued round-robin onto a busy worker and handed over as one batch when that worker's turn ends. `eval.workpool.freshAgents=true` instead queues for a fresh agent whenever capacity frees, so every item gets a new context and no follow-up batching occurs. `fresh_agents` (JS `freshAgents`) overrides that setting for one pool; omitted, the pool reads the setting at creation and keeps that policy for its lifetime.
- A worker submits each batch item separately through `yield({ key: <1-based number>, data: {...} })` or `yield({ key, error })`; each response names the remaining keys, and the final key ends the turn automatically.
- The pool name is both its aggregate async-job id and label. Its first full drain settles and closes the pool; create a new named pool for another phase. The aggregate result auto-delivers once, while internal batch jobs are consumed.
- Completely blocked? Leave eval and call the zero-argument `wait` tool. Results auto-deliver; never poll. There is no `pool.wait()`, so the kernel remains free to serve `@tool` calls.
- `.status()` reports worker/item counts and context usage; `.peek()` returns a non-consuming `{ batches, pending }` snapshot; `.close()` drops still-queued items. Pools are process-local; after a restart their workers remain parked keep-alive agents reachable via `write agent://<id>`.

### Kernel-defined tools (`@tool` / `tool(fn)`)

With `eval.tools.enabled` on (default off), a cell can turn a function into a tool other agents may call:

- Python: `@tool` / `@tool(name=..., description=...)`; the JSON Schema is inferred from type hints (`str`, `int`, `float`, `bool`, `list[...]`, `dict[...]`, `Literal`, `Optional`, `Annotated[T, "description"]`) and defaults; positional-only parameters are rejected. Async functions are awaited.
- JS: `tool(fn, { name?, description?, parameters? })`; `fn` receives one args object.
- `tool.defined()` lists names; `tool.undefine(name)` removes one. Redefining replaces.
- Consumers: `task` items' `tools`, `agent(tools=...)`, `workpool(tools=...)`. The host resolves names against the retained Python and JS kernels (a name defined in both is an error) and exposes each as an essential custom tool of the child session. Calls run on a dedicated runner thread (Python) or inside the worker's run context (JS), so a parent cell blocked in `wait()` can still serve them (except Python on Windows; see below). Async Python tools all run on one shared tool event loop (not the cell loop), so a module-level `asyncio.Lock()` can serialize concurrent calls from several subagents; a caller that gives up (interrupt, cancellation) cancels its async call's coroutine, while a sync tool runs to completion. A tool that raises reports the error to the caller; the kernel keeps running. A kernel that is not running yields an error result instead.
- Unknown names fail the `task`/`agent()` call synchronously; plan mode rejects `tools` entirely.
- Windows: the Python kernel reads requests only between cells (so native-extension imports cannot deadlock against a concurrent stdin read), so it cannot serve its kernel-defined tools while any Python cell is running. A request made then fails immediately instead of waiting: `tools` passed from a running cell (`tool.task()`, `agent()`, `workpool()`), and calls from subagents a cell is `wait()`ing on. This also applies while a cell is parked at an `await` or auto-backgrounded: until that cell finishes, other callers cannot use its Python kernel-defined tools. Pass `tools` from the model-facing `task` tool, and let the cell finish before subagents call Python kernel-defined tools.

## Side effects and cancellation

- Prelude helpers may read/write files and call arbitrary registered tools; JS exposes network-capable `fetch`.
- Python uses a retained subprocess kernel speaking framed local IPC. JavaScript uses an isolated subprocess, with a Bun Worker fallback; if both fail to start, the call fails without executing code on the host thread.
- Retained runtimes have no heartbeat or idle timer; they survive calls until reset, owner disposal (`EvalRunner.disposeKernels()` calls `disposeKernelSessionsByOwner` and `disposeVmContextsByOwner` keyed by `kernelOwnerId`, in `packages/coding-agent/src/session/eval-runner.ts`), or process exit.
- Cancellation is destructive when needed: JS terminates its worker; managed kernels interrupt and may escalate to shutdown. A reset is likewise destructive to concurrent work sharing that backend session.
- A retained runtime that dies between cells (crash, kill, out-of-memory, or a cancel/timeout that ended it) is replaced on the next call; the first cell to run on the replacement opens with `[Python kernel restarted; earlier state gone]` (`JS worker` for JavaScript), once per replacement. A `reset` or owner disposal gives no notice.
- Eval-driven `agent()` children stay registered as keep-alive agents; owner teardown cancels their jobs, releases completion handles/judgment batches, and closes the owner's work pools.

## Limits and errors

- Default timeout: 30 seconds; `0` disables unless a positive `tools.maxTimeout` caps it. Nonzero timeouts are clamped through `clampTimeout("eval", ..., tools.maxTimeout)`.
- Output sink default window: 50 KiB (`DEFAULT_MAX_BYTES`); live tail: 100 KiB; truncation helpers cap at 3000 lines.
- Each cell keeps at most 16 views, each at most 32 KiB of JSON; larger or excess views show as their printed text.
- Transcript preview defaults to 10 lines.
- Eval subagent spawning obeys `task.maxRecursionDepth` (default `1`; negative values allow unlimited depth). Each `workpool()` caps its own live workers at `task.maxConcurrency` (default 32, `0` unbounded). `agent()` takes no `task.maxConcurrency` slot: every handle is a running background job counted against the session-wide `async.maxJobs` cap (default and maximum 100), which it shares with every other background job in the session, including async `bash`, async `task` spawns, `workpool()` pools and nested subagents' jobs. `agent()` fails with `Background job limit reached` once that cap is full. Completion/judgment requests have their own fixed 32-request cap.
- Malformed params are schema errors; unavailable/disabled backends and missing session are `ToolError`s.
- Runtime exceptions become backend output with nonzero exit. Interactive stdin is an error. Output truncation does not fail the call.
- An uncaught JavaScript error prints its message and the frames of the cell, of functions it sent to a page or worker, and of modules it imported; frames in omp's install tree outside the cell's working directory, installed `@oh-my-pi` packages and engine internals are replaced by one line counting them. Project dependencies under the cell's working directory stay visible even with a project-local omp install, including dependencies also used by omp: a shared dependency path does not identify who imported it. The error's `stack` keeps every frame, so `catch (e) { print(e.stack) }` shows them.
- Unhandled JavaScript promise rejections fail the cell while it is running. A rejection attributed to a finished cell keeps the kernel state and appears once at the start of the next cell's output, with its originating cell and error stack; bridge-call errors include the tool name or prelude action (for example, `browser.call`). The next cell shows at most ten late errors and counts any additional rejections.
- A dead retained managed kernel may be replaced and the invocation retried once by its executor.

## Notes

- One call is one cell. Use separate calls to exploit persistence and rerun only the failed step.
- State is isolated by language; resetting Python does not reset JS.
- Current schema tokens are only `py` and `js`; long language names are renderer/approval formatting aliases, not wire values.
- The former multi-cell `cells` payload, `*** Cell` parser, sniffing fallback, and constrained `eval.lark` grammar are removed.
- Every agent session, including `task`, `agent()`, workpool, and vibe subagents, owns a private eval executor id; subagents never inherit their parent's kernels or VM state.
