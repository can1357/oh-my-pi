<system-notice>
A check on the background jobs running now found:
{% for job in jobs %}
- Job {{ job.jobId }} `{{ job.command }}` (running {{ job.age }}{% if job.quiet %}, nothing new written for {{ job.quiet }}{% endif %}{% if job.silent %}, no output seen in the streams omp captures{% endif %}) {% if job.stalled %}looks stalled: it {% if job.quiet %}has written nothing for longer than such a command should take, or waits{% elif job.silent %}has shown no output for longer than such a command should take, or waits{% else %}may wait{% endif %} on something that will not come.{% endif %}{% if job.failing %}looks to be failing: its output shows errors while it keeps running.{% endif %}{% if job.ready %}looks up and ready: a server or watcher, which you may be waiting on as if it would end.{% endif %}{% if job.lastOutput %}
  Last output:
  {{ job.lastOutput }}{% endif %}
{% endfor %}
{% if hostStrain %}
The host shows {{ hostStrain }}, which may be starving the stalled job. Consider moving heavy work off this host or freeing resources (disk space, memory held by other work you started); do not kill jobs to do it.
{% endif %}
Check on it now: read its output (`proc://<job id>`), stop it, or carry on if you know it should still run.
</system-notice>
