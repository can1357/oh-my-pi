Your `yield` recorded; {{ count }} background job{{ "s" if multiple }} you own {% if multiple %}are{% else %}is{% endif %} still running: {{ jobs }}.

{% if workPool %}
This run completes once they settle. Need the outcome? Use `wait`. No longer needed? Write `proc://<id>/kill` with empty `content` to cancel it.
{% else %}
This run completes only after jobs settle AND you submit a fresh `yield` that accounts for their results.
- Need the outcome? Use `wait`.
- No longer needed? Write `proc://<id>/kill` with empty `content` to cancel it.
Then submit a fresh `yield` (repeat your report unchanged if the results do not affect it).
{% endif %}
