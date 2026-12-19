```
{% if py %}
agent(prompt, *, agent?="{{spawnDefaultAgent}}", label?=None, schema?=None, schema_mode?=None, isolated?=None, apply?=None, merge?=None{% if evalTools %}, tools?=None{% endif %}{% if perCallModel %}, model?=None{% endif %}, timeout?=None) → AgentHandle
{% else %}
await agent(prompt, { agent?, label?, schema?, schemaMode?, isolated?, apply?, merge?{% if evalTools %}, tools?{% endif %}{% if perCallModel %}, model?{% endif %}, timeout? }) → AgentHandle
{% endif %}
  Spawns a background subagent and returns immediately.
  - `agent` selects a discovered agent; omit it to use `{{spawnDefaultAgent}}`.{% if spawnAllowedAgentsText %} Allowed agents: {{spawnAllowedAgentsText}}.{% endif %}
  - Handle: `.id`, `.handle` ("agent://<id>"), {% if py %}`.status`{% else %}`.status()`{% endif %}, `.done()`, `.wait(timeout?)` → final text (parsed with `schema`),
    `.send(message)`, `.cancel()`, `.output()`.
  - Unwaited results auto-deliver like async jobs.
  - `timeout` caps wall-clock seconds. Omit it to use `task.maxRuntimeMs`. Set it to 0 to disable the limit. Positive values have a 1 ms minimum.
  - After `wait()`, `.model` and `.family` report served identity when available.
{% if perCallModel %}
  - `model`: one exact `provider/model-id[@upstream][:level]` string for this call only.
    - `@upstream` pins an aggregator route and is part of the model identity.
    - Only operator-approved models; no roles, arrays, globs or partial IDs.
    - Approved: {% for role in perCallModelAdvertisement.roles %}{{ ", " if not loop.first }}{% for pattern in role.patterns %}{{ ", " if not loop.first }}`{{ pattern }}`{% endfor %} ({{ role.role }}){% endfor %}{% if perCallModelAdvertisement.roles %}; {% endif %}{% if not perCallModelAdvertisement.parentModelWithheld %}your own current model; {% endif %}the selected bundled/user agent's own configured model.
    - A listed glob approves matching exact IDs; write the exact ID, NEVER the glob.
{% if perCallModelAdvertisement.allowlist %}
    - Allowlist: {% for item in perCallModelAdvertisement.allowlist %}{{ ", " if not loop.first }}`{{ item }}`{% endfor %} (must also be approved).
{% endif %}
    - An agent's `task.agentModelOverrides` entry or user-chosen effort conflicts with it.
    - Unavailable → stop and report; NEVER substitute another.
    - Every request requires an approved model; retry fallback, context promotion and prewalk are off.
{% endif %}
  - `schema` overrides agent/session schemas.
  - `{% if py %}schema_mode{% else %}schemaMode{% endif %}`: "permissive" warns after retries, "strict" fails; omitted → session setting, else "permissive".
  - `isolated` runs it in a worktree (requires `task.isolation.enabled`).
  - `{% if py %}apply=False{% else %}apply: false{% endif %}` keeps its changes as patch/branch artifacts instead of applying them.
  - `{% if py %}merge=False{% else %}merge: false{% endif %}` forces patch mode, otherwise `task.isolation.merge` decides.
{% if evalTools %}
  - `tools`: names of tools you defined with {% if py and js %}`@tool` / `tool(fn)`{% else %}{% if py %}`@tool`{% else %}`tool(fn)`{% endif %}{% endif %} that the child may call.
    - Agents with `restrictTools: true` keep their built-in allowlist.
{% endif %}
{% if py and js %}
  - Python: call without `await`; `await agent(…)` returns the final result, not a handle (`await h` = `h.wait()`).
  - JS: Pass one trailing object: `h = await agent(prompt, { agent, label, schema, schemaMode, isolated, apply, merge{% if evalTools %}, tools{% endif %}{% if perCallModel %}, model{% endif %}, timeout })`.
    - Without `await agent(…)`, `.id`/`.handle` are undefined.
    - Every handle method returns a Promise; `.status` is `await h.status()`.
{% else %}
{% if js %}
  - Without `await agent(…)`, `.id`/`.handle` are undefined.
  - Every handle method returns a Promise.
{% endif %}
{% endif %}
{% if py %}
workpool(agent?=None, *, name?=None, context?=None{% if evalTools %}, tools?=None{% endif %}{% if perCallModel %}, model?=None{% endif %}, fresh_agents?=None) → WorkPool
{% else %}
await workpool(agent?, { name?, context?{% if evalTools %}, tools?{% endif %}{% if perCallModel %}, model?{% endif %}, freshAgents? }) → WorkPool
{% endif %}
  {% if eagerDelegation %}Default for 2+ independent items.{% else %}Keep-alive worker pool for a batch of independent items.{% endif %}
  - {% if py %}`.push(*items)` (strings) → item ids; `.status()`; `.peek()`; `.close()`.{% else %}`await` each of `.push(...items)` (strings) → item ids, `.status()`, `.peek()`, `.close()`.{% endif %}
  - {% if py %}`fresh_agents`{% else %}`freshAgents`{% endif %}: true = new agent per item, no shared context; false = reuse workers; omitted = `eval.workpool.freshAgents`.
  - Pool name = async job id; results auto-deliver.
  - The first full drain closes the pool: push the whole batch while it is active; next wave → new pool.
  - {% if waitTool %}Completely blocked? Leave `eval` and call the `wait` tool (not kernel `wait()`); {% endif %}NEVER poll.
  - `eval.workpool.freshAgents=true` uses a new agent per item.
{% if perCallModel %}
  - `model` selects each worker on its first turn; follow-ups reuse that session.
{% endif %}
{% if py and js %}
  - JS: `pool = await workpool(agent, { name, context{% if evalTools %}, tools{% endif %}{% if perCallModel %}, model{% endif %}, freshAgents })`; `await` each pool method.
{% endif %}
```

The cell `timeout` counts only the cell's own work, not waits on `agent()`/`wait()`/`tool.task(…)`, so a subagent can outlast it.

<dag>
Acyclic waves of handles:
- **Name nodes.** `h = {% if py %}agent(…)`{% if js %} (JS: `await agent(…)`){% endif %}{% else %}await agent(…)`{% endif %} returns at once; `h.handle` is `agent://<id>`.
- **Wire edges.** Put an upstream `.wait()` result or `.handle` in the downstream prompt. Bulk: `write("local://<name>.md", …)`.
- **Kernel `{% if py %}wait(hs)`{% if js %} (JS: `await wait(hs)`){% endif %}{% else %}await wait(hs)`{% endif %}** = wave barrier. Open-ended item streams → `workpool()`.
- **Isolate failure.** `{% if py %}wait(hs, raise_errors=False)`{% if js %} (JS: `await wait(hs, { raiseErrors: false })`){% endif %}{% else %}await wait(hs, { raiseErrors: false })`{% endif %} keeps a failure in its slot; only that subtree degrades.
- **Acyclic only.** Never feed an agent's handle or result back into one of its own upstream agents.
</dag>
