{{waiters}} now {% if plural %}wait{% else %}waits{% endif %} for mutex `{{mutex}}`, which you hold{% if reason %} (reason given: {{reason}}){% endif %}.
Finish what needs it and run `mutex release --name {{mutex}}`. Not using the resource any more? Release it now.
