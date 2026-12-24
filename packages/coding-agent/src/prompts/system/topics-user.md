{% if earlier | length %}
<earlier>
{% for name in earlier %}
{{name}}
{% endfor %}
</earlier>
{% endif %}
{% if current | length %}
<current>
{% for section in current %}
{{section.first}}-{{section.last}} {{section.name}}
{% endfor %}
</current>
{% endif %}
<messages>
{% for message in messages %}
[{{message.number}}] {{message.text}}
{% if message.before %}
(assistant just before: ...{{message.before}})
{% endif %}
{% endfor %}
</messages>
