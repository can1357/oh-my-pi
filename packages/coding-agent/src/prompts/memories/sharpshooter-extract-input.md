{% if previousHuman %}
<previous-user-message purpose="referent context only, never evidence">
{{previousHuman}}
</previous-user-message>
{% endif %}
{% if assistantContext %}
<assistant-context purpose="referent context only, never evidence">
{{assistantContext}}
</assistant-context>
{% endif %}
<user-prompt>
{{prompt}}
</user-prompt>
