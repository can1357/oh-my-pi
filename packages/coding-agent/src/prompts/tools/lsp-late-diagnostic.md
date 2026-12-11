<system-notice>
{% if multiple %}Late LSP diagnostics arrived for {{ files | length }} files after their edits returned:
{% else %}Late LSP diagnostics arrived after the edit returned:
{% endif %}
{% for file in files %}
{{ file.path }} — {{ file.summary }}
{% for message in file.messages %}
{{ message }}
{% endfor %}

{% endfor %}</system-notice>
