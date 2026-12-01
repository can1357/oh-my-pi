Search long-term memory; return raw relevance-ranked matching entries.

Use proactively before questions about past conversations, user preferences, project decisions, or topics where prior context improves accuracy. When in doubt, recall first.

`recall`: specific facts or entries.{% if not supermemory %} `reflect`: synthesized answer across many memories.{% endif %}

{% if supermemory %}
Results: full memory content with `(id: …)` for `memory_edit`; `[document chunk]` results are not editable.
`[inferred]`: inferred by Supermemory, not stated directly; weigh it below stated facts.
`read memory://<id>`: a memory's earlier/later versions, linked memories and source document; read it before editing when history matters.
{% else %}
Results: content preview. Trailing `…`: truncation (`truncated: true`; `full_length`: original size). Before any `memory_edit update`, MUST fetch full row: `read memory://<id>`.
{% endif %}
