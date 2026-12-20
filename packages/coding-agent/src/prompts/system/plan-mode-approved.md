Plan approved.
{% if contextPreserved %}
- History usable; the plan below authoritative if it conflicts with earlier exploration.
{% endif %}

<instruction>
Full plan inlined below; durable copy at `{{planFilePath}}` (identical content).
{% if orchestrateNotice %}
Execute as orchestrator under the contract after the plan:
- Run the plan's `## Orchestration` phases in order; dispatch each phase's units in parallel, copying each unit's listed fields (`name`, `agent`, `effort`, `solutionSpace`, owned files, Approach steps, acceptance) and the phase's shared `context`.
- Make the plan's **Inline edits** yourself.
- Pass each phase's gates before starting the next.
- Long shared detail: point units at `{{planFilePath}}`; NEVER inline it.
- No `## Orchestration` section → derive phases and units from **Approach** first.
{% else %}
Execute plan step-by-step with full tool access; MUST verify each step before next.
{% endif %}
NEVER re-read `{{planFilePath}}` while the inline plan is intact; the path is for subagent handoff and recovery only.
{% if "todo" in tools %}
Before execution: initialize todo tracking with `todo`{% if orchestrateNotice %}: one phase per orchestration phase{% endif %}.
After each completed step: immediately update `todo`.
If `todo` fails: fix payload; retry before continuing.
{% endif %}
</instruction>

<plan path="{{planFilePath}}">
{{planContent}}
</plan>
{% if orchestrateNotice %}

{{orchestrateNotice}}
{% endif %}

<critical>
Inline plan compressed, expired, or unrecoverable: NEVER stop; read `{{planFilePath}}`.
Read failure: report exact path and error; NEVER guess.
MUST continue until complete.
</critical>
