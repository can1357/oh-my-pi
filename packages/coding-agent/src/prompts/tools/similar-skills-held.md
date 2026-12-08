{% if lesson %}{{lesson}}. {% endif %}Did not create managed skill "{{name}}": these managed skills look similar.
{% for skill in similar %}
- {{ skill.name }}: {{ skill.description }}
{% endfor %}
If one covers the same procedure, read it (`skill://<name>`) and merge into it with `manage_skill` action `update`. If "{{name}}" is genuinely different, call `manage_skill` action `create` again with `distinct: true`.
