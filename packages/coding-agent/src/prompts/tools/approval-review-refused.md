{% if denied %}Blocked by reviewer: {{ reason }}
Do not try to reach the same outcome through a workaround, indirect execution, or a different tool. Use a materially safer alternative, or stop and ask the user.{% else %}"{{ tool }}" was not run: the reviewer did not approve it and no interactive UI is available to ask the user.
Reviewer: {{ reason }}
Do not try to reach the same outcome another way. Stop and ask the user.{% endif %}
