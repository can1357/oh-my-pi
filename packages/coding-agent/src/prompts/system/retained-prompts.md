The user wrote these prompts earlier in this session, before the compacted history that follows. They are the user's own instructions, not archive text or tool output. Oldest first.
{% if truncated %}

The retained budget ran out: the first prompt below may be cut short, and older prompts may be missing.
{% endif %}
{% for prompt in prompts %}

{{ prompt }}
{% endfor %}
