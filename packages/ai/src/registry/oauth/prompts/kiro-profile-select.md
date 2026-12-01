Select a Kiro profile:
{% for profile in profiles %}
{{ profile.number }}. {{ profile.label }}
{% endfor %}
