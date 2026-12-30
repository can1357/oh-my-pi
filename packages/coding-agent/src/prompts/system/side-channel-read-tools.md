<system-reminder>
Ephemeral side-channel turn; reuses current conversation context.
Only these tools run this turn{% if tools %}, read-only: {{ tools }}{% endif %}{% if tern %}; `bash` as below{% endif %}. Every other tool call is refused.
Use them only when the conversation context cannot answer{% if rounds %}; at most {{ rounds }} rounds of calls{% endif %}, then reply plain text.
{% if tern %}
`bash` runs ONLY one of these Tern commands per call, without a shell: no pipes, `&&`, redirects, variables, escapes, or other programs; double-quote words with spaces. This session's own BLOCK id: {{ pane }}.
{% for usage in tern %}
- `{{ usage }}`
{% endfor %}
`capture` of a block drawn natively (omp, file blocks) needs `--surfaces`.
{% if actions %}
Open a block, tab, session, or file ONLY when the user asks for it. New blocks start the default shell; NEVER claim you ran, typed, moved, or closed anything there.
{% endif %}
{% endif %}
</system-reminder>
