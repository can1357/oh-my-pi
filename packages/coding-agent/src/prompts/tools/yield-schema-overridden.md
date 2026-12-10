{% if strict %}
Result recorded after {{ failureCount }} failed attempt(s), but it fails the schema: {% if replaceable %}unless a later `yield` with the whole result in `data` replaces it, {% endif %}the run fails with a schema violation.
{% else %}
Result submitted (schema validation overridden after {{ failureCount }} failed attempt(s)).
{% endif %}
