{% if timeoutSeconds %}[direnv: {{ envrc }} timed out after {{ timeoutSeconds }}s; ran without its environment]{% else %}[direnv: {{ envrc }} failed to load; ran without its environment]{% endif %}
