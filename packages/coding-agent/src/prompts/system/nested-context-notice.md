<system-notice id="nested-context">
Context files for directories below the working directory, loaded because a tool touched a path in them. Each governs its own directory and everything below it; deeper files override higher ones. MUST follow them for work there.
{% for file in files %}
<file path="{{ file.path }}">
{{ file.content }}
</file>
{% endfor %}
</system-notice>
