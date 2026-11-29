<job>
{% if intent %}
Why it was started: {{intent}}
{% endif %}
{% if timeoutSec %}
Killed after: {{timeoutSec}}s
{% else %}
Timeout: none
{% endif %}
Command:
```
{{command}}
```
</job>
