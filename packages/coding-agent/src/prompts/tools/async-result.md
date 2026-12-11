<system-notice>
{% if multiple %}{{ jobs | length }} background jobs have completed. Resume your work using the results below.

{% else %}Background job {{ jobs[0].jobId }}{% if jobs[0].namedByCommand %} ({{ jobs[0].headerLabel }}){% endif %} has completed.
Resume your work using the result below.
{% endif %}{% for job in jobs %}{% if multiple %}── Job {{ job.jobId }}{% if job.headerLabel %} ({{ job.headerLabel }}){% endif %} ──
{% endif %}{{ job.result }}{% if job.showAgentUrl %}

Agent: agent://{{ job.agentUrlId }}, history://{{ job.agentUrlId }}{% endif %}{% if job.showHistoryUrl %}

Agent: history://{{ job.agentUrlId }}{% endif %}{% if job.schemaStatus %}

Structured output: {{ job.schemaStatusLabel }}{% if job.schemaError %}: {{ job.schemaError }}{% endif %}{% if job.hasStructuredData %}
- full payload at agent://{{ job.agentUrlId }}, fields via agent://{{ job.agentUrlId }}/<field>[/<index>/…]{% endif %}{% if not job.schemaValid %}{% if job.structuredJson %}
- preview:
```json
{{ job.structuredJson }}
```{% endif %}{% endif %}{% endif %}

{% endfor %}
</system-notice>
