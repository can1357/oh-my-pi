# Fix a bug in `{{filename}}`

{% if name == "swap-comparison" %}
A comparison operator is subtly wrong.
{% elif name == "swap-equality" %}
An equality operator is inverted.
{% elif name == "swap-logical" %}
A boolean operator is incorrect.
{% elif name == "remove-negation" %}
A logical negation (`!`) was accidentally removed.
{% elif name == "swap-increment-decrement" %}
An increment/decrement operator points the wrong direction.
{% elif name == "swap-arithmetic" %}
An arithmetic operator was swapped.
{% elif name == "flip-boolean" %}
A boolean literal is inverted.
{% elif name == "remove-optional-chain" %}
Optional chaining was removed from a property access.
{% elif name == "swap-call-args" %}
Two arguments in a call are swapped.
{% elif name == "swap-nullish" %}
A nullish coalescing operator was swapped.
{% elif name == "swap-regex-quantifier" %}
A regex quantifier was swapped, changing whitespace matching.
{% elif name == "unicode-hyphen" %}
A string literal contains a lookalike unicode dash.
{% elif name == "off-by-one" %}
A numeric boundary has an off-by-one error.
{% elif name == "duplicate-line-flip" %}
One copy of a line that repeats elsewhere in this file was altered.
{% elif name == "composite-multi-edit" %}
This file contains several small, unrelated single-line bugs.
{% endif %}
{% if functionName %}

The bug is in the `{{functionName}}` function.
{% endif %}
{% if region == "top" %}

The bug is near the top of the file.
{% endif %}
{% if region == "middle" %}

The bug is around the middle of the file.
{% endif %}
{% if region == "end" %}

The bug is near the end of the file.
{% endif %}
{% for hunk in hunks %}
{% if hunkCount > 1 %}

## Change {{ loop.index }}
{% endif %}

{% if hunk.isDelete %}Delete this block{% if hunk.startLine %} (starting on line {{hunk.startLine}}){% endif %}:{% else %}Replace this{% if hunk.startLine %} (starting on line {{hunk.startLine}}){% endif %}:{% endif %}

{{fence}}{{language}}
{{hunk.oldCode}}
{{fence}}
{% if not hunk.isDelete %}

with:

{{fence}}{{language}}
{{hunk.newCode}}
{{fence}}
{% endif %}
{% endfor %}

{% if nightmare %}This file contains near-identical code in multiple places — edit exactly the block shown and nothing else.{% else %}Make exactly this change; do not modify anything else.{% endif %}
