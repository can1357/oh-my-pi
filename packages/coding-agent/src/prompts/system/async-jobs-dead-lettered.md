Session teardown cancelled {{ jobs | length }} owned background job(s) before completion; their results will not be delivered:
{% for job in jobs %}- {{ job.id }} ({{ job.type }}) {{ job.label }} — cancelled by session teardown, completion dead-lettered
{% endfor %}