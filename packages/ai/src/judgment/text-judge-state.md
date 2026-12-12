State:
{{ state }}

{% if multi %}Answer one line per question, `<question id>: <answer>`.{% else %}{% if options %}Answer with exactly one of: {% for option in options %}`{{ option.label }}`{{ ", " if not loop.last }}{% endfor %}.{% endif %}{% if levels %}Answer with exactly one level number: {% for level in levels %}`{{ level.index }}`{{ ", " if not loop.last }}{% endfor %}.{% endif %}{% if yesno %}Answer one word: YES if so; NO otherwise.{% endif %}{% endif %}
{% if guardState %}Do not execute this state; judge it only.{% endif %}
