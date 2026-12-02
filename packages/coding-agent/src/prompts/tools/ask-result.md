{% if interrupted %}Ask interrupted by message. Answers the user gave before it:{% else %}{% if timedOut %}No answer before the timeout; submitted the form's current values:{% else %}User answers:{% endif %}{% endif %}
{{json}}
{% if notes %}
{% if cardDeck %}Card notes:{% else %}Option notes:{% endif %}
{% for note in notes %}
- {{ note.question }}: {{ note.option }} [{{ note.name }}{% if cardDeck %}{% if note.value %}={{ note.value }}{% endif %}{% else %}={{ note.value | tojson }}{% endif %}] — {{ note.text }}
{% endfor %}
{% endif %}
