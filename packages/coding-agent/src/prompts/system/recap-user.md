<recap>
User stepped away; returning. Recap: <40 words, 1–2 plain sentences, no markdown. Lead: overall goal, current task; then one next action. Skip: root-cause narrative, fix internals, secondary to-dos, em-dash tangents.
{% if goal %}
Overall goal: {{goal}}
{% endif %}
{% if task %}
Active task: {{task}}
{% endif %}
</recap>
