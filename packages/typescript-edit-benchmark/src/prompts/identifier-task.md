# Fix a misspelled identifier in `{{filename}}`

A recent edit misspelled the identifier `{{correct}}` as `{{misspelled}}` in {% if count == 1 %}one place{% else %}{{count}} places{% endif %}.
{% if affectedLines %}

Affected line{% if count > 1 %}s{% endif %}: {{ affectedLines | join(", ") }}.
{% endif %}

Replace every occurrence of `{{misspelled}}` with `{{correct}}`. Do not change anything else.
