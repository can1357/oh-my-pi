{% if denied %}Blocked by reviewer: {{ reason }}
You must not try for the same outcome through a workaround, through indirect execution or through getting around the policy. Go ahead only with an alternative that is materially safer, or if the user, after being told of the risk, explicitly approves the action. Otherwise, stop and ask the user for input.{% elif timedOut %}"{{ tool }}" was not run: the reviewer did not approve it before the deadline, and no interactive UI is available to ask the user.
Reviewer: {{ reason }}
Do not presume from the timeout alone that this action is unsafe. One retry is allowed, or you can ask the user to guide you or to approve it explicitly.{% else %}"{{ tool }}" was not run: the reviewer did not approve it and no interactive UI is available to ask the user.
Reviewer: {{ reason }}
Do not try to reach the same outcome another way. Go on with work that does not need it, or stop and say what you need approved.{% endif %}
