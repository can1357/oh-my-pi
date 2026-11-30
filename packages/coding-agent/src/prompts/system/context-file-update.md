<system-notice id="context-file-update">
Context files changed on disk after the session loaded them. Where a file below differs from the project context in the system prompt or from earlier in this conversation, follow the version here; files not named here are unchanged.
{% for file in updated %}
<file path="{{ file.path }}">
{{ file.content }}
</file>
{% endfor %}
{% for removal in removed %}
`{{ removal }}` was removed; its earlier instructions no longer apply.
{% endfor %}
{% if allRemoved %}
No context files remain, so the earlier project context no longer applies.
{% endif %}
</system-notice>
