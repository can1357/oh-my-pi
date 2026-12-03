{% if mixed %}
Spawned {{count}} background agent{{ "s" if not singular }}.{{scheduleFailureSummary}}
{% else %}
{% if singleCall %}
Spawned agent `{{agentId}}` (job `{{jobId}}`).
{% else %}
Spawned {{count}} background agent{{ "s" if not singular }} using {{agentLabel}}.{{scheduleFailureSummary}}
{% endif %}
{% endif %}
{% if showListing %}{% for started_agent in started %}- `{{ started_agent.agentId }}` (job `{{ started_agent.jobId }}`)
{% endfor %}{% endif %}
{% if waveCount %}
{{waveCount}} of them share one wave (`wake: "all"`): their results deliver together once the last settles.
{% endif %}
{% if held %}
Their results will not wake you (`deliver: "idle"`): they stay until your next turn takes them along, or `wait` returns them.
{% endif %}
{% if lifecycle %}
read proc:// lists jobs/services; read proc://<id> inspects status/output without consuming delivery; write proc://<id>/kill with empty `content` cancels/stops.
Job IDs are process-local; delivered results expire shortly (~30s), unconsumed results within ~5min{% if held %} (held results stay until taken){% endif %}. Agent output/transcripts remain readable at agent://<id> / history://<id>.{% if ircEnabled %} write agent://<id> messages a live agent.{% endif %}
{% endif %}
