# Fix a bug in `{{filename}}`

{% if kind == "case-label" %}
In this file's `switch`, the value in `{{label}}` must be handled exactly like the case after it: add a fall-through `{{label}}` label directly before `{{before}}`.
{% elif kind == "duplicate-block" %}
The block starting with `{{head}}` appears twice in a row — the second copy is a copy-paste accident. Delete the second copy and keep the first.
{% elif kind == "move-block" %}
The block starting with `{{head}}` was moved to the wrong place — it currently sits after `{{currentPrev}}`. Move it back so it comes directly before `{{destination}}`.
{% elif kind == "wrap-if" %}
A leftover debugging wrapper is redundant: remove the `if (true) {` on line {{wrapperLine}} together with its closing brace, and dedent the wrapped body one level.
{% elif kind == "swap-blocks" %}
Two adjacent blocks are in the wrong order: the block starting with `{{secondHead}}` belongs before the block starting with `{{firstHead}}`. Swap the two blocks.
{% elif kind == "swap-lines" %}
Two adjacent statements are in the wrong order: `{{secondHead}}` belongs before `{{firstHead}}`. Swap the two statements.
{% elif kind == "swap-if-else" %}
The branch bodies of `{{condition}}` are swapped: the current `else` body belongs under the `if`, and vice versa. Swap the two branch bodies.
{% endif %}

After the fix, the affected {% if hunkCount > 1 %}regions must{% else %}region must{% endif %} read exactly:
{% for hunk in hunks %}
{% if hunk.startLine %}

Around line {{ hunk.startLine }}:
{% endif %}

{{fence}}{{language}}
{{ hunk.newCode }}
{{fence}}
{% endfor %}

Make exactly this change; do not modify anything else.
