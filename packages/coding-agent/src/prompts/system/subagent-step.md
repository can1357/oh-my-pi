{% for step in steps %}
# Step {{ step.number }} of {{ step.total }}
{{step.text}}
{% endfor %}
{% if last %}
Last {% if multiple %}steps{% else %}step{% endif %}: your {% if structured %}terminal `yield`{% else %}final message{% endif %} is the result of the whole assignment and MUST cover every step.
{% else %}
Do ONLY {% if multiple %}these steps{% else %}this step{% endif %}, then report {% if structured %}with a terminal `yield`{% else %}as your final message{% endif %}. Step {{next}} arrives after; NEVER start it early.
{% endif %}
