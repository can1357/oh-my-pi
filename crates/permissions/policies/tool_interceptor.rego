# toolInterceptor: user rules that redirect a non-bash tool call to a better tool or block it.
# A rule matches by tool name glob (`tools`), regex over the call's arguments (`pattern`), and/or
# an LLM judge question (`question`); `whenPolicy` limits it to calls whose decision without the
# interceptor would be allow/prompt/deny; `suggestedTool` must be available for the rule to apply.

package omp.permissions.internal

import rego.v1

# Names a `tools` glob may match: the tool name, its aliases, and its legacy policy name.
tool_name_candidates contains input.subject.name

tool_name_candidates contains a if {
	some a in object.get(input.subject, "aliases", [])
}

tool_name_candidates contains p if {
	p := non_empty_string_field(input.subject, "legacy_policy_name")
}

non_empty_string_field(obj, key) := val if {
	val := object.get(obj, key, null)
	is_string(val)
	val != ""
}

string_list_field(obj, key) := [s | some s in val; is_string(s)] if {
	val := object.get(obj, key, null)
	is_array(val)
} else := [val] if {
	val := object.get(obj, key, null)
	is_string(val)
}

# A rule without `tools` (or with `tools: null`, `""`, or `[]`) applies to every tool.
tool_rule_matches_name(rule) if {
	raw := object.get(rule, "tools", null)
	raw == null
}

tool_rule_matches_name(rule) if {
	raw := object.get(rule, "tools", null)
	raw == ""
}

tool_rule_matches_name(rule) if {
	is_array(object.get(rule, "tools", null))
	count(string_list_field(rule, "tools")) == 0
}

tool_rule_matches_name(rule) if {
	some pat in string_list_field(rule, "tools")
	some n in tool_name_candidates
	omp.glob_star(pat, n)
}

# Base policy for `whenPolicy`: the caller-supplied value if any, else the winner of the candidates
# scored without interceptors (see internal.rego), mapped to allow/prompt/deny.
action_to_policy := {
	"approve": "allow",
	"deny": "deny",
	"prompt": "prompt",
	"nudge": "prompt",
}

effective_base_policy := expected if {
	expected := non_empty_string_field(input.subject, "base_policy")
} else := "prompt" if {
	count(object.get(input, "provider_safety_checks", [])) > 0
} else := action_to_policy[winner.action] if {
	winner := winning_candidate(pre_interceptor_candidates)
} else := "prompt"

# A rule without `whenPolicy` (or with `whenPolicy: null`) applies regardless of base policy.
rule_when_ok(rule) if {
	object.get(rule, "whenPolicy", null) == null
}

rule_when_ok(rule) if {
	effective_base_policy in string_list_field(rule, "whenPolicy")
}

# A rule with non-empty `suggestedTool` applies only when that tool is available.
suggested_ok(rule) if {
	not non_empty_string_field(rule, "suggestedTool")
}

suggested_ok(rule) if {
	suggested := non_empty_string_field(rule, "suggestedTool")
	suggested in input.available_tools
}

# Primary string arguments and full serialized args matched by `toolInterceptor` patterns.
tool_has_dedicated_candidate if {
	input.subject.name == "eval"
	is_object(input.args)
	non_empty_string_field(input.args, "code")
}

tool_has_dedicated_candidate if {
	input.subject.name == "bash"
	is_object(input.args)
	non_empty_string_field(input.args, "command")
}

tool_raw_candidate_strings contains val if {
	input.subject.name == "eval"
	is_object(input.args)
	val := non_empty_string_field(input.args, "code")
}

tool_raw_candidate_strings contains val if {
	input.subject.name == "bash"
	is_object(input.args)
	val := non_empty_string_field(input.args, "command")
}

tool_raw_candidate_strings contains input.args if {
	not tool_has_dedicated_candidate
	is_string(input.args)
	input.args != ""
}

tool_raw_candidate_strings contains val if {
	not tool_has_dedicated_candidate
	is_object(input.args)
	some key in ["code", "command", "input", "content", "path", "query"]
	val := non_empty_string_field(input.args, key)
}

tool_raw_candidate_strings contains serialized if {
	not tool_has_dedicated_candidate
	is_object(input.args)
	serialized := json.marshal(object.remove(input.args, ["i"]))
	serialized != ""
	serialized != "{}"
}

tool_candidate_strings contains s if {
	some s in tool_raw_candidate_strings
}

