{% if user %}User{% elif developer %}Developer{% elif toolName %}Tool {% if toolError %}error{% else %}result{% endif %} ({{toolName}}, {{toolCallId}}){% else %}Assistant{% endif %}: {{text}}
