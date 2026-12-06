Wait only when blocked with nothing else to do.
Blocks on background jobs/services you started, or on the answer to a question you sent this run{% if subagent %}, or on your parent's next message{% endif %}.
Nothing you started running and no answer owed? Returns at once; so does a wait on an agent that is idle with nothing to wake it, or that is waiting on you.
- MUST wait only on your own jobs/services, or rarely the answer to a question that blocks you.
- NEVER wait for another agent's progress or for messages nobody owes you.
- Agent you wait on is waiting on you? Answer it first.
- Result in, other jobs still running? SHOULD act on it before waiting again.
- Waiting on something no job of yours reports (a CI run, a deploy, a set time)? Start one async `bash` watcher that exits once it holds (`until <check>; do sleep 60; done`), its `timeout` the longest wait worth having, then {% if resultsWake %}end your turn: its finish starts your next one{% else %}call `wait`: its finish ends the wait{% endif %}. NEVER ask the user to check back later instead.
{% if endTurn %}
- Nothing left but waiting on your own jobs/services or an owed reply? End your turn instead: each of their results and messages starts your next turn.
{% else %}
{% if resultsWake %}
- Nothing left but waiting on your own jobs? End your turn instead: each of their results starts your next turn.
- Only a service of yours left to wait on? Its finish starts no turn in this run: call `wait`, and call it again right away while the service runs.
{% elif untilNews %}
- A wait on your own jobs/services returns only once one finishes or a message arrives.
{% else %}
- A wait on your own jobs/services returns once one finishes, a message arrives, or {{longest}} pass{% if ladder %} (longer with a long-lived prompt cache){% endif %}. Still running then and nothing else left? Call `wait` again right away.
{% endif %}
- A wait for a reply returned with nothing new and nothing else is left? Call `wait` right away with no other tool call: it then blocks up to {{replyLongest}}, longer with a long-lived prompt cache.
{% endif %}
Results and messages auto-deliver. NEVER poll while work remains.
