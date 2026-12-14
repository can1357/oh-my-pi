{% if workPoolItems %}
Submit workpool items one per `yield` call as `{ key, data }` or `{ key, error }`:
- `key`: its 1-based number.
- `data`: the self-contained outcome/evidence value.
- `error`: a failure reason.

The result tells you which keys remain. The run ends when every key is submitted; resend a rejected key.
NEVER put several items in one `yield` call.
{% else %}
Submit subagent output: `{ data: <your output> }` for success, `{ error: "message" }` for failure.
Never both; never a bare payload outside `data`.

Omit `type` for the usual single terminal result.
Pass `type: ["<field>"]` with `data` to submit an incremental, non-terminal section that accumulates.
Sections sent after a complete result replace it, so resend the whole result as one complete object or as all its sections.
A data-less `type: "result"` finalizes the sections sent since the last complete result; it is invalid when none were, so send the result in `data`.
{% if hasOutputSchema %}
The terminal `data` MUST be the full object matching the output schema.
{% endif %}
{% endif %}
