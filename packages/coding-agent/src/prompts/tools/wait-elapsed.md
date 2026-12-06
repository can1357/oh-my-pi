{% if kind == "job" %}
No job finished within {{window}}; every job you waited on is still running.
{% elif kind == "service" %}
No service finished within {{window}}; your services are still running (read proc:// for status).
{% elif kind == "parent" %}
No message from `{{parent}}` within {{window}}.
{% else %}
No reply within {{window}}.
{% endif %}
{% if blocking %}
{{blocking}} is waiting on you, and nothing will wake you once your turn ends: message it first, or start a job that does what it waits for.
{% elif endTurn %}
Nothing else left? End your turn: {% if kind == "job" or kind == "service" %}that is safe, since {% endif %}results and messages start your next one.
{% else %}
Nothing else left? Call `wait` again right away: it then blocks up to {{top}}.
{% endif %}
