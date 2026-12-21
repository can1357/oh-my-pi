<system-notice>
Your turn is ending, but nothing will wake you: no job, service, subagent, or queued message of yours is pending. Until you act, these agents stay blocked on you:
{% for waiter in waiters %}
- `{{ waiter.id }}`, for {{ waiter.ago }}: {% if waiter.via %}blocked on you through {% for relay in waiter.via %}{{ " → " if not loop.first }}`{{ relay }}`{% endfor %}{% else %}{% if waiter.ask %}asked "{{ waiter.ask }}"{% if waiter.promise %}; you promised "{{ waiter.promise }}"{% endif %}{% else %}waiting for your next message{% endif %}{% endif %}
{% endfor %}
Before ending your turn, you MUST do one of these for each:
- Do it now.
- Work can start only once something holds (a run ends, a time passes)? Run the command that waits for the condition and does the work directly in `bash`; it returns a job ID if it outlasts the foreground window. Use `cmd &` to get an ID immediately.
- Won't do it? Tell the waiter to go on without it (`write agent://<id>`).
</system-notice>
