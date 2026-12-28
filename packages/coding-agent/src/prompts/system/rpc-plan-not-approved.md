{% if stillPlanning %}
The user did not approve plan {{title}}. Plan mode stays on.
Reply in one short sentence that you will wait for their feedback, then end your turn. Do not call `ask` or `propose` until the user writes again; then update the plan from their message.
{% else %}
Plan {{title}} was not approved, and plan mode is off. Do not call `propose`; wait for the user.
{% endif %}
