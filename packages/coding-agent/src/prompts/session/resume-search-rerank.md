Today is {{today}}.

You are ranking past coding-agent sessions for the user's resume search query:
"{{query}}"

Mode: {{mode}}

Return strictly a JSON object with up to {{maxResults}} matching candidates sorted by descending relevance `score` in `[0, 1]`. Omit non-matches (`score < 0.2`). Copy each `id` verbatim from the candidate list below, and give a concise one-phrase `reason` (at most 120 characters) naming what matched.

Output format (strict JSON, no prose):
{"results": [{"id": "...", "score": 0.0, "reason": "..."}]}

Candidates:
{% for candidate in candidates %}
[{{candidate.id}}]
{{candidate.text}}
{% endfor %}
