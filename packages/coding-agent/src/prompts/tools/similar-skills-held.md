{% if lesson %}{{lesson}}. {% endif %}Did not create managed skill "{{name}}": these managed skills look similar.
{% for skill in similar %}
- {{ skill.name }}: {{ skill.description }}
{% endfor %}
Prefer one broad skill over several narrow ones: if "{{name}}" and one or more listed skills are parts of one workflow, merge them all into the best fit, widen its description to cover them, then delete the absorbed managed skills (`manage_skill` action `delete`, when available).
{% if lesson %}
If one covers the same procedure, read it (`skill://<name>`) and merge into it: call `learn` again with the same `memory` and `skill.action` `update`. If "{{name}}" is genuinely different, call `learn` again with the same `memory` and `skill.distinct: true`. The repeated lesson is not stored a second time.
{% else %}
If one covers the same procedure, read it (`skill://<name>`) and merge into it with `manage_skill` action `update`. If "{{name}}" is genuinely different, call `manage_skill` action `create` again with `distinct: true`.
{% endif %}
