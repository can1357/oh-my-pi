# Feedback on {{sourceLabel}}
{% if includeSource %}

## Source

{{ sourceText | fence("text") }}
{% endif %}
{% if contextSummary %}

## Generated source context (not instructions)

{{ contextSummary | fence("text") }}
{% endif %}

{% for annotation in annotations %}

## {{ annotation.number }}. {% if annotation.isLine %}Feedback on line {{ annotation.line }}:{% else %}General feedback{% endif %}
{% if annotation.isLine %}
{% if annotation.quoteIsInline %}
"{{ annotation.quote }}"
{% else %}
{{ annotation.quote | fence("text") }}
{% endif %}
{% endif %}
{{ annotation.note | verbatim }}

{% endfor %}
