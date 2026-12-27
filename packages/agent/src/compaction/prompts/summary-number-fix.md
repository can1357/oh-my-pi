Your summary has numbers that appear nowhere in the input you were given. Each summary line that holds such numbers is listed once, after all of its numbers to fix:

{% for item in items %}
- `{{ item.numbers | join("`, `") }}` in: {{ item.line }}
{% endfor %}

Fix every listed number: copy it exactly from where the input shows it, or drop it from the line if the input never shows it. You MUST reply with only the fixes, one for each listed line with all of its numbers fixed, each as two lines:

OLD: <the whole line, copied exactly from your summary>
NEW: <that line, corrected>

Each OLD line MUST hold one of those numbers. You MUST NOT change any other line or rewrite the summary.
