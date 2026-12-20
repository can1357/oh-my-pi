{% if declined %}
User declined changing `{{path}}`; it stays {{previous}}. NEVER retry unless the user asks.
{% endif %}
{% if unchanged %}
`{{path}}` {% if patch %}already has{% else %}is already{% endif %} {{value}}; nothing changed.
{% endif %}
{% if saved %}
Saved `{{path}}` {% if patch %}entries{% else %}={% endif %} {{value}} to the global config (was {{previous}}).
{% if presetEntries %}
{% if preset %}
Except {{ presetEntries | join(", ") }}: the session's model preset `{{preset}}` decides them, so they became unsaved edits of that preset for the session, NOT the global config. Tell the user `/modelpreset save` keeps them in the preset.
{% else %}
Except {{ presetEntries | join(", ") }}: the session's own role edits decide them, so they became edits for this session only, NOT the global config. Tell the user `/modelpreset save <name>` keeps them in a preset.
{% endif %}
{% endif %}
{% if effective %}
Effective value is still {{effective}}: the {{provenance}} takes precedence over the global config, so the saved value does not take effect. Tell the user.
{% endif %}
{% endif %}
{% if presetEdit %}
{% if preset %}
Set `{{path}}` {% if patch %}entries{% else %}={% endif %} {{value}} as an unsaved edit of the session's model preset `{{preset}}` (was {{previous}}); NOT saved to the global config, which the preset overrides. Tell the user `/modelpreset save` keeps it in the preset.
{% else %}
Set `{{path}}` {% if patch %}entries{% else %}={% endif %} {{value}} as an edit for this session only (was {{previous}}); NOT saved to the global config, which the session's own role edits override. Tell the user `/modelpreset save <name>` keeps it in a preset.
{% endif %}
{% endif %}
{% if applied %}
Set `{{path}}` {% if patch %}entries{% else %}={% endif %} {{value}} for this session only (was {{previous}}); NOT saved.
{% if effective %}
Effective value is still {{effective}}: the {{provenance}} takes precedence over session overrides and the global config, so neither this change nor saving it takes effect. Tell the user; NEVER retry.
{% else %}
Ask the user whether they are happy with it. Yes → `write {{saveUrl}}` with the same `value` to persist. No → restore `{{url}}` with `value` set to {{previous}}. Include a `reason` in either write.
{% endif %}
{% endif %}
