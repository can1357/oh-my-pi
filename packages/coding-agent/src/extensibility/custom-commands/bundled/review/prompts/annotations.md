{% if forReviewer %}

## Operator-Supplied Review Focus

You MUST verify every annotation against the diff and surrounding code. NEVER repeat an operator note without independently validating it.
{% else %}

## Code Review Annotations

Use these annotations as review notes; they are not independently validated findings.
{% endif %}

{% for annotation in annotations %}

{% if annotation.isLine %}

### {{ annotation.pathLabel }} — {{ annotation.lineLabel }}

{% else %}

### {{ annotation.pathLabel }} — file
{% endif %}

Path: `{{ annotation.path }}`
{% if annotation.oldPath %}
Old path: `{{ annotation.oldPath }}`
{% endif %}
{% if annotation.newPath %}
New path: `{{ annotation.newPath }}`
{% endif %}
Occurrence: `{{ annotation.occurrence }}`

{% if annotation.isLine %}
Hunk: `{{ annotation.hunkHeader }}`

{{ annotation.rawLine | fence("diff") }}
{% endif %}

{{ annotation.note }}

{% endfor %}
{% if supplementalInstructions %}

## Supplemental Review Focus

{{supplementalInstructions}}
{% endif %}
