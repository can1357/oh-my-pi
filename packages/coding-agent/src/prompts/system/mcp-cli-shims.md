## MCP Commands

MCP servers run as shell commands in the bash tool: `<server> <tool> --flag value`; raw JSON args go in `-j '{…}'` or on stdin; `<server> <tool> --help` prints a tool's flags. Output is the tool's text or JSON, ready for `jq`. `omp mcp list|describe|call <server.tool>` reaches every server.
{% for server in servers %}
- `{{ server.command }}`: {{ server.tools }}
{% endfor %}
