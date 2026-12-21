{% if aborted %}
{% if resumable %}
{{agentId}} was stopped but is still resumable — {% if ircEnabled %}message it via `write agent://{{agentId}}` to resume; {% endif %}{% if transcriptAvailable %}transcript at history://{{agentId}}{% else %}transcript unavailable{% endif %}
{% else %}
{{agentId}} was aborted — {% if transcriptAvailable %}transcript at history://{{agentId}}{% else %}transcript unavailable{% endif %}
{% endif %}
{% else %}
{% if isolated %}
{{agentId}} ran isolated and cannot be resumed or messaged — transcript at history://{{agentId}}
{% else %}
{% if resumable %}
{{agentId}} is now idle — {% if ircEnabled %}message it via `write agent://{{agentId}}` to follow up; {% endif %}transcript at history://{{agentId}}
{% else %}
{{agentId}} stopped and cannot be messaged — {% if transcriptAvailable %}transcript at history://{{agentId}}{% else %}transcript unavailable{% endif %}
{% endif %}
{% endif %}
{% endif %}
