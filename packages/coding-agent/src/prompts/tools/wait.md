Wait only when blocked with nothing else to do.
Blocks on background jobs/services you started, or on the answer to a question you sent this run{% if subagent %}, or on your parent's next message{% endif %}.
Nothing you started running and no answer owed? Returns at once; so does a wait on an agent that is idle with nothing to wake it, or that is waiting on you.
- MUST wait only on your own jobs/services, or rarely the answer to a question that blocks you.
- Call `wait` alone for a message. In a batch it only blocks on jobs or services.
- NEVER wait for another agent's progress or for messages nobody owes you.
- Agent you wait on is waiting on you? Answer it first.
- Result in, other jobs still running? SHOULD act on it before waiting again.
- Local job? `wait` watches it, including `cmd &`. NEVER start a `pgrep`, `kill -0` or `sleep; check` poll.
- An elapsed wait shows only new complete output lines: `<tail src="…" offset=N>` starts at source line N. `read` the source for skipped lines; no `sleep; tail` check.
- Need a specific external PID to exit? Run `pidwait -p PID` once with a finite timeout. For remote state use its blocking watcher (e.g. `gh run watch`); only if none exists, use one bounded remote check in bash. NEVER ask the user to check back later.
{% if endTurn %}
- Nothing left but an expected result or reply? End your turn; its arrival wakes you. Need the result before you can answer? Use `wait`.
{% elif untilNews %}
- A wait on your own jobs/services returns only once one finishes or a message arrives.
- A wait for a reply returned with nothing new and nothing else is left? Call `wait` right away with no other tool call.
{% elif ladder %}
- A wait returned with nothing new and nothing else is left? Call `wait` right away with no other tool call: it then blocks up to {{longest}}, longer with a long-lived prompt cache.
{% else %}
- A wait returned with nothing new and nothing else is left? Call `wait` right away with no other tool call: it then blocks up to {{longest}} on your jobs/services.
{% endif %}
{% if externalHost %}Need a shell child's result before your final answer? `wait` now; it will not keep the run open.{% else %}Results and messages auto-deliver; quick unattended successes stay in `proc://`.{% endif %}
