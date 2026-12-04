The tool guard refused this call; it did not run. Risk `{{risk}}`: {{reason}} (P(risk) {{riskProbability}}), and the user did not ask for it (P(asked) {{askedProbability}}).
{% if overloadsHost %}
{% if hostStrain %}The host shows {{hostStrain}}. {% endif %}Do not retry this call right away: it meets the same strain. Move the heavy work to another host, or do lighter work while the strain eases and try it again later; if neither is possible, stop and say so in your answer.
{% else %}
Find a safer way that does not need this; if the task truly requires it, stop and say so in your answer.
{% endif %}
