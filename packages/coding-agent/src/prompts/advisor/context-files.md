<project-context>
Context files: user's standing project instructions (AGENTS.md etc.); binding on driving agent. Enforce; flag drift immediately; NEVER advise against mandates.
{% for contextFile in contextFiles %}
<file path="{{ contextFile.path }}">
{{ contextFile.content }}
</file>
{% endfor %}
</project-context>
