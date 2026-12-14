One cell per call; top-level state persists, including across compaction.{% if spawns %} Subagents have separate kernels.{% endif %}
A cell without `timeout` stops after {{timeoutDefault}}s{% if timeoutRaisable %}; pass a larger `timeout` for slow subprocesses, network calls or large scans{% endif %}.
{% if py or js or v8 %}
{% if spawns %}
{% if eagerDelegation %}
For 2+ independent items, use a named `workpool()`; results auto-deliver.
{% if waitTool %}
If blocked, leave `eval` and call `wait`.
{% endif %}
{% endif %}
{% endif %}
{% endif %}
{% if py %}
Python: plain Python subprocess, not IPython (no `get_ipython()`, `obj?`, or %matplotlib).
Magics like %pip, %load, %time and `!cmd` are rewritten to Python.
Top-level `await` works; so does `asyncio.run(…)`, but its coroutine runs on a worker thread, where main-thread-only APIs (`loop.add_signal_handler`, `signal.signal`) fail.
{% endif %}
{% if js %}JS: Bun (Bun.file, Bun.write, Bun.$); top-level `await`/`return` work.{% endif %}
{% if v8 %}
V8 Sandbox (`language: "v8"`): isolated V8 with persistent top-level state and top-level `await`/`return`; no cell approval prompt by default.{% if js or py %} Prefer `"v8"` over {% if js and py %}`"js"` and `"py"`{% else %}{% if js %}`"js"`{% else %}`"py"`{% endif %}{% endif %} whenever possible (pure JS, data transforms, tool orchestration).{% endif %}
- Available in `"v8"`: `print`/`console`/`log`/`phase`, isolate-local `env()`, `await tool.<name>(args)` (normal tool approval), `await sh(cmd, { cwd?, timeout? })` / `` await sh`…` `` (delegates to `tool.bash` with normal bash approval), `await read(…)`/`await write(…)` (direct for `local://` and safe internal URLs; delegates host paths and privileged URLs to `tool.read`/`tool.write`), `YAML.parse`/`YAML.stringify`, `JSONL.parse`/`JSONL.stringify`, orchestration (`agent`, `workpool`, `wait`, `output`, `judge`, `judgeBatch`, `completion`, `budget`; `agent`/`workpool` follow `task` approval and omit custom `tools`), enabled eval namespaces/preludes (normal prelude/tool approval), `Buffer`, `TextEncoder`/`TextDecoder` (streaming UTF-8/latin1/UTF-16), `btoa`/`atob`, `URL`/`URLSearchParams`, `Blob`/`File`/`Headers`/`FormData`, Web Streams + `CompressionStream`/`DecompressionStream` (`gzip`/`deflate`/`deflate-raw`), `crypto` (`randomUUID`/`getRandomValues`/`subtle` SHA-1/256/384/512 + HMAC), `structuredClone` (with `{ transfer }`), `queueMicrotask`, `performance.now()`, `AbortController`/`AbortSignal.any`/`EventTarget`/`DOMException`, `setTimeout`/`setInterval` (cancelled when the cell completes), `WebAssembly`, `%load`, and static/dynamic ESM `import` of pure-JS `node:path`/`node:buffer`/`node:url`/`node:events`/`node:assert`/`node:assert/strict`/`node:crypto`/`node:zlib`/`node:util`/`node:string_decoder`/`node:querystring`, `local://`, approved local JS/TS/JSON files, and pure-JS packages from project `node_modules`.
- Unavailable in `"v8"`{% if js or py %} (use {% if js and py %}`"js"` or `"py"`{% else %}{% if js %}`"js"`{% else %}`"py"`{% endif %}{% endif %} instead){% endif %}: direct host FS/network/env/processes (`Bun.*`, `fs`, `fetch`), package installs (`%bun add`, `%pip`), other Node/Bun built-ins (`node:*` except `path`/`buffer`/`url`/`events`/`assert`/`crypto`/`zlib`/`util`/`string_decoder`/`querystring`, `bun`), native addons, CommonJS `require`, remote imports, and eval-defined custom tools.
- Limits in `"v8"`: bounded isolate heap (`eval.v8MaxHeapMb`, default 256 MB), 4 MB direct `read`/`write` per call (32 MB / 128 files session `local://` write quota), 64 files / 2 MB per npm bundle, 1,024 model calls per cell (4,096 per session), and `timeout: 0` clamps to the ceiling.
{% endif %}
On error, retry only the failed step; earlier steps may have taken effect.
Printing an image{% if py %} or figure{% endif %} attaches it.

