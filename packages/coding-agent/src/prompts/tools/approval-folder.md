Folder: {{folder}}{% if summary %} — {{summary}}{% endif %}
{% for entry in entries %}  - {{ entry }}
{% endfor %}{% if more %}  … {{more}}
{% endif %}
