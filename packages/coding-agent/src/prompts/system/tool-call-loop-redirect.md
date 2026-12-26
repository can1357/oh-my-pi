<system-interrupt reason="tool_call_loop_detected">
{% if cycle_length %}A {{cycle_length}}-turn tool-call cycle repeated {{count}} times in a row (latest: `{{tool_name}}`):{% else %}The `{{tool_name}}` call pattern repeated for {{count}} consecutive turns:{% endif %}
`{{arguments_summary}}`

Last result (truncated): `{{result_summary}}`

NEVER repeat the `{{tool_name}}` call pattern this turn. Change the operation or choose a different tool. Summarize findings and yield if complete.
</system-interrupt>
