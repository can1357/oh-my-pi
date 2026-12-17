Motion #{{id}} from {{mover}} {% if outcome == "forced" %}was carried by {% if by %}the operator of {{by}}{% else %}an operator{% endif %}{% elif outcome == "carried" %}carried{% elif outcome == "failed" %}failed{% elif outcome == "withdrawn" %}was withdrawn{% else %}is open{% endif %}: {{text}}{% if mutex %} (mutex `{{mutex}}`){% endif %}
  {{asked}} asked: {{aye}} aye, {{hold}} hold, {{nay}} nay, {{waiting}} not answered
{% for ballot in ballots %}  {{ballot.vote}} from {{ballot.who}}: {% if ballot.reason %}{{ballot.reason}}{% else %}no reason given{% endif %}
{% endfor %}{% if waitingWho %}  not answered: {{waitingWho}}
{% endif %}
