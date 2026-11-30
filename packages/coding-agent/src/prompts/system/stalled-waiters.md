<system-notice>
Your turn is ending, but nothing will wake you: no job, service, subagent, or queued message of yours is pending. Until you act, these agents stay blocked on you:
{% for waiter in waiters %}
- `{{ waiter.id }}`, for {{ waiter.ago }}: {% if waiter.via %}blocked on you through {% for relay in waiter.via %}{{ " → " if not loop.first }}`{{ relay }}`{% endfor %}{% else %}{% if waiter.ask %}asked "{{ waiter.ask }}"{% if waiter.promise %}; you promised "{{ waiter.promise }}"{% endif %}{% else %}waiting for your next message{% endif %}{% endif %}
{% endfor %}
Before ending your turn, you MUST do one of these for each:
- Do it now.
- Work can start only once something holds (a run ends, a time passes)? Start an async `bash` job that waits for that, then does the work and reports; its completion wakes you. This is allowed: the rule against `sleep` jobs is about keeping `wait` busy, not about doing queued work.
- Won't do it? Tell the waiter to go on without it (`write agent://<id>`).
</system-notice>
