{% if interrupted %}Ask interrupted by message. Answers the user gave before it:{% else %}{% if timedOut %}No answer before the timeout; submitted the form's current values:{% else %}{% if goalActive %}Goal active: user not asked; submitted the form's preselected values. Not user approval. Missing or empty values: decide yourself, conservative choice, then continue.{% else %}User answers:{% endif %}{% endif %}{% endif %}
{{json}}
{% if notes %}
Option notes:
{% for note in notes %}
- {{ note.question }}: {{ note.option }} [{{ note.name }}{% if note.value is defined %}={{ note.value | tojson }}{% endif %}]{% if note.unchosen %} (not chosen){% endif %} — {{ note.text }}
{% endfor %}
{% endif %}
