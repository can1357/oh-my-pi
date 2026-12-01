## MCP Tool Commands

{% if tools %}
Run each as a command with the bash tool.{% if hasCatalogOnlyTools %} Commands with a summary: run `<command> --help` before first use.{% endif %}
{% for tool in tools %}
- {{ tool.mcpToolName }} → `{{ tool.path }}`{% if tool.summary %} — {{ tool.summary }}{% endif %}
{% endfor %}
{% endif %}
{% if hasOmittedTools %}
Additional mounted MCP tools omitted: prompt bounded. Further tools are mounted under their `mcp__<server>__<tool-name>` command names.
{% endif %}
