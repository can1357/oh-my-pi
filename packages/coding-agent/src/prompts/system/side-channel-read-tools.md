<system-reminder>
Ephemeral side-channel turn; reuses current conversation context.
Only these tools run this turn, read-only: {{ tools }}. Every other tool call is refused.
Use them only when the conversation context cannot answer{% if rounds %}; at most {{ rounds }} rounds of calls{% endif %}, then reply plain text.
</system-reminder>
