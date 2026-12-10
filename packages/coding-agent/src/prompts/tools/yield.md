{% if workPoolItems %}
Submit ONE workpool item at a time as `{ key, data }` or `{ key, error }`:
- `key`: its 1-based number.
- `data`: the self-contained outcome/evidence value.
- `error`: a failure reason.

The result tells you which keys remain. The final key ends the turn automatically.
NEVER submit multiple items together.
{% else %}
Submit subagent output: `{ data: <your output> }` for success, `{ error: "message" }` for failure.
Never both; never a bare payload outside `data`.

Omit `type` for the usual single terminal result.
Pass `type: ["<field>"]` with `data` to submit an incremental, non-terminal section that accumulates.
Sections sent after a complete result replace it: resend the whole result: one complete object, or all its sections again.
A data-less `type: "result"` finalizes the sections sent since the last complete result; it is invalid when none were, so resend the result in `data`.
{% if hasOutputSchema %}
The terminal `data` MUST be the full object matching the output schema.
{% endif %}
{% endif %}
