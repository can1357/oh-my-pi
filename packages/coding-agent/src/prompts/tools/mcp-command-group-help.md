{{ name }} {{ group }} — {{ commands | length }} tools of MCP server {% for server in servers %}{{ ", " if not loop.first }}{{ server }}{% endfor %}.

Usage:
  {{ name }} {{ group }} <command> [ARGS]
  {{ name }} {{ group }} <command> --help

Commands:
{% for command in commands %}
  {{ command.name }}  {{ command.summary }}
{% endfor %}
