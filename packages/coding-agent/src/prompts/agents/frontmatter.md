---

name: {{ name | tojson }}
description: {{ description | tojson }}
{% if spawns %}
spawns: {{ spawns | tojson }}
{% endif %}
{% if model %}
model: {{ model | tojson }}
{% endif %}
{% if thinkingLevel %}
thinking-level: {{ thinkingLevel | tojson }}
{% endif %}
{% if systemPreset %}
systemPreset: {{ systemPreset | tojson }}
{% endif %}
{% if blocking %}
blocking: true
{% endif %}
{% if prewalk %}
prewalk: {{ prewalk | tojson }}
{% endif %}
{% if advisor %}
advisor: {{ advisor | tojson }}
{% endif %}
{% if autoloadSkills %}
autoloadSkills: {{ autoloadSkills | tojson }}
{% endif %}
---
{{body}}
