The previous turn was cancelled before the tool transport deadline while the host continued running `{{ toolName }}`. That execution has now finished. This is its actual result; do not repeat the completed call.
<tool_result id="{{ toolCallId }}" name="{{ toolName }}"{% if isError %} error="true"{% endif %}>
