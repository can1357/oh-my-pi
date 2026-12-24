{% if stale %}
Plan mode changed during review. This proposal was not approved. Wait for the user before taking further action.
{% elif noForm %}
Plan approval needs a client that can show a confirmation form, and this client cannot. Plan mode stays on. Do not call propose again. Show the plan to the user in your reply, and ask them to switch the session to Default mode in the client to start implementation.
{% else %}
Plan refinement requested. Update the plan file, then submit {{title}} with `propose` again when ready.
{% endif %}
