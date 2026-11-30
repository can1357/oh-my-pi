<context>
Changelog: {{ changelog_path }}
{% if is_package_changelog %}Scope: Package-level changelog. Omit package name prefix from entries.{% endif %}
</context>
{% if existing_entries %}
<existing-entries>
Already documented—skip these:
{{ existing_entries }}
</existing-entries>
{% endif %}

<diff-summary>
{{ stat }}
</diff-summary>

<diff>
{{ diff }}
</diff>
