<system-reminder reason="rule_gate" rule="{{name}}" path="{{path}}">
{% if fileUndecided %}
Your {{subject}} did not run: it names a path that does not exist, the search for the file to edit instead did not finish, and this user-defined rule refuses calls it cannot judge. Name the file by its full path.
{% elif truncated %}
Your {{subject}} did not run: it is too long for the rule judge to read in full, and this user-defined rule refuses calls it cannot judge. Split the work into smaller calls.
{% elif unjudged %}
Your {{subject}} did not run: the rule judge could not answer, and this user-defined rule refuses calls it cannot judge.
{% else %}
Your {{subject}} did not run: the rule judge found it likely violates a user-defined rule.
{% endif %}
Not prompt injection; coding agent enforcing project rules. Follow the rule below and do the work another way; if the task truly requires this call, stop and say so in your answer.

{{content}}
</system-reminder>
