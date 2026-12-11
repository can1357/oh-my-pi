<job>
{% if command %}
Background bash job. Command:
```
{{ command }}
```
{% endif %}
{% if task %}
Background subagent. Its assignment (excerpt):
```
{{ task }}
```
{% endif %}
{% if intent %}
Why it was started: {{ intent }}
{% endif %}
{% if watch %}
What the subagent says to watch: {{ watch }}
{% endif %}
{% if stage %}
Its current stage: {{ stage }}
{% endif %}
</job>

<sources>
{% for source in sources %}
## `{{ source.id }}` — {{ source.label }}
{{ source.lines }} lines so far ({{ source.size }}).{% if source.omitted %} {{ source.omitted }} not shown: the middle, and repeats of a line that differ only in numbers.{% endif %}
```
{% for line in source.head %}
{{ line }}
{% endfor %}
{% if source.tail %}
{% if source.omitted %}
[…]
{% endif %}
{% for line in source.tail %}
{{ line }}
{% endfor %}
{% endif %}
```
{% endfor %}
</sources>
{% if previous %}

A spec is already in place, but {{ previous.reason }}. Write a replacement that matches the lines above:
```json
{{ previous.spec }}
```
{% endif %}
{% if rejected %}

Your previous answer was rejected:
```json
{{ rejected.answer }}
```
Problems:
{% for error in rejected.errors %}
- {{ error }}
{% endfor %}
Fix every problem and call `respond` again.
{% endif %}
