These numbers in your summary appear nowhere in the input you were given. Each is listed with the summary line that holds it:

{% for item in items %}
- `{{ item.number }}` in: {{ item.line }}
{% endfor %}

Fix each one on its line: copy the number exactly from where the input shows it, or drop the number from the line if the input never shows it. You MUST reply with only the fixes, each as two lines:

OLD: <the whole line, copied exactly from your summary>
NEW: <that line, corrected>

Each OLD line MUST hold one of those numbers. You MUST NOT change any other line or rewrite the summary.
