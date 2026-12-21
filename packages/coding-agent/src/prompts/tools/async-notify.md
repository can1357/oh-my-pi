<system-notice>
{% for report in reports %}
{% if report.service %}Supervised process {{ report.id }}{% else %}Background job {{ report.id }} ({{ report.command }}){% endif %} {% if report.running %}is still running{% else %}has since ended{% endif %}. Its output matched /{{ report.pattern }}/:
{% for line in report.lines %}
{{ line }}
{% endfor %}
{% if report.omitted %}
… plus {{ report.omitted }} not shown; read proc://{{ report.id }} for the output.
{% endif %}
{% if report.stopped %}
It matched too often: `notify` is off for it and later matches are not reported.
{% endif %}
{% endfor %}
</system-notice>
