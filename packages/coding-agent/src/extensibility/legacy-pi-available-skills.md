The following skills provide specialized instructions for specific tasks.
{% if readTool %}Use the read tool to load a skill's file when the task matches its description.{% elif bashTool %}Use bash to load a skill's file when the task matches its description.{% else %}Load a skill's file when the task matches its description.{% endif %}
When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.

<available_skills>
{% for skill in skills %}
  <skill>
    <name>{{ skill.name }}</name>
    <description>{{ skill.description }}</description>
    <location>{{ skill.location }}</location>
  </skill>
{% endfor %}
</available_skills>
