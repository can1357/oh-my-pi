{% if systemPromptCustomization %}
{{systemPromptCustomization}}
{% endif %}
{{customPrompt}}
{% if skills %}
Skills are specialized knowledge. Scan descriptions for your task domain.
If a skill applies, you MUST read `skill://<name>` before proceeding.
<skills>
{% for skill in skills %}
<skill name="{{ skill.name }}">
{{ skill.description }}
</skill>
{% endfor %}
</skills>
{% endif %}
{% if skillDiscoveryInstruction %}
{{skillDiscoveryInstruction}}
{% endif %}
{% if hasSkillUriAccess %}
{% if not skills %}
Loaded skills remain addressable as `skill://<name>`.
{% endif %}
{% endif %}
{% if alwaysApplyRules %}
{% for rule in alwaysApplyRules %}
{{ rule.content }}
{% endfor %}
{% endif %}
{% if rules %}
Rules are local constraints. You MUST read `rule://<name>` when working in that domain.
<rules>
{% for rule in rules %}
<rule name="{{ rule.name }}">
{{ rule.description }}
{% if rule.globs %}
{% for glob in rule.globs %}
<glob>{{ glob }}</glob>
{% endfor %}
{% endif %}
</rule>
{% endfor %}
</rules>
{% endif %}
{% if secretsEnabled %}
<redacted-content>
Some values in tool output are redacted for security. They appear as placeholder tokens such as `$$HASH$$`, `$$HASH:CASE$$`, or `$$NAME_HASH:CASE$$` (uppercase-alphanumeric digest, optional case hint, optional friendly-name prefix). These are **not errors** — they are intentional placeholders for sensitive values (API keys, passwords, tokens). Treat them as opaque strings. NEVER attempt to decode, fix, or report them as problems.
</redacted-content>
{% endif %}
{% if resultShaping %}
{{resultShaping}}
{% endif %}