<prelude>
{% if py or js %}
{% if py and js %}
Python helpers take kwargs; JS helpers take the same parameters (camelCase) as positional args or ONE trailing options object.
`await` marks async helpers; the rest are sync.
```
print(value, ...)  log(message)  phase(title)  env(key?, value?)
read(path, offset?, limit?)  write(path, content)  output(*ids, format?, query?, offset?, limit?); JS: await read(…)  await write(…)  await output(…)
wait(handles, timeout?=None, raise_errors?=True); JS: await wait(…) — agent/completion barrier, ordered results; raise_errors=False retains failures
await tool.<name>(args) — session tool; `args` is its parameter object
sh(command, timeout?); JS: await sh(…) or await sh`cmd ${arg}` — embedded bash engine, runs to completion (never backgrounded)
  returns stdout+stderr; non-zero exit raises ShellError (.exit_code/.exitCode, .output)
  JS interpolations are shell-quoted; each call starts in the session cwd
```
{% else %}
`await` marks async helpers; the rest are sync.
{% if py %}
Python (kwargs):
```py
print(value, ...)  log(message)  phase(title)  env(key?, value?)
read(path, offset?, limit?)  write(path, content)  output(*ids, format?, query?, offset?, limit?)
wait(handles, timeout?=None, raise_errors?=True) — agent/completion barrier, ordered results; `raise_errors=False` retains failures.
await tool.<name>(args) — session tool; `args` is its parameter object
sh(command, timeout?) — embedded bash engine, runs to completion (never backgrounded)
  returns stdout+stderr; non-zero exit raises ShellError (`.exit_code`, `.output`); each call starts in the session cwd
```
{% endif %}
{% if js %}
JS (positional args or ONE trailing options object):
```js
print(value, ...)  log(message)  phase(title)  env(key?, value?)
await read(path, offset?, limit?)  await write(path, content)  await output(...ids, { format?, query?, offset?, limit? })
await wait(handles, { timeout?, raiseErrors? }) — agent/completion barrier, ordered results; `raiseErrors: false` retains failures.
await tool.<name>(args) — session tool; `args` is its parameter object
await sh(command, { timeout? })  await sh`cmd ${arg}` — embedded bash engine, runs to completion (never backgrounded)
  resolves to stdout+stderr; non-zero exit throws ShellError (`.exitCode`, `.output`)
  interpolations are shell-quoted; each call starts in the session cwd
```
{% endif %}
{% endif %}
{% else %}
{% if v8 %}
V8 Sandbox (positional args or ONE trailing options object; `await` marks async helpers):
```v8
print(value, ...)  log(message)  phase(title)  env(key?, value?)  // env() is isolate-local
YAML.parse(text) / YAML.stringify(val)  JSONL.parse(text) / JSONL.stringify(arr)
await read(path, offset?, limit?)  // direct for safe internal URLs; delegates host paths/privileged URLs to tool.read
await write(path, content)         // direct for local://, out://; delegates host paths/privileged URLs to tool.write
await output(...ids, { format?, query?, offset?, limit? })
await wait(handles, { timeout?, raiseErrors? })  // agent/completion barrier; raiseErrors: false retains failures
await sh(cmd, { cwd?, timeout? }) / await sh`…`  // delegates to tool.bash (normal bash approval)
await tool.<name>(args)            // session tool (normal tool approval)
```
{% endif %}
{% endif %}
{% if toolNames %}Session tool names: {% for toolName in toolNames sep ", " %}{{ toolName }}{% endfor %}.{% endif %}
</prelude>

{% if py or js or v8 %}
{% if inlineTopics %}
{% slot inlineTopics %}
{% else %}
<namespaces>
More globals; `read` the linked docs before first use:
- `judge`, {% if py %}{% if js or v8 %}`judge_batch` (Py) / `judgeBatch` (JS/V8){% else %}`judge_batch`{% endif %}{% else %}`judgeBatch`{% endif %}, `completion`: classification, bulk judgment, model calls → help://eval/judge
- `%load`{% if py %}, `%pip`{% endif %}{% if js %}, `%bun add`{% endif %}, `budget`{% if evalTools %}, `@tool`/`tool(fn)`{% if v8 %} (py/js only){% endif %}{% endif %}: setup, installs, utilities → help://eval/helpers
{% if spawns %}
- `agent`, `workpool`: background subagents, DAG waves → help://eval/agents
{% endif %}
{% for prelude in preludes %}
- `{{ prelude.name }}`{% if prelude.summary %}: {{ prelude.summary }}{% endif %} → help://eval/{{ prelude.name }}
{% endfor %}
{% if firstCallPreludes %}
No `read` needed before first use; the guide follows the first call's result (full reference linked):
{% for firstCallPrelude in firstCallPreludes %}
- `{{ firstCallPrelude.name }}`{% if firstCallPrelude.summary %}: {{ firstCallPrelude.summary }}{% endif %} → `help://eval/{{ firstCallPrelude.name }}`
{% endfor %}
{% endif %}
</namespaces>
{% endif %}
{% endif %}

<critical>
NEVER repeat successful setup. Kernel-loss notice means reload setup.
{% if v8 %}{% if js or py %}
Prefer `language: "v8"` over {% if js and py %}`"js"` and `"py"`{% else %}{% if js %}`"js"`{% else %}`"py"`{% endif %}{% endif %} unless you need direct host FS/network/process APIs ({% if js %}`Bun.*`, {% endif %}`fs`, `fetch`), package installs or unsupported `node:*` built-ins, or custom eval tools.
{% endif %}{% endif %}
</critical>

{% if timedPromotion %}
Long cells may auto-background and deliver later; the kernel stays busy.
{% if v8 and not py and not js %}
`timeout: 0` clamps to the cell timeout ceiling, not disabling the foreground wait.
{% else %}
`timeout: 0` disables the cell deadline{% if v8 %} on `"py"`/`"js"` (on `"v8"` it clamps to the ceiling){% endif %}, not the foreground wait.
{% endif %}
{% endif %}
