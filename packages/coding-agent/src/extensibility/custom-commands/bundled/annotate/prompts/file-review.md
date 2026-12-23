{% for annotation in annotations %}
{{ path }}{% if annotation.line %}:{{ annotation.line }}{% endif %} — {{ annotation.note | verbatim }}
{% endfor %}
