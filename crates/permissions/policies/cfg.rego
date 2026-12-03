package omp.permissions.internal

import rego.v1

# cfg:// writes (agent changes to omp settings). Every write needs an interactive UI and the user's
# consent, which can be remembered for the session. Rules sit above mode defaults, so yolo does not
# skip them.

# Band 900: no UI to ask the user, so deny.
builtin_decisions contains {
	"action": "deny",
	"source": "builtin",
	"rule_id": "builtin.cfg_no_ui",
	"priority": 900,
	"tier": "write",
	"reason": "cfg:// writes require an interactive UI.",
} if {
	data.layer == "operator"
	input.subject.kind == "cfg"
	not input.has_ui
}

# A session grant for persistent (`save`) writes also covers session-only writes; a session-only
# grant covers only session-only writes.
cfg_grant_covers(fact) if fact.save == true
cfg_grant_covers(_) if not input.subject.save

cfg_grant_matched if {
	input.subject.kind == "cfg"
	some g in input.grants
	g.scope == "session"
	g.fact.kind == "cfg"
	cfg_grant_covers(g.fact)
}

# Band 500: a matching session grant approves.
builtin_decisions contains {
	"action": "approve",
	"source": "builtin",
	"rule_id": "builtin.cfg_grant",
	"priority": 500,
	"tier": "write",
} if {
	cfg_grant_matched
}

# Band 400: otherwise prompt, offering "Allow for this session" for this kind of write. Operator
# layer only: it does not depend on project config.
builtin_decisions contains {
	"action": "prompt",
	"source": "builtin",
	"rule_id": "builtin.cfg_prompt",
	"priority": 400,
	"tier": "write",
	"override": true,
	"prompt": {
		"cacheable": false,
		"options": [{
			"id": "cfg_session",
			"label": "Allow for this session",
			"grants": [{
				"scope": "session",
				"key": sprintf("cfg:%v", [input.subject.save]),
				"fact": {"kind": "cfg", "save": input.subject.save},
			}],
		}],
	},
} if {
	data.layer == "operator"
	input.subject.kind == "cfg"
	input.has_ui
	not cfg_grant_matched
}
