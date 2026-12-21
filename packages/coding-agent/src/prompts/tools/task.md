{% if batchEnabled %}
Spawn `tasks[]` concurrently; IDs return immediately.
{% else %}
Spawn one agent; ID returns immediately.
{% endif %}
{% if hasBlockingAgents %}
BLOCKING agents return inline.
{% endif %}
{% if structured or hasStructuredAgents %}

# Results
{{ "`outputSchema`" if structured else "STRUCTURED agents'" }} parsed payload, even invalid: agent://<id> (field /<field>, nested /reports/0/data); invalid preview inline.
{% endif %}

{{asyncGuidance}}

# Inputs
- `agent`: most specific{% if batchEnabled %}, inside each `tasks[]` item, NEVER at the top level{% endif %}.
  - Omit only for the default (`{{defaultAgent}}`); NEVER name it.
{% if scoutAvailable %}
  - Read-only research MUST use `scout` only when files unknown.
{% endif %}
  - Prefer one agent to investigate + edit.
{% if batchEnabled %}
- `context`: shared (`# Goal`, `# Contract` interfaces); NEVER repeat per task.
{% if asyncEnabled %}
- `wake`: `"each"` (default) delivers results as they land; `"all"` holds each briefly for its siblings (a slow one never holds the rest), then delivers them as one follow-up, and `wait` returns the batch.
  - `"each"`: each result actionable alone (integrate a slice while others run; act on the first finisher).
  - `"all"`: you act only on the set (merge scout or reviewer findings, compare designs, verify slices at the join). One result alone would get only "noted, waiting on the others" → `"all"`.
  - Top level: call default; a `tasks[]` item's `wake` overrides it (e.g. `"each"` for the result that unblocks you).
{% endif %}
{% endif %}
{% if steps %}
- `steps`: ordered stages for one agent; each is sent only after it finishes the previous one. Earlier stages' reports arrive as progress messages; the last stage's result is returned.
  - First step carries `# Target` files/non-goals{% if batchEnabled %} beyond `context`{% endif %}.
  - Each step: one `# Change` stage.
  - Last step adds `# Acceptance` observable result.
  - Children start blank;{% if ircEnabled %} parent IRC steers immediately;{% endif %} large payloads via local://<path>, NEVER inline.
  - Independent work → separate tasks.
{% else %}
- `task`: self-contained (`# Target` files/non-goals, `# Change` steps/APIs, `# Acceptance` observable result).
  - Children start blank;{% if ircEnabled %} parent IRC steers immediately;{% endif %} large payloads via local://<path>, NEVER inline.
{% endif %}
- `name`: CamelCase ≤32, auto-generated if omitted; address agent by name.{% if structured %} `outputSchema` overrides agent/session schemas.{% endif %}
- `solutionSpace`: how open-ended the child's problem is: fix or design given, or which causes or designs remain open.
  - Volume of work does not widen it; NEVER mention sibling agents or coordination.
  - Examples: `one fix: rename, names given`; `one fix: slice end in paginate`; `single-flight cache load; races easy to miss`;
    `several retry API shapes; error classes to choose`; `deadlock cause open, no repro`
{% if evalToolsEnabled %}
- `tools`: eval-defined, run in your kernel.
{% endif %}
{% if effortEnabled %}
- `effort`: `"lo"`|`"med"`|`"hi"` by how open-ended the problem is.
{% endif %}
{% if perCallModelEnabled %}
- `model`: one exact `provider/model-id[@upstream][:level]` string for this spawn only{% if batchEnabled %}; per `tasks[]` item{% endif %}.
  - `@upstream` pins an aggregator route and is part of the model identity.
  - Only operator-approved models; no roles, arrays, globs or partial IDs.
  - Approved:
{% for modelRole in perCallModelAdvertisement.roles %}
    - {{ modelRole.patterns | join("`, `") | wrap("`", "`") }} ({{ modelRole.role }})
{% endfor %}
{% if not perCallModelAdvertisement.parentModelWithheld %}
    - your own current model
{% endif %}
    - the selected bundled/user agent's own configured model
  - A listed glob approves matching exact IDs; write the exact ID, NEVER the glob.
{% if perCallModelAdvertisement.allowlist %}
  - Allowlist: {{ perCallModelAdvertisement.allowlist | join("`, `") | wrap("`", "`") }} (must also be approved).
{% endif %}
  - An agent's `task.agentModelOverrides` entry or user-chosen effort conflicts with `model`.
  - Omit unless needed.
  - Requested model unavailable → stop and report; NEVER substitute another.
  - Every request requires an approved model; retry fallback, context promotion and prewalk are off.
{% endif %}
{% if structured %}
- `schemaMode`: default {% if strictSchemaDefault %}strict fails after retries; permissive warns{% else %}permissive warns after retries; strict fails{% endif %}.
{% endif %}
- `workerResult`: opt-in typed report{% if batchEnabled %}, per `tasks[]` item{% endif %}. `"status"`: the child yields `{status: "completed"|"blocked"|"retryable"|"needs_parent", summary, evidence[], requestedActions[]}`. `{lean4: "<proposition>"}` also requires `leanProof: {proof}` on `completed`; omp checks that proof of your exact proposition in sandboxed core Lean 4 (no Mathlib) and rejects the report if it fails.{% if structured %} Excludes `outputSchema` and permissive `schemaMode`.{% endif %} The worker's assessment is separate from the run status and never authorizes action.
{% if isolationEnabled %}
{% if applyIsolatedChanges %}
- `isolated`: worktree; successful changes apply to parent.
{% else %}
- `isolated`: worktree; changes retained, not applied.
{% endif %}
{% endif %}

Shared edits need one integration owner; give each task its files{% if not batchEnabled %} and interfaces{% endif %}.
Tasks NEVER run full builds or whole test suites mid-flight; you run those once at the join. A check scoped to the task's own files that finishes in seconds is fine.

# Available Agents
{% if spawningDisabled %}Agent spawning is currently disabled.
{% else %}{% if hasModelMentions %}`m<N>` = user-tagged model (`<MDL id="<N>" agent="m<N>" name="…"/>`), not specialist; spawn only when user names it.
{% endif %}{% for agent in agents %}- `{{ agent.name }}`{% if agent.models %} (configured models: {% if agent.modelRole %}`{{ agent.modelRole }}` = {% endif %}{{ agent.models | join("`, else `") | wrap("`", "`") }}; {% if agent.pinned %}spawn fails if it is unusable{% else %}your model if none is usable{% endif %}){% endif %}{% if agent.readOnly %} (read-only, no edits){% endif %}{% if agent.tools %} (tools: {{ agent.tools | join(", ") }}){% endif %}{% if agent.blocking %} (BLOCKING; inline result){% endif %}{% if agent.structured %} (STRUCTURED; schema result){% endif %}: {{ agent.description }}
{% endfor %}{% endif %}
