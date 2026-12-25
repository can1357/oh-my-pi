Turn prefix too large; recent-work suffix retained.

{% if update %}
MUST update prefix summary in <previous-summary> tags with the next part of the turn above. Preserve its original request and all information still needed; add new progress, decisions, context:
{% else %}
MUST summarize prefix for retained suffix:
{% endif %}

## Original Request

[What did the user ask for in this turn?]

## Early Progress
- [Key decisions and work done in the prefix]

## Context for Suffix
- [Information needed to understand the retained recent work]

MUST output only the structured summary; NEVER extra text.

MUST concise. MUST preserve exact file paths, function names, error messages, relevant tool outputs, and command results if present. MUST focus on information needed to understand the retained suffix.
