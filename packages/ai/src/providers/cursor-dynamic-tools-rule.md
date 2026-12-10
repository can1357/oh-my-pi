Tools in the `pi-agent` dynamic namespace can be invoked directly via `CallDynamicTool` (`namespace: "pi-agent"`, `toolName`, `arguments`) using their parameter signatures below; call `GetDynamicTools` only if you need full usage docs for a tool:

{% for tool in tools %}- `{{ tool.name }}`: `{{ tool.signature }}`
{% endfor %}
