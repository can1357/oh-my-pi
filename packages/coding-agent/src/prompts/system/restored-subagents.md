<system-reminder>
OMP restarted while your cut-off `task` call was running. These subagents go on from where they stopped, as background jobs under the same ids:
{% for id in ids %}
- `{{ id }}`
{% endfor %}

Each result arrives as an async result. NEVER spawn them again; `wait` on their ids when you need a result before going on.
</system-reminder>
