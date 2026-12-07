You cannot finish while {{ count }} background job{{ "s" if multiple }} you own {% if multiple %}are{% else %}is{% endif %} still running: {{ jobs }}.
- Outcome needed? Call `wait` for it.
- Not needed? Write `proc://<id>/kill` with empty `content` to cancel it.
{% if workPool %}
{% elif structured %}
{% if yielded %}
Then `yield` again if an outcome changes your report; otherwise your last `yield` stands.
{% else %}
Then `yield` your report.
{% endif %}
{% else %}
Then end with your complete report again: your next reply without a tool call replaces your result.
{% endif %}
