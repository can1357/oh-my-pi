Additional context for the same benchmark task.

{% if guided_context %}
## Guided fix (authoritative)

{{guided_context}}
{% endif %}
## Retry context

{{retry_context}}

Apply one minimal concrete edit attempt using this new information.
