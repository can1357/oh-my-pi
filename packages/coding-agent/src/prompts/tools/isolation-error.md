{% if kind == "merge-failed" %}
Merge failed: {{message}}{% if captureError %}; patch capture failed: {{captureError}}{% endif %}.
{% if rescueBranch %}
The agent's commits are preserved on branch {{rescueBranch}} — merge or cherry-pick it manually.
{% endif %}
{% if retainedDir %}
Isolation workspace retained at {{retainedDir}} — recover the changes from it; `omp worktree clear` reclaims it once this session has exited.
{% if sidecarMissing %}
Its mount metadata is missing, so unmount {{retainedDir}} manually before clearing.
{% endif %}
{% endif %}
{% elif kind == "patch-capture-failed" %}
Patch capture failed: {{message}}.
Isolation workspace retained at {{retainedDir}} — recover the changes from it; `omp worktree clear` reclaims it once this session has exited.
{% if sidecarMissing %}
Its mount metadata is missing, so unmount {{retainedDir}} manually before clearing.
{% endif %}
{% elif kind == "nested-capture-failed" %}
Nested patch capture failed: {{message}}.
Isolation workspace retained at {{retainedDir}} — recover the changes from it; `omp worktree clear` reclaims it once this session has exited.
{% if sidecarMissing %}
Its mount metadata is missing, so unmount {{retainedDir}} manually before clearing.
{% endif %}
{% elif kind == "cleanup-pending" %}
The run's deferred cleanup did not finish in time, so its changes were not captured.
Isolation workspace retained at {{retainedDir}} — recover the changes from it; `omp worktree clear` reclaims it once this session has exited.
{% if sidecarMissing %}
Its mount metadata is missing, so unmount {{retainedDir}} manually before clearing.
{% endif %}
{% endif %}
