<system-reminder>
This session has {{count}} unregistered background process{{ "es" if plural }}:
{% for process in processes %}
- {% if process.jobId %}proc://{{ process.jobId }}, {% endif %}pid {{ process.pid }} ({{ process.kind }}, started {{ process.age }} ago): `{{ process.command }}`
{% endfor %}

An inherited session tag is not proof of ownership. NEVER adopt or kill another tool's self-managed daemon; report any cleanup risk instead.
Your unregistered jobs survive turns, not session end, including `nohup`. {% if servicesEnabled %}Need supervision? Adopt your own service with `o2ctl services add <name> <pid>`. {% endif %}Otherwise `wait` for a needed tracked job or stop it if no longer needed.
</system-reminder>
