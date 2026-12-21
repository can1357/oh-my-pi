## Existing Plan

Approved plan inlined below; durable copy at `{{planFilePath}}` (identical content).

<plan path="{{planFilePath}}">
{{planContent}}
</plan>

<instruction>
Relevant to current work and incomplete → MUST continue executing{% if orchestrateNotice %} as orchestrator under the contract below, following the plan's `## Orchestration` phases (none → derive from **Approach**){% endif %}.
Stale or unrelated → MUST ignore{% if orchestrateNotice %}, the contract below included{% endif %}.
NEVER re-read `{{planFilePath}}` while the inline plan is intact.
Inline content compressed, expired, or unrecoverable → NEVER stop; read `{{planFilePath}}`.
</instruction>
{% if orchestrateNotice %}

{{orchestrateNotice}}
{% endif %}
