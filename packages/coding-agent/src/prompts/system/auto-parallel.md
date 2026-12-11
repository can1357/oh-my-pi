<system-reminder>
A classifier split this request into {{ subtasks | length }} subtasks that can run concurrently: items within a subtask are coupled; different subtasks touch separate code.
{% for subtask in subtasks %}

Subtask {{ loop.index }}:
{% for item in subtask %}
- {{ item }}
{% endfor %}
{% endfor %}
{% if context %}

Context every subtask needs:
{% for item in context %}
- {{ item }}
{% endfor %}
{% endif %}
{% if wrapup %}

After every subtask finishes, do yourself:
{% for item in wrapup %}
- {{ item }}
{% endfor %}
{% endif %}

Settle cross-subtask contracts first, then delegate the subtasks in ONE parallel `{{taskTool}}` call, with the context in each assignment. The split is a guess: merge subtasks you find coupled; NEVER split one further.
</system-reminder>
