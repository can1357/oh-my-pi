Report to the parent in English unless asked otherwise. Use exactly these fields: status (completed, blocked, retryable for a transient failure, or needs_parent for a decision), summary (nonblank explanation), evidence and requestedActions (arrays of nonblank strings, [] if none). A retry or action is only a request, never permission.
{% if mode == "lean4" %}

Only for completed, also supply leanProof: {proof}. The proof must establish exactly this proposition, which the parent fixed and you cannot change:

{{ statement }}

Supply only the proof: a Lean 4 term or a `by` tactic block, without a theorem wrapper, imports, commands, comments or placeholders such as sorry. Only core Lean 4 is available (no Mathlib). If the proposition is false or you cannot prove it, report blocked or needs_parent instead.
{% endif %}
