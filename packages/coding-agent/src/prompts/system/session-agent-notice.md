<system-notice id="session-agents">
Session agents changed. These are `agent` values for `task` and eval `agent()`/`workpool()`. Named agent definitions and spawn restrictions still take precedence. This lists only what changed; any agent not named here is unaffected.
{% if added %}
Now available (`m<N>` names are user-tagged models, use only when the user names them):
{% for item in added %}
- `{{ item.name }}`: {{ item.description }}
{% endfor %}
{% endif %}
{% if addedModels %}
Now available model agents (general-purpose, pinned to the exact `provider/model`): {% for name in addedModels %}`{{ name }}`{% if not loop.last %}, {% endif %}{% endfor %}

{% endif %}
{% if removed %}
Session agents removed (a separately configured agent with the same name is unaffected):
{% for item in removed %}
- `{{ item }}`
{% endfor %}
{% endif %}
</system-notice>
