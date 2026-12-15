{% if systemPromptCustomization %}
{{systemPromptCustomization}}

{% endif %}
{{customPrompt}}
{% if skills %}

{% if skillListing == "names-only" %}
Skills are specialized knowledge. If a skill applies, you MUST read `skill://<name>` before proceeding.
<skills>
{% for skill in skills %}
- {{ skill.name }}
{% endfor %}
</skills>
{% else %}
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
Inline tags `<TAG id="N" …/>` (`IMG`, `VID`, `ATT`, `MDL`, `SEC`) are cited as `$$<TAG><N>$$`. Pass `$$SEC<N>$$` (or older keyed placeholders) verbatim to tools; substituted at tool execution — NEVER guess, inspect, or decode them.
</redacted-content>
{% endif %}
{% if resultShaping %}

{{resultShaping}}
{% endif %}
