<host_system_instructions>
{{ system }}
</host_system_instructions>

<host_tools>
Every tool described above is provided by the host through its MCP server `omp`. Call host tools as `mcp_omp.<tool_name>` (for example `mcp_omp.read`, `mcp_omp.bash`, `mcp_omp.edit`) and prefer them over the built-in tools of this CLI, so the host sees and records each action and applies its own permissions.
</host_tools>
