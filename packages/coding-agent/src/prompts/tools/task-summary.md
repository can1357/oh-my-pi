<task-result id="{{id}}" agent="{{agentName}}" status="{{status}}"{% if model %} model="{{model}}"{% endif %}{% if fallback %} fallback="true"{% endif %} duration="{{duration}}">
{% if truncated %}{% if meta %}<meta lines="{{meta.lineCount}}" size="{{meta.charSize}}" />{% endif %}{% endif %}
{% if abortReason %}
<abort-reason>{{abortReason}}</abort-reason>
{% endif %}
{% if error %}
<error>{{error}}</error>
{% endif %}
{% if resumable %}
<resume>The agent is still available with its full context; message it via `write agent://{{id}}` to continue instead of redoing the work.</resume>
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
{% if mergeSummary %}
<merge-summary>
{{mergeSummary}}
</merge-summary>
{% endif %}
</task-result>
