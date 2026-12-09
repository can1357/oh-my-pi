package omp.permissions.internal

import rego.v1

# Band 350: desktop control (`computer.control`) asks per call even in yolo, since it ranks above mode
# defaults and grants. `tools.approval["computer.control"]: allow` turns it off; higher-band approvals
# (custom rules, capabilities, ACP pre-approval) also outrank it. Operator layer only: it does not
# depend on project config.
builtin_decisions contains {
	"action": "prompt",
	"source": "builtin",
	"rule_id": "builtin.computer_control_prompt",
	"priority": 350,
	"tier": input.subject.tier,
	"override": true,
	"prompt": {"cacheable": false, "options": []},
} if {
	data.layer == "operator"
	input.subject.kind == "capability"
	input.subject.name == "computer.control"
}
