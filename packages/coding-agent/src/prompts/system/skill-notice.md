<system-notice id="skills">
Skills changed this session. Matching skill → MUST read `skill://<name>` first. This lists only what changed; any skill not named here is unaffected.
{% if added %}
Now available:
{% for skill in added %}
- {{ skill.name }}{% if skillListing != "names-only" %}: {{ skill.description }}{% endif %}
{% endfor %}
{% endif %}
{% if updated %}
Updated (this description replaces the earlier one):
{% for skill in updated %}
- {{ skill.name }}: {{ skill.description }}
{% endfor %}
{% endif %}
{% if removed %}
No longer available:
{% for skill in removed %}
- `{{ skill }}`
{% endfor %}
{% endif %}
</system-notice>
