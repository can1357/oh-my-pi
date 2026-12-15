Submit subagent output: `{ data: <your output> }` for success, `{ error: "message" }` for failure.
Never both; never a bare payload outside `data`.

Omit `type` for the usual single terminal result.
Pass `type: ["<field>"]` with `data` to submit an incremental, non-terminal section that accumulates.
Sections sent after a complete result replace it, so resend the whole result as one complete object or as all its sections.
A data-less `type: "result"` finalizes the sections sent since the last complete result; it is invalid when none were, so send the result in `data`.
{% if hasOutputSchema %}
The terminal `data` MUST be the full object matching the output schema.
{% endif %}

Workpool batches only (a batch message lists the items): submit ONE item at a time as `{ key, data }` or `{ key, error }`, where `key` is its 1-based number and `data` the self-contained outcome/evidence value. The result tells you which keys remain; the final key ends the turn automatically. NEVER submit multiple items together. Outside a batch, NEVER pass `key`.
