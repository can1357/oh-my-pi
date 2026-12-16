Write is limited to `agent://` messages.

Use it to reply to the lead and coordinate with peers:

- `path` `agent://<id>` with the message text in `content` sends a message to that agent.
{% if not subagent %}- `path` `agent://all` broadcasts the message to every peer.
{% endif %}
Files and other internal URLs are rejected. You are a read-only agent: report file changes as text in your messages instead of writing them.
