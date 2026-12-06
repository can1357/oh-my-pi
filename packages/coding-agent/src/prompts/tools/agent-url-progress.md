# {{id}} ({{status}})

{% if publishedEmpty %}
Published output is empty. Concise transcript: `history://{{id}}`.
{% elif main %}
A main agent publishes no output; below is its progress. Concise transcript: `history://{{id}}`.
{% else %}
No final output yet: `agent://{{id}}` shows progress until the run publishes its output. Concise transcript: `history://{{id}}`.
{% endif %}
{% for section in sections %}

## Yield{% if section.labels %} [{{ section.labels }}]{% endif %}

```json
{{ section.data }}
```
{% endfor %}
{% if lastText %}

## Latest assistant text

{{lastText}}
{% endif %}
{% if empty %}

Nothing produced{% if not main %} yet{% endif %}.
{% endif %}
