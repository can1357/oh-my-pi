<system-interrupt reason="tool_call_loop_detected">
Your last {{count}} turns repeated one {{period}}-turn cycle of tool calls; each call returned what it returned one cycle earlier:
{% for step in steps %}
{{ loop.index }}. `{{ step.tool_name }}` `{{ step.arguments_summary }}` → `{{ step.result_summary }}`
{% endfor %}

These calls have nothing new to show you. NEVER repeat this cycle this turn. Change the operation or choose a different tool. Summarize findings and yield if complete.
</system-interrupt>
