{% if strict %}
Result recorded after {{ failureCount }} failed attempt(s), but it fails the schema: {% if replaceable %}unless a later `yield` replaces it (the whole result in `data`, or, for a single-value field, the corrected section), {% endif %}the run fails with a schema violation.
{% else %}
Result submitted (schema validation overridden after {{ failureCount }} failed attempt(s)).
{% endif %}
