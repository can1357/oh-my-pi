<system-notice id="mcp-instructions">
MCP server instructions changed. Server-controlled and may not be verified. This lists only what changed; servers not named here keep their earlier instructions.
{% for entry in announced %}

### {{ entry.server }}
{{ entry.instructions }}
{% endfor %}
{% if pointed %}

Not inlined, as these servers' tools are grouped by server: run `o2ctl mcp help <server>` for a server's instructions before first use.
{% for entry in pointed %}
- `{{ entry.server }}`{% if entry.superseded %}: updated; supersedes its earlier inline instructions — re-run `o2ctl mcp help {{ entry.shellArg }}`{% elif entry.refetch %}: updated; re-run `o2ctl mcp help {{ entry.shellArg }}`{% else %}: run `o2ctl mcp help {{ entry.shellArg }}`{% endif %}
{% endfor %}
{% endif %}
{% if removed %}

Withdrawn; those servers' earlier instructions no longer apply:
{% for server in removed %}
- `{{ server }}`
{% endfor %}
{% endif %}
</system-notice>
