<system-notice id="nested-context">
Context files for directories below the working directory, loaded because a tool touched a path in them. Each governs its `scope` directory and everything below it; deeper scopes override shallower ones. MUST follow them for work there.
{% for file in files %}
<file path="{{ file.path }}" scope="{{ file.scope }}">
{{ file.content }}
</file>
{% endfor %}
</system-notice>
