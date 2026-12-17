{% if activeModel %}
Your model: {{ activeModel }}
{% endif %}
Agents (agent: model it runs on now):
{% for agent in agents %}
  {{ agent.name }}{% if agent.source != "bundled" %} [{{ agent.source }}]{% endif %}: {{ agent.model | default("your model") }}{% if agent.modelRole %} ({{ agent.modelRole }}{% if agent.unavailable %} unavailable{% endif %}){% elif agent.unavailable %} (configured model unavailable){% endif %}
{% endfor %}
{% if not agents %}
  (none)
{% endif %}
Model roles (@role: model it resolves to):
{% for role in roles %}
{% if role.model %}
  @{{ role.role }}: {{ role.model }} ({{ "configured" if role.configured else "built-in default" }})
{% endif %}
{% endfor %}
{% if followRoles %}
  {% for role in followRoles %}{{ ", " if not loop.first }}@{{ role }}{% endfor %}: your model
{% endif %}
Per-call model: task {{ "on" if perCallModel.task else "off" }}, eval {{ "on" if perCallModel.eval else "off" }} (task.perCallModel: {{ perCallModel.setting }})
{% if perCallModel.task or perCallModel.eval %}
Approved per-call `model` values:
{% for grant in approved %}
{% for pattern in grant.patterns %}
  {{ pattern }} (@{{ grant.role }})
{% endfor %}
{% endfor %}
{% if parentModel %}
  {{ parentModel }} (your model)
{% endif %}
  the selected bundled or user agent's own model
{% if allowlist %}
Allowlist (task.perCallModelAllow): {{ allowlist | join(", ") }}
{% endif %}
{% else %}
An operator enables it with `task.perCallModel: on` (or `eval`) in the user config (~/.omp/agent/config.yml); project settings cannot.
{% endif %}