tool_candidate_strings contains trimmed if {
	some s in tool_raw_candidate_strings
	trimmed := trim_space(s)
	trimmed != ""
}

tool_candidate_matches(rule) if {
	pat := non_empty_string_field(rule, "pattern")
	flags := object.get(rule, "flags", "")
	is_string(flags)
	some candidate in tool_candidate_strings
	omp.pcre_match(pat, flags, candidate)
}

# A rule without non-empty `pattern` matches any arguments (question-only rules rely on the judge).
rule_pattern_ok(rule) if {
	not non_empty_string_field(rule, "pattern")
}

rule_pattern_ok(rule) if tool_candidate_matches(rule)

rule_has_condition(rule) if non_empty_string_field(rule, "pattern")
rule_has_condition(rule) if non_empty_string_field(rule, "question")

# Speculative launch veto: never start a call early while any applicable toolInterceptor rule
# targets this tool, since partially streamed arguments may not contain the matching text yet.
interceptor_decisions contains {
	"action": "deny",
	"source": "tool",
	"rule_id": "builtin.tool_interceptor_speculation",
	"priority": 850,
	"tier": input.subject.tier,
	"reason": "active tool interceptor rule",
} if {
	input.channel == "speculation"
	data.config.tool_interceptor.enabled == true
	some rule in data.config.tool_interceptor.rules
	interceptor_rule_applies("tool_interceptor", rule)
	rule_has_condition(rule)
	tool_rule_matches_name(rule)
	suggested_ok(rule)
	rule_when_ok(rule)
}

suggested_tool_field(rule) := {"suggested_tool": suggested} if {
	suggested := non_empty_string_field(rule, "suggestedTool")
} else := {}

tool_interceptor_active if {
	data.config.tool_interceptor.enabled == true
	not input.acp_bypass
}

tool_rule_applicable_in_layer(rule) if {
	interceptor_rule_applies("tool_interceptor", rule)
}

tool_rule_applicable_in_layer(rule) if {
	data.layer == "project"
	effective_base_policy == "prompt"
	authority_effective_mode == "yolo"
	"prompt" in string_list_field(rule, "whenPolicy")
}

tool_rule_applicable(rule) if {
	tool_rule_applicable_in_layer(rule)
	tool_rule_matches_name(rule)
	suggested_ok(rule)
	rule_when_ok(rule)
}

tool_pattern_only_match_indices := [i |
	some i, r in data.config.tool_interceptor.rules
	not non_empty_string_field(r, "question")
	tool_rule_applicable(r)
	tool_candidate_matches(r)
]

# Band 850: pattern-only rules deny with the rule's message as directions (first matching rule in
# config order). Skipped for ACP-preapproved calls.
interceptor_decisions contains object.union(
	{
		"action": "deny",
		"source": "tool",
		"rule_id": "builtin.tool_interceptor",
		"priority": 850,
		"tier": input.subject.tier,
		"reason": rule.message,
		"directions": rule.message,
	},
	suggested_tool_field(rule),
) if {
	tool_interceptor_active
	count(tool_pattern_only_match_indices) > 0
	rule := data.config.tool_interceptor.rules[tool_pattern_only_match_indices[0]]
}

tool_judge_index_precedes_pattern_deny(_) if {
	count(tool_pattern_only_match_indices) == 0
}

tool_judge_index_precedes_pattern_deny(i) if {
	i < tool_pattern_only_match_indices[0]
}

# Rules with a `question` (alone or combined with a pattern) become judge checks: the host asks the
# judge, and a match above `threshold` (default 0.7) denies with the rule's message.
# Only question rules earlier than the first matching pattern-only rule are emitted, preserving
# first-blocking-rule config order while using the pattern-only match as fallback.
internal_judge_checks contains {
	"id": sprintf("builtin.tool_interceptor.%s.%06d", [data.layer, i]),
	"question": q,
	"threshold": object.get(rule, "threshold", 0.7),
	"on_match": object.union(
		{
			"action": "deny",
			"reason": rule.message,
			"directions": rule.message,
		},
		suggested_tool_field(rule),
	),
} if {
	tool_interceptor_active
	some i, rule in data.config.tool_interceptor.rules
	tool_judge_index_precedes_pattern_deny(i)
	q := non_empty_string_field(rule, "question")
	tool_rule_applicable(rule)
	rule_pattern_ok(rule)
}
