<system-notice id="prelude-extension">
`eval` prelude globals changed. This lists only what changed; any prelude not named here is unaffected.
{% if added %}
Now available in JS/Python `eval`{% if canRead %}; `read` the linked docs before first use{% if anyFirstCall %} unless marked{% endif %}{% endif %}:
{% for addition in added %}
- `{{ addition.name }}`{% if addition.summary %}: {{ addition.summary }}{% endif %}{% if addition.firstCall %} (no `read` needed first: the guide follows its first call's result){% endif %}{% if canRead %} → `help://eval/{{ addition.name }}`{% endif %}
{% endfor %}
{% endif %}
{% if removed %}
No longer available; calls fail:
{% for removal in removed %}
- `{{ removal }}`
{% endfor %}
{% endif %}
{% for section in sections %}

{{ section }}
{% endfor %}
</system-notice>
