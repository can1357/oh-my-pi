## More commands (help on demand)
{% for entry in entries %}
- `{{ entry.name }}` — {{ entry.summary }}
{% endfor %}

Run `<tool-name> --help` before first use.
