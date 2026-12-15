## MCP Tool Commands

{% if tools %}
Run each as a command with the bash tool.{% if hasCatalogOnlyTools %} Run the registered command, not the MCP name, including for --help: Commands with a summary: before first use run `<command> --help` where <command> is the command shown first on each line.{% endif %}
{% for tool in tools %}
- `{{ tool.path }}` (MCP name: {{ tool.mcpToolName }}){% if tool.summary %} — {{ tool.summary }}{% endif %}
{% endfor %}
{% endif %}
{% if hasOmittedTools %}
Additional mounted MCP tools omitted: prompt bounded. Further tools are mounted under their `mcp__<server>_<tool-name>` command names.
{% endif %}
