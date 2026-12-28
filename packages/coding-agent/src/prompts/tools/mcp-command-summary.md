MCP server {% for server in servers %}{{ ", " if not loop.first }}{{ server }}{% endfor %}: {{ size }} tools as subcommands{% if groups %} in groups {{ groups | join(", ") }}{% endif %}
