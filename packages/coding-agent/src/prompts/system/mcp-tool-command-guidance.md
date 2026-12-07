## MCP Tool Commands

{% if collapsed %}
MCP tools are mounted as bash commands, grouped by server to keep the prompt compact.
Run `o2ctl mcp tools <server>` to list a server's commands, and `o2ctl mcp tools <server> <tool>` or `<command> --help` for usage before first use.
These servers' instructions are not inlined: run `o2ctl mcp help <server>` for a server's details and instructions before first use.
{% for server in collapsedServers %}
- `{{ server.serverName }}`: {{ server.toolCount }} {% if server.toolCount == 1 %}tool{% else %}tools{% endif %}{% if server.sampleTools %} (e.g. {% for sample in server.sampleTools sep ", " %}`{{ sample }}`{% endfor %}){% endif %}
{% endfor %}
{% if omittedServerCount %}
{{ omittedServerCount }} more MCP {% if omittedServerCount == 1 %}server{% else %}servers{% endif %} omitted: prompt bounded. Run `o2ctl mcp list` to list every server.
{% endif %}
{% endif %}
{% if tools %}
Run each as a command with the bash tool.{% if hasCatalogOnlyTools %} Commands with a summary: run `<command> --help` before first use.{% endif %}
{% for tool in tools %}
- {{ tool.mcpToolName }} → `{{ tool.path }}`{% if tool.summary %} — {{ tool.summary }}{% endif %}
{% endfor %}
{% endif %}
{% if hasOmittedTools %}
Additional mounted MCP tools omitted: prompt bounded. Further tools are mounted under their `mcp__<server>__<tool-name>` command names.
{% endif %}
