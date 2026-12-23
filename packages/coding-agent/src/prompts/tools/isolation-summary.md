{% if kind == "captured" %}
{% if branchName %}
Isolation: changes captured on branch `{{branchName}}` (apply=false). Not merged. Delete the branch once its changes are merged or discarded.
{% else %}
{% if rootPatchPath %}
Isolation: changes captured at `{{rootPatchPath}}` (apply=false). Not applied.
{% else %}
{% if nestedCount %}
Isolation: changes captured for {{ nestedCount | plural("nested repository", "nested repositories") }} (apply=false). Not applied.
{% else %}
Isolation: no changes captured.
{% endif %}
{% endif %}
{% endif %}
{% for patch in nestedPatchPaths %}
- nested repository patch: `{{ patch }}`
{% endfor %}
{% elif kind == "capture-error" %}
<system-notification>Isolation: {{error}}</system-notification>
{% if branchName %}
Captured branch preserved as {{branchName}}. Delete it once its changes are merged or discarded.
{% endif %}
{% if rootPatchPath %}
- patch: `{{rootPatchPath}}`
{% endif %}
{% for patch in nestedPatchPaths %}
- nested repository patch: `{{ patch }}`
{% endfor %}
{% elif kind == "nested-apply-failed" %}
<system-notification>Some nested repository patches failed to apply: {{error}}{% if not nestedPatchPaths %}</system-notification>{% endif %}
{% if nestedPatchPaths %}
Captured nested patches preserved at:
{% for patch in nestedPatchPaths %}
- {{ patch }}{% if loop.last %}</system-notification>{% endif %}
{% endfor %}
{% endif %}
{% elif kind == "not-applied" %}
<system-notification>Patches were not applied and must be handled manually.</system-notification>

{% if rootPatchPath %}
Patch artifact:
- {{rootPatchPath}}
{% endif %}
{% if nestedPatchPaths %}
Nested repository patches (not applied):
{% for patch in nestedPatchPaths %}
- {{ patch }}
{% endfor %}
{% endif %}
{% elif kind == "branch-merge-failed" %}
<system-notification>Branch merge failed: {{branchName}}.
{% if conflict %}
Conflict: {{conflict}}
{% endif %}
The unmerged branch remains for manual resolution. Delete it once its changes are merged or discarded.</system-notification>
{% if nestedPatchPaths %}
Nested repository patches (not applied):
{% for patch in nestedPatchPaths %}
- {{ patch }}
{% endfor %}
{% endif %}
{% elif kind == "branch-capture-failed" %}
<system-notification>Branch merge failed while capturing the task branch: {{error}}
Task outputs are preserved but changes were not applied.</system-notification>
{% if rootPatchPath %}
Patch artifact:
- {{rootPatchPath}}
{% endif %}
{% if nestedPatchPaths %}
Nested repository patches (not applied):
{% for patch in nestedPatchPaths %}
- {{ patch }}
{% endfor %}
{% endif %}
{% elif kind == "merge-error" %}
<system-notification>Merge phase failed: {{error}}
Task outputs are preserved but changes were not applied.</system-notification>
{% if branchName %}
Unmerged branch preserved as {{branchName}} for manual resolution. Delete it once its changes are merged or discarded.
{% endif %}
{% if rootPatchPath %}
Patch artifact:
- {{rootPatchPath}}
{% endif %}
{% if nestedPatchPaths %}
Nested repository patches (not applied):
{% for patch in nestedPatchPaths %}
- {{ patch }}
{% endfor %}
{% endif %}
{% endif %}
