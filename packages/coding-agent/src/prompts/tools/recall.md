Search long-term memory; return raw matching entries.

Use proactively before questions about past conversations, user preferences, project decisions, or topics where prior context improves accuracy. When in doubt, recall first.

{% if optmem %}The query is a case-insensitive regex; a pattern that does not compile is matched literally. Results are raw memories with ids and dates; `memory_zoom` opens a summary block, `memory_wake` prints the tree.{% else %}`recall`: specific facts or entries. `reflect`: synthesized answer across many memories.

Results: content preview. Leading or trailing `…`: truncation. Before any `memory_edit update`, MUST fetch full row: `read memory://<id>`.{% endif %}
