{{ name }} — MCP server {% for server in servers %}{{ ", " if not loop.first }}{{ server }}{% endfor %}: {{ size }} tools as subcommands.

Usage:
{% if groups %}
  {{ name }} <group> <command> [ARGS]
{% endif %}
{% if commands %}
  {{ name }} <command> [ARGS]
{% endif %}
{% if groups %}
  {{ name }} <group> --help
  {{ name }} <group> <command> --help
{% endif %}
{% if commands %}
  {{ name }} <command> --help
{% endif %}

Each command's `--help` documents its arguments (flags, -j/--json, @FILE, -). Dashes in command words match underscores{% if groups %}; `<group>_<command>` (the server's own tool name) also works{% endif %}.
{% if groups %}

Groups:
{% for group in groups %}
  {{ group.name }}: {{ group.commands | join(", ") }}
{% endfor %}
{% endif %}
{% if commands %}

Commands:
{% for command in commands %}
  {{ command.name }}  {{ command.summary }}
{% endfor %}
{% endif %}
