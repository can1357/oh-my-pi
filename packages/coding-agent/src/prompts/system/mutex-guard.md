Blocked: this call needs mutex `{{mutex}}`, and you do not hold it.
{% if holder %}Held by {{holder}}.{% if waiters %} {{waiters}} waiting.{% endif %}{% else %}It is free.{% endif %}
{% if canAcquire %}Run `mutex acquire --name {{mutex}} --reason "<what you will do>"`, repeat this call once the mutex is yours, and `mutex release --name {{mutex}}` when the resource is free again.{% else %}You have no `mutex` tool and cannot take it yourself. Ask your parent agent, or the operator, to acquire `{{mutex}}` for you, then repeat this call.{% endif %}
{% if message %}

{{message}}
{% endif %}
