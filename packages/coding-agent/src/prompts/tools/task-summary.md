<task-result id="{{id}}" agent="{{agentName}}" status="{{status}}"{% if model %} model="{{model}}"{% endif %}{% if fallback %} fallback="true"{% endif %} duration="{{duration}}">
{% if truncated %}{% if meta %}<meta lines="{{meta.lineCount}}" size="{{meta.charSize}}" />{% endif %}{% endif %}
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
Still running when the agent finished; now yours: results arrive as your follow-ups. Not needed? Write `proc://<id>/kill` with empty `content`.
{% for job in handedOffJobs %}
- `{{job.id}}`: {{job.label}}
{% endfor %}
</handed-off-jobs>
{% endif %}
{% if mergeSummary %}
<merge-summary>
{{mergeSummary}}
</merge-summary>
{% endif %}
</task-result>
