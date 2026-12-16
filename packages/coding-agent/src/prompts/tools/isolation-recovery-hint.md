{% if patchPath %}
Captured patch preserved at {{patchPath}}.
{% endif %}
{% for patchPath in nestedPatchPaths %}
Captured nested patch preserved at {{ patchPath }}.
{% endfor %}
{% if nestedFailure %}
Nested patches could not be written: {{nestedFailure}}.
{% endif %}
{% if branchName %}
Captured branch preserved as {{branchName}}.
{% endif %}
