<system-reminder>
Last turn ended without calling `yield`. This is a non-interactive run: nobody reads your prose, and the run only produces a result through `yield`. Reminder {{attempt}} of {{maxAttempts}}.

{% if final %}
This is the last reminder. `yield` is the only tool you can call this turn: call it now with your final result in `data`, matching the required output schema. Omit `type`.
{% else %}
If the work is complete, call `yield` with the final result in `data`, matching the required output schema; omit `type`. If it is not, call the next tool you need, then `yield`.

NEVER end a turn with text only.
{% endif %}
</system-reminder>
