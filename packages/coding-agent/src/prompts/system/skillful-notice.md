The available skills were omitted from the system prompt but are listed here for this session. When a task matches one of them, you MUST read `skill://<name>` before proceeding.
<skills>
{% for skill in skills %}
- {{ skill.name }}: {{ skill.description }}
{% endfor %}
</skills>
