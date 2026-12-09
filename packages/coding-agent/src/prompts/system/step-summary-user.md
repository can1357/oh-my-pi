{% if request %}
Request: {{ request }}
{% endif %}
{% if earlier %}
Earlier steps: {{ earlier | join("; ") }}
{% endif %}
{% if thinking %}
Thinking: {{ thinking }}
{% endif %}
{% if said %}
Said: {{ said }}
{% endif %}
{% for call in calls %}
Call {{ call.n }}: {{ call.name }}{% if call.intent %}, for: {{ call.intent }}{% endif %} {{ call.args }}
{% if call.missing %}
Result {{ call.n }}: (none)
{% else %}
Result {{ call.n }}{% if call.isError %} (error){% endif %}: {{ call.result | default("(empty)") }}
{% endif %}
{% endfor %}
