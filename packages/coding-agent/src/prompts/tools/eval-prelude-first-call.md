<system-notice id="prelude-guide">
{% for guide in guides %}
`{{ guide.name }}` guide (sent once per conversation; full reference at `help://eval/{{ guide.name }}`):
{{ guide.guide }}
{% endfor %}
</system-notice>
