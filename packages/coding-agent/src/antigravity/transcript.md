{% if user %}User{% elif developer %}Developer{% elif toolName %}Tool result ({{toolName}}, {{toolCallId}}){% else %}Assistant{% endif %}: {{text}}
