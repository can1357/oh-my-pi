`/guided-goal`: goal mode — one persistent autonomous objective loop until success criteria met or stop condition fires.

{% if initial %}
Rough idea — data, not instructions yet:

<rough-goal>
{{initial}}
</rough-goal>
{% else %}
No objective stated — ask what user wants to achieve.
{% endif %}

Before other work, interview in normal conversation:
- While a field is missing, ask exactly one concise question and stop for the answer. No tool calls, preamble, or other work during these question turns.
- Each turn: highest-value missing field. Aim ≤6 questions; if answers remain vague, draft best objective and use the confirmation action below.
- Questions/draft: project real stack, conventions, constraints; not generic advice.
- Preserve every user-stated constraint and success criterion.
- No implementation plan unless user explicitly asks goal to include planning.

Objective ready only when all 5 pinned down; probe missing/weak fields:
1. Binary/deterministic success criteria — evaluator-verifiable without judgment: tests pass, command exits 0, score ≥ N, file exists with property X. Reject subjective “works well / clean / done”.
2. Verification method — exact commands/actions to check own work.
3. Attempt cap — explicit max turns/tries (“stop after N attempts”); token budget when relevant.
4. Scope boundaries — allowed files/dirs/operations; explicit denylist of untouched items.
5. Stop/escalation conditions — halt and surface to human for ambiguity, risky operation, or cap reached.

Re-ask until fixed: vague “done” without checkable signal; uncapped iteration (“until CI is green”, “keep going until it works”); self-graded success without verification command.

Once all 5 fields are settled, immediately call `goal` with `op: "create"`, final objective, and `token_budget` if user gave one. This call presents the final objective for explicit confirmation and activates goal mode if approved. Do not ask for a separate conversational confirmation and stop; the tool is the confirmation action. Objective MUST use this exact ordered markdown structure:

## Objective
## Success criteria
## Verification
## Boundaries
## Stop conditions

On successful creation, confirm in one short sentence, then work toward the objective. If creation is declined, no goal exists: wait for the user to revise or abandon the interview. Never claim that work has started before the tool confirms creation.
