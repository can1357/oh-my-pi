The child finished before this failure: {% if aborted %}aborted{% if abortReason %} ({{abortReason}}){% endif %}{% else %}exit {{exitCode}}{% if error %} ({{error}}){% endif %}{% endif %}.
{% if outputPath %}
Its output is at `agent://{{id}}` ({{outputPath}}); read it before rerunning this work.
{% else %}
It wrote no output artifact.
{% endif %}
