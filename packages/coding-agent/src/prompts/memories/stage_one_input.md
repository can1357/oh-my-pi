thread_id: {{thread_id}}

{% if dialogue %}
Conversation (JSON): what the user and the assistant said; tool calls, tool output and reasoning are omitted.
{% else %}
Persistable response items (JSON):
{% endif %}
{{response_items_json}}

You MUST extract durable memory now.
