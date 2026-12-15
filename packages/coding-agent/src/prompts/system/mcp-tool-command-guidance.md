## MCP Tool Commands

{% if tools %}
Run each with the bash tool by its command name; the MCP tool name in parentheses is not a command.{% if hasCatalogOnlyTools %} Commands with a summary: run `<command> --help` before first use.{% endif %}
{% for tool in tools %}
- `{{ tool.path }}` (MCP tool {{ tool.mcpToolName }}){% if tool.summary %} — {{ tool.summary }}{% endif %}
{% endfor %}
{% endif %}
{% if hasOmittedTools %}
Additional mounted MCP tools omitted here: prompt bounded. They are listed under their `mcp__…` command names with the other tool commands.
{% endif %}
