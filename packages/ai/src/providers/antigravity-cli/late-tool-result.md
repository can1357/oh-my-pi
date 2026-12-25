The previous turn stopped while the host was still running `{{ toolName }}`. That execution has now finished. This is its actual result; do not repeat the completed call.
<tool_result id="{{ toolCallId }}" name="{{ toolName }}"{% if isError %} error="true"{% endif %}>
