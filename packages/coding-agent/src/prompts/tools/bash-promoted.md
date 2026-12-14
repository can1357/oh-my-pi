Background jobs from this command:
{% for job in jobs %}- `proc://{{job.id}}` — {{job.label}}{% if job.pid %} (pid {{job.pid}}){% endif %}; {{job.deadlineText}}{% if job.streams %}; output: `proc://{{job.id}}/streams`{% endif %}
{% endfor %}Need an outcome? Use `wait`; NEVER poll by name. Quick unattended successes stay available in `proc://`.
{% if interactive %}Unregistered jobs, including `nohup`, end with the session.{% else %}These jobs do not keep your final answer open.{% endif %}
