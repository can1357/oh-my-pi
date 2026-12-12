<system-notice id="system-prompt-change">
Your system prompt changed. Each section below replaces the earlier section it names, and a removed section no longer applies. Every section not listed here is unchanged.
{% for change in changes %}
{% set label %}
{% if change.name %}`{{ change.name }}`{% else %}the untitled text{% endif %}{% if change.ordinal > 1 %} (occurrence {{ change.ordinal }}){% endif %}
{% endset %}

{% if change.removed %}
Removed: {{ label }}
{% else %}
Replaces {{ label }}:
{{ change.text }}
{% endif %}
{% endfor %}
</system-notice>
