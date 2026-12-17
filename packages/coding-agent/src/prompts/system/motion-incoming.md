Motion #{{id}} from {{mover}}{% if mutex %}, to take mutex `{{mutex}}`{% endif %}:

{{text}}

Every other session must answer before it goes ahead: {% if others == 0 %}only this session is{% else %}this session and {{others}} more are{% endif %} asked. Check what your session has in flight (this turn's work, subagents, background jobs, anything running on the resource), then answer with one of:
- `motion vote --id {{id}} --vote aye`: nothing of yours is in the way.
- `motion vote --id {{id}} --vote hold --reason "<what is in flight, how long>"`: let me finish first. Vote `aye` once it is done.
- `motion vote --id {{id}} --vote nay --reason "<why not, and what would change it>"`: it must not happen now.

Your other tool calls are refused until you answer.
