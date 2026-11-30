<system-notice id="unavailable-custom-tools">
This session was revived, and no live eval kernel defines these custom tools now. They stay in your tool list, but each call fails as unavailable:
{% for tool in tools %}
- `{{ tool }}`
{% endfor %}
</system-notice>
