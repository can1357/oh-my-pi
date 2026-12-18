{% if activeModel %}
Your model: {{ activeModel }}
{% endif %}
Agents (agent: model it runs on now):
{% for agent in agents %}
  {{ agent.name }}{% if agent.source != "bundled" %} [{{ agent.source }}]{% endif %}: {% if agent.unavailableReason and agent.pinnedModel %}{{ agent.pinnedModel }} (pinned; unavailable: {{ agent.unavailableReason }}, spawn fails){% elif agent.unavailableReason %}no model ({% if agent.modelRole %}{{ agent.modelRole }}; {% endif %}unavailable: {{ agent.unavailableReason }}, spawn fails){% else %}{{ agent.model | default("your model") }}{% if agent.modelRole %} ({{ agent.modelRole }}{% if agent.unavailable %} has no usable model{% endif %}){% elif agent.unavailable %} (its configured model is unavailable){% endif %}{% endif %}
{% endfor %}
{% if not agents %}
  (none)
{% endif %}
Model roles (@role: model it resolves to):
{% for role in roles %}
{% if role.model %}
  @{{ role.role }}: {{ role.model }} ({{ "configured" if role.configured else "default" }})
{% endif %}
{% endfor %}
{% if followRoles %}
  {% for role in followRoles %}{{ ", " if not loop.first }}@{{ role }}{% endfor %}: your model
{% endif %}
Per-call model: task {{ "on" if perCallModel.task else "off" }}, eval {{ "on" if perCallModel.eval else "off" }} (task.perCallModel: {{ perCallModel.setting }})
{% if perCallModel.task or perCallModel.eval %}
Approved per-call `model` values:
{% if noPerCallAgents %}
{% if agents %}
  (none: no listed agent accepts a per-call `model`; each has a `task.agentModelOverrides` entry or is pinned by the user's `^model:level` tag)
{% else %}
  (none: no agent can be spawned now)
{% endif %}
{% endif %}
{% for grant in approved %}
{% for pattern in grant.patterns %}
  {{ pattern }} (@{{ grant.role }}{% if unavailable[pattern] %}; unavailable: {{ unavailable[pattern] }}{% elif notes[pattern] %}; {{ notes[pattern] }}{% endif %})
{% endfor %}
{% endfor %}
{% if parentModel %}
  {{ parentModel }} (your model{% if unavailable[parentModel] %}; unavailable: {{ unavailable[parentModel] }}{% elif notes[parentModel] %}; {{ notes[parentModel] }}{% endif %})
{% endif %}
{% for grant in agentGrants %}
{% for pattern in grant.patterns %}
  {{ pattern }} ({{ grant.agent }}'s own model; only when spawning {{ grant.agent }}{% if unavailable[pattern] %}; unavailable: {{ unavailable[pattern] }}{% elif notes[pattern] %}; {{ notes[pattern] }}{% endif %})
{% endfor %}
{% endfor %}
{% if allowlist %}
Allowlist (task.perCallModelAllow): {{ allowlist | join(", ") }}
{% endif %}
{% else %}
An operator enables it with `task.perCallModel: on` (or `eval` for eval calls only) in the user config (~/.omp/agent/config.yml); project settings cannot.
{% endif %}
{% if modelFacts %}
Model facts:
{% for model in modelFacts %}
  {{ model.identity }}: {% for fact in model.facts %}{{ ", " if not loop.first }}{% if fact.kind == "intelligence" %}intelligence {{ fact.value }}{% elif fact.kind == "tps" %}~{{ fact.value }} tok/s{% elif fact.kind == "price" %}${{ fact.input }}/${{ fact.output }} per 1M in/out{% else %}{{ fact.value }} context{% endif %}{% endfor %}
{% endfor %}
{% endif %}
