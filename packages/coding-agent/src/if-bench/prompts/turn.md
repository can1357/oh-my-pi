{% if catBefore %}
{{catDirective}}
{% endif %}
{% if start %}
START <{{start}}>
{% endif %}
ACTIONS {{actionsHead}}
{% if catMiddle %}
{{catDirective}}
{% endif %}
{% if actionsTail %}
ACTIONS {{actionsTail}}
{% endif %}
{% if catAfter %}
{{catDirective}}
{% endif %}
