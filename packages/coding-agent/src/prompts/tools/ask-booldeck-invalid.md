Error: the <booldeck> deck cannot be asked:
{% if fields %}
- The form also has other controls ({{ fields | join(", ") }}). A form with <booldeck> holds only cards; ask the rest in another call.
{% endif %}
{% if unnamed %}
- Cards without a `name`: {{ unnamed | join("; ") }}. Each card's answer is submitted under its own name.
{% endif %}
{% if duplicates %}
- Cards sharing a name: {{ duplicates | join(", ") }}. Give each card a name of its own.
{% endif %}

One card per yes/no question:
```html
<booldeck yes="Fix" no="Ignore">
  <card name="n_plus_one"><p>N+1 queries in /orders</p></card>
  <card name="stale_badge"><p>Badge count lags after logout</p></card>
</booldeck>
```

Then call ask again.
