<conversation>
{{conversation}}
</conversation>

{% if previousSummary %}
<previous-summary>
{{previousSummary}}
</previous-summary>

{% endif %}
{% if continuation %}
The conversation above continues the last message in the previous summary.

{% endif %}
{{extraContext}}{{instructions}}
{% if customInstructions %}

Additional focus: {{customInstructions}}
{% endif %}
