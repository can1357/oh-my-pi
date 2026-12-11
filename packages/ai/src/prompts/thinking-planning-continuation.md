<system-interrupt reason="reasoning_without_tool_calls">
Your reasoning was cut off after {{count}} consecutive planning headers with no tool call.{% if progress %} Your reasoning so far is above.{% endif %} Planning alone changes nothing; no tool has run.

Act now; stop planning:
- Next step needs a tool → call it in the normal tool-calling format. NEVER describe the call in prose or reasoning.
- Pick the smallest concrete next step.
- No tool needed, or tools forbidden → give the answer now.
</system-interrupt>
