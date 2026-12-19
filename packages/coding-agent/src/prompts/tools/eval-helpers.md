{% if hasLoad or py or js %}
<setup>
{% if hasLoad %}
Reusable setup: write a script, run `%load <path>` in a standalone `code` cell.
- Quoted paths and `local://` work; source is not echoed.
- Definitions persist; edited files require another `%load`.
{% endif %}
{% if py %}
Missing Python dependency: `%pip install <distribution>` (e.g. `PIL` comes from `pillow`).
{% endif %}
{% if js %}
Missing JS dependency: `%bun add <pkg>` installs into a managed per-project environment; `%environment project` selects project dependencies.
{% if not autoProvision %}
Automatic provisioning disabled: use an existing environment or `%environment project`.
{% endif %}
{% endif %}
Percent commands are standalone cells.{% if py or js %} Install preserves kernel state; retry only the failed step.{% endif %}
</setup>
{% endif %}
```
budget →
{% if hasPyFlavor %}
  budget.total, budget.spent(), budget.remaining()
{% endif %}
{% if hasJsFlavor %}
  {% if hasPyFlavor %}JS: {% endif %}await budget.total(), await budget.spent(), await budget.remaining()
{% endif %}
  Ceiling +Nk advisory; +Nk! hard.
{% if evalTools and (py or js) %}
{% if py %}
@tool / tool(fn, name=None, description=None)
{% endif %}
{% if js %}
{% if py %}JS: {% endif %}tool(fn, { name?, description?, parameters? })
{% endif %}
  → kernel-hosted tool{% if py %} (schema inferred from type hints){% endif %}.
  Pass its name in task item `tools`{% if spawns %}, `agent(tools=…)`, or `workpool(tools=…)`{% endif %}; `tool.defined()`, `tool.undefine(name)`.
{% endif %}
```
