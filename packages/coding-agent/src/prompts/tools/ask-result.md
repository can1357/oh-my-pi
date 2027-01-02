{% if interrupted %}Ask interrupted by message. Answers the user gave before it:{% else %}{% if timedOut %}No answer before the timeout; submitted the form's current values:{% else %}{% if goalActive %}Goal active: the user endorses actions toward it, so go ahead with your recommended answers and your own judgment for anything left empty:{% else %}User answers:{% endif %}{% endif %}{% endif %}
{{json}}
{% if notes %}
Option notes:
{% for note in notes %}
- {{ note.question }}: {{ note.option }} [{{ note.name }}{% if note.value is defined %}={{ note.value | tojson }}{% endif %}]{% if note.unchosen %} (not chosen){% endif %} — {{ note.text }}
{% endfor %}
{% endif %}
