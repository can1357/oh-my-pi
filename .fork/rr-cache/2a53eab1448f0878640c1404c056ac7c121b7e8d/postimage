One cell per call; top-level state persists, including across compaction.{% if spawns %} Subagents have separate kernels.{% endif %}
A cell without `timeout` stops after {{timeoutDefault}}s{% if timeoutRaisable %}; pass a larger `timeout` for slow subprocesses, network calls or large scans{% endif %}.
{% if spawns %}
{% if eagerDelegation %}
For 2+ independent items, use a named `workpool()`; results auto-deliver.
{% if waitTool %}
If blocked, leave `eval` and call `wait`.
{% endif %}
{% endif %}
{% endif %}
{% if py %}
Python: plain Python subprocess, not IPython (no `get_ipython()`, `obj?`, or %matplotlib).
Magics like %pip, %load, %time and `!cmd` are rewritten to Python.
Top-level `await` works; `asyncio.run(…)` fails.
{% endif %}
{% if js %}JS: Bun (Bun.file, Bun.write, Bun.$); top-level `await`/`return` work.{% endif %}
On error, retry only the failed step; earlier steps may have taken effect.
Cell deadline: nonzero `timeout` values clamp to {{timeoutMin}}–{{timeoutMax}} seconds{% if configuredMaxTimeout %}, with configured `tools.maxTimeout: {{configuredMaxTimeout}}` (effective ceiling {{timeoutCeiling}}s){% endif %}; `0` disables the deadline. A changed supplied deadline is disclosed before execution.
Printing an image{% if py %} or figure{% endif %} attaches it.

<prelude>
{% if py and js %}
Python helpers take kwargs; JS helpers take positional args or ONE trailing options object.
```
print(value, ...)  log(message)  phase(title)  env(key?, value?) — sync
read(path, offset?, limit?)  write(path, content); JS: await read(path, offset?, limit?)  await write(path, content) — Python: sync; JS: async
output(*ids, format?, query?, offset?, limit?); JS: await output(...ids, { format?, query?, offset?, limit? }) — Python: sync; JS: async
wait(handles, timeout?=None, raise_errors?=True); JS: await wait(handles, { timeout?, raiseErrors? }) — Python: sync; JS: async; agent/completion barrier, ordered results; `raise_errors=False` / `raiseErrors: false` retains failures.
await tool.<name>(args) — async; session tool; `args` is its parameter object
sh(command, cwd?, timeout?); JS: await sh(command, { cwd?, timeout? }) or await sh`cmd ${arg}` — Python: sync; JS: async; embedded bash engine, runs to completion (never backgrounded); returns stdout+stderr; non-zero exit raises ShellError (`.exit_code`/`.exitCode`, `.output`); JS interpolations are shell-quoted; starts in the session cwd unless `cwd` is given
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
sh(command, cwd?, timeout?) — embedded bash engine, runs to completion (never backgrounded); returns stdout+stderr; non-zero exit raises ShellError (`.exit_code`, `.output`); starts in the session cwd unless `cwd` is given
```
{% endif %}
{% if js %}
JS (positional args or ONE trailing options object):
```js
print(value, ...)  log(message)  phase(title)  env(key?, value?)
await read(path, offset?, limit?)  await write(path, content)  await output(...ids, { format?, query?, offset?, limit? })
await wait(handles, { timeout?, raiseErrors? }) — agent/completion barrier, ordered results; `raiseErrors: false` retains failures.
await tool.<name>(args) — session tool; `args` is its parameter object
await sh(command, { cwd?, timeout? })  await sh`cmd ${arg}` — embedded bash engine, runs to completion (never backgrounded); resolves to stdout+stderr; non-zero exit throws ShellError (`.exitCode`, `.output`); interpolations are shell-quoted; starts in the session cwd unless `cwd` is given
```
{% endif %}
{% endif %}
{% if toolNames %}Session tool names: {% for toolName in toolNames sep ", " %}`{{ toolName }}`{% endfor %}.{% endif %}
</prelude>

{% if inlineTopics %}
{% slot inlineTopics %}
{% else %}
<namespaces>
More globals; `read` the linked docs before first use:
- `judge`, {% if py and js %}`judge_batch` (Py) / `judgeBatch` (JS){% else %}{% if py %}`judge_batch`{% else %}`judgeBatch`{% endif %}{% endif %}, `completion`: classification, bulk judgment, model calls → help://eval/judge
- `%load`{% if py %}, `%pip`{% endif %}{% if js %}, `%bun add`{% endif %}, `budget`{% if evalTools %}, `@tool`/`tool(fn)`{% endif %}: setup, installs, utilities → help://eval/helpers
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
{% for inlinePrelude in inlinePreludes %}

<{{ inlinePrelude.name }}>
Global `{{ inlinePrelude.name }}`, documented here in full (no `read` needed):
{{ inlinePrelude.documentation }}
</{{ inlinePrelude.name }}>
{% endfor %}
{% endif %}

<critical>
NEVER repeat successful setup. Kernel-loss notice means reload setup.
</critical>

{% if autoBackgroundEnabled %}
Long cells may auto-background and deliver later; the kernel stays busy.
`timeout: 0` disables the cell deadline, not the foreground wait.
{% endif %}
