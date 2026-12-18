<vibe-turn session="{{id}}" cli="{{cli}}" turn="{{turn}}" status="{{status}}" duration="{{duration}}"{% if model %} model="{{model}}"{% endif %}>
<activity tool-calls="{{toolCount}}" requests="{{requests}}">
{% for entry in trace %}
- {{ entry }}
{% endfor %}
{% if traceOverflow %}
- … {{traceOverflow}} earlier tool call(s) not shown
{% endif %}
</activity>
<response{% if responseTruncated %} truncated="true" full-output="agent://{{id}}"{% endif %}>
{{response}}
</response>
{% if error %}
<error>{{error}}</error>
{% endif %}
{% if alive %}
Session `{{id}}` is idle and retains this conversation — continue it with vibe_send. Transcript: history://{{id}}
{% endif %}
</vibe-turn>
