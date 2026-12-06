<system-reminder>
Your bash calls left {{count}} process{{ "es" if plural }} running:
{% for process in processes %}
- pid {{ process.pid }} ({{ process.kind }}, started {{ process.age }} ago): `{{ process.command }}`
{% endfor %}

An inherited session tag is not proof of ownership. NEVER adopt or kill another tool's self-managed daemon; report any cleanup risk instead.
For jobs you intentionally backgrounded: {% if servicesEnabled %}use `o2ctl services add <name> <pid>` if they need supervision; {% endif %}stop them if no longer needed.
{% if hasAmpersand %}
`&` processes not registered as a service are killed when this session ends.
{% endif %}
{% if hasNohup %}
`nohup` processes already survive session cleanup; they do not need registration to stay alive.
{% endif %}
</system-reminder>
