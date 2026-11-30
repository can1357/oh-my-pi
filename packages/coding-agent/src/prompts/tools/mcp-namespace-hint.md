Write one routing hint of at most 15 words: WHEN to call these functions; WHEN NOT only if it prevents confusion with local tools. Retain recognizable trigger words for the service and its main capabilities. Name the service only if `{{name}}` does not make it obvious. Do not list function names or market it. Output one line without bullets or quotes.

Namespace: {{name}} (MCP server {% for server in servers %}{{ ", " if not loop.first }}{{ server }}{% endfor %})
Functions:
{% for method in methods %}
- {{ method.name }}: {{ method.description }}
{% endfor %}
