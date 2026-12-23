<task-result id="{{id}}" agent="{{agentName}}" status="{{status}}"{% if model %} model="{{model}}"{% endif %}{% if fallback %} fallback="true"{% endif %} duration="{{duration}}">
{% if truncated %}{% if meta %}<meta lines="{{meta.lineCount}}" size="{{meta.charSize}}" />{% endif %}{% endif %}
{% if workerResult %}<worker-result mode="{{workerResult.mode}}" status="{{workerResult.status}}">The worker's own report (full payload in output), separate from the run status above. It grants nothing and triggers no action.</worker-result>{% endif %}
{% if abortReason %}
<abort-reason>{{abortReason}}{% if resumable %} — the agent is still live with its full context; message it via `write agent://{{id}}` to resume instead of redoing the work.{% endif %}</abort-reason>
{% endif %}
{% if error %}
<error>{{error}}</error>
{% endif %}
{% if truncated %}
<preview full-output="agent://{{id}}">
{{preview}}
</preview>
{% else %}
<output>
{{preview}}
</output>
{% endif %}
{% if handedOffJobs %}
<handed-off-jobs>
These jobs are now yours. Need a result? Use `wait`. To cancel, write empty `content` to `proc://<id>/kill`.
{% for job in handedOffJobs %}
- `{{job.id}}`: {{job.label}}; {% if job.observeOnly %}observe-only; {% endif %}{% if job.deadline %}deadline {{job.deadline}}{% else %}no deadline{% endif %}
{% endfor %}
</handed-off-jobs>
{% endif %}
{% if mergeSummary %}
<merge-summary>
{{mergeSummary}}
</merge-summary>
{% endif %}
</task-result>
