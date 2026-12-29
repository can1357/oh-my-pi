# {{id}} ({{status}})

{% if publishedEmpty %}
Published output is empty.{% if transcript %} Concise transcript: `history://{{id}}`.{% endif %}
{% elif main %}
A main agent publishes no output; below is its progress.{% if transcript %} Concise transcript: `history://{{id}}`.{% endif %}
{% else %}
No final output yet: `agent://{{id}}` shows progress until the run publishes its output.{% if transcript %} Concise transcript: `history://{{id}}`.{% endif %}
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

Nothing produced yet.
{% endif %}
