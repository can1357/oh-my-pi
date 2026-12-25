{{ "<conversation>\n" ~ conversation ~ "\n</conversation>" }}

{% if previousSummary %}
{{ "<previous-summary>\n" ~ previousSummary ~ "\n</previous-summary>" }}

{% endif %}
{% if continuation %}
The conversation above continues the last message in the previous summary.

{% endif %}
{{extraContext}}{{instructions}}
{% if customInstructions %}

Additional focus: {{customInstructions}}
{% endif %}
