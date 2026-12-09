{% if lesson %}{{lesson}}. {% endif %}Did not create managed skill "{{name}}": these managed skills look similar.
{% for skill in similar %}
- {{ skill.name }}: {{ skill.description }}
{% endfor %}
{% if lesson %}
If one covers the same procedure, read it (`skill://<name>`) and merge into it: call `learn` again with the same `memory` and `skill.action` `update`. If "{{name}}" is genuinely different, call `learn` again with the same `memory` and `skill.distinct: true`. The repeated lesson is not stored a second time.
{% else %}
If one covers the same procedure, read it (`skill://<name>`) and merge into it with `manage_skill` action `update`. If "{{name}}" is genuinely different, call `manage_skill` action `create` again with `distinct: true`.
{% endif %}
