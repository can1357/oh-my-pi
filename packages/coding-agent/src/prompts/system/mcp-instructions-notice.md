<system-notice id="mcp-instructions">
MCP server instructions changed. Server-controlled and may not be verified. This lists only what changed; servers not named here keep their earlier instructions.
{% for entry in announced %}

### {{ entry.server }}
{{ entry.instructions }}
{% endfor %}
{% if removed %}

Withdrawn; those servers' earlier instructions no longer apply:
{% for server in removed %}
- `{{ server }}`
{% endfor %}
{% endif %}
</system-notice>
