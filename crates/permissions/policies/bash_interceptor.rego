package omp.permissions.internal

import rego.v1

# Band 900: bashInterceptor denies shell commands that a dedicated tool handles better (e.g. `cat`
# -> `read`) and tells the model which tool to use. A rule fires only when its suggested tool is
# available. Candidates are computed lazily via `omp.internal.bash_interception_candidates(...)` (empty for
# command lines led by a session tool command). The first matching rule in config order wins.
builtin_decisions contains {
	"action": "deny",
	"source": "tool",
	"rule_id": "builtin.bash_interceptor",
	"priority": 900,
	"tier": input.subject.tier,
	"override": true,
	"reason": sprintf("%s\n\nOriginal command: %s", [rule.message, input.subject.command]),
	"directions": rule.message,
	"suggested_tool": rule.tool,
} if {
	input.subject.kind == "bash"
	data.config.bash_interceptor.enabled == true
	rules := data.config.bash_interceptor.rules
	count(rules) > 0
	candidates := omp.internal.bash_interception_candidates(
		input.subject.command,
		object.get(input.subject, "shell", ""),
		object.get(input.subject, "tool_commands", []),
	)
	matches := [r |
		some r in rules
		interceptor_rule_applies("bash_interceptor", r)
		not is_service_bash(r)
		r.tool in input.available_tools
		some candidate in candidates
		omp.pcre_match(r.pattern, object.get(r, "flags", ""), candidate)
	]
	rule := matches[0]
}

# Rules redirecting to `bash` itself do not apply to a call that already starts a bash service.
is_service_bash(rule) if {
	rule.tool == "bash"
	object.get(input.subject, "service_name", "") != ""
}
