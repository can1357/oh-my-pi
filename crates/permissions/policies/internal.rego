# Internal decision engine for `package omp.permissions`.
#
# Collects decisions from every built-in and custom source, scores them by priority band and action
# strictness, validates custom rules and capabilities, and produces the final `decision` and
# `eval_result` consumed by Rust.
#
# Priority bands (highest wins; within a band, deny > prompt > nudge > approve):
#   1000  Provider safety checks (enforced in Rust after layering)
#    950  Tool-declared hard denies (`tool_hint`), `tools.approval: deny`            modes.rego
#    900  `bashInterceptor`, `bash.patterns: deny`, `cfg://` no-UI, custom `deny`   bash_*.rego, cfg.rego
#    851  Capability `deny` (`permissions.capabilities`)                             internal.rego
#    850  ACP client pre-approval, `toolInterceptor`, fail-closed `policy_error`    modes.rego, tool_interceptor.rego
#    800  `tools.restrictedFolders`                                                 restricted_folders.rego
#    700  Custom `approve` / `prompt` / `nudge` rules (`±priority` in [651, 799])   internal.rego
#    650  Capability `approve` / `prompt` / `nudge` (`permissions.capabilities`)    internal.rego
#    600  Tool-hint override prompts, critical bash, `bash.patterns: prompt`        modes.rego, bash_*.rego
#    500  Tool-hint prompt/allow, `bash.patterns: allow`, `cfg://` grants           modes.rego, bash_patterns.rego, cfg.rego
#    400  `tools.approval: prompt | allow`, `cfg://` prompt                         modes.rego, cfg.rego
#    350  Desktop control (`computer.control`) prompt                               computer.rego
#    300  Active session and persistent grants                                      grants.rego
#    200  Approval mode defaults (`yolo`, `auto-allow`, `always-ask*`)              modes.rego

package omp.permissions.internal

import rego.v1
import data.omp.lib.cli

bash_cap_allowed_env_vars := object.get(object.get(data.authority, "bash", {}), "allowed_env_vars", [])

bash_assign_names_allowed(names) if {
	every name in names {
		name in bash_cap_allowed_env_vars
	}
}

bash_single_assign_names_allowed if {
	valid_single_command != null
	bash_assign_names_allowed(valid_single_command.assign_names)
}

bash_single_assign_names_allowed if {
	bash_analysis.non_posix
	bash_assign_names_allowed(object.get(object.get(bash_analysis, "non_posix_simple", {}), "assign_names", []))
}

mise_launcher_spec := {"mise": {"fixed_prefix": ["exec", "--"]}}

# Build a normalized `bash_commands` entry, transparently unwrapping `mise exec -- <cmd...>`
# through the same Rust launcher unwrapper used by `is_reinterpretable_argv`.
make_bash_command(idx, raw_argv, raw_globs) := object.union(
	object.remove(unwrapped, ["offset"]),
	{"index": idx},
) if {
	cli.command_basename(raw_argv[0]) == "mise"
	unwrapped := omp.internal.unwrap_launcher(raw_argv, raw_globs, mise_launcher_spec)
	unwrapped != null
	count(unwrapped.argv) > 0
} else := {
	"index": idx,
	"argv": raw_argv,
	"name": cli.command_basename(raw_argv[0]),
	"args": array.slice(raw_argv, 1, count(raw_argv)),
	"glob_indices": [x | some g in raw_globs; g > 0; x := g - 1],
	"name_is_glob": 0 in raw_globs,
}

all_and_clauses_simple if {
	bash_analysis.and_chain != null
	every clause in bash_analysis.and_chain {
		clause.simple != null
		clause.simple.expansion_free
		count(clause.simple.argv) > 0
	}
}

is_bash_subject if {
	input.subject.kind == "bash"
	not is_tool_command_line
}

# For allow-eligible single or `&&` commands, expose those exact command entries.
# For pipes, redirections, `;`, `||`, subshells, or command substitutions (where
# positive approval is already disabled), expose all AST `restriction_commands`
# so capability restrictions (`deny`/`prompt`/`nudge`) still fire.
base_bash_commands := [make_bash_command(0, valid_single_command.argv, object.get(valid_single_command, "glob_word_indices", []))] if {
	is_bash_subject
	bash_analysis.and_chain == null
	valid_single_command != null
	valid_single_command.expansion_free
	count(valid_single_command.argv) > 0
} else := [make_bash_command(0, bash_analysis.non_posix_argv, [])] if {
	is_bash_subject
	bash_analysis.and_chain == null
	bash_analysis.non_posix
	count(bash_analysis.non_posix_argv) > 0
	count(object.get(bash_analysis, "restriction_commands", [])) <= 1
} else := [
	make_bash_command(i, clause.simple.argv, object.get(clause.simple, "glob_word_indices", [])) |
	some i, clause in bash_analysis.and_chain
] if {
	is_bash_subject
	all_and_clauses_simple
} else := [
	make_bash_command(i, cmd_ref.argv, object.get(cmd_ref, "glob_word_indices", [])) |
	some i, cmd_ref in object.get(bash_analysis, "restriction_commands", [])
	count(cmd_ref.argv) > 0
] if {
	is_bash_subject
} else := []

unwrapped_restriction_commands := [
	object.union(object.remove(unwrapped, ["offset"]), {"index": neg_idx}) |
	some cmd in base_bash_commands
	effective_launcher_spec[lower(cmd.name)]
	shifted_globs := [sg | some g in cmd.glob_indices; sg := g + 1]
	candidates := omp.internal.unwrap_launcher_lenient(cmd.argv, shifted_globs, effective_launcher_spec)
	some cand_i, unwrapped in candidates
	count(unwrapped.argv) > 0
	unwrapped.offset > 0
	neg_idx := -1 - (cmd.index * 16) - cand_i
]

has_non_approve_capability_policy if {
	some _, entry in object.get(input, "capability_policies", {})
	capability_action(entry.policy) != "approve"
}

failed_launcher_unwrap_names contains cmd.name if {
	some cmd in base_bash_commands
	effective_launcher_spec[lower(cmd.name)]
	shifted_globs := [sg | some g in cmd.glob_indices; sg := g + 1]
	omp.internal.unwrap_launcher(cmd.argv, shifted_globs, effective_launcher_spec) == null
}

builtin_decisions contains {
	"action": "prompt",
	"source": "builtin",
	"rule_id": "builtin.launcher_unwrap_failed",
	"priority": 650,
	"override": true,
	"tier": input.subject.tier,
	"reason": sprintf("Launcher `%s` could not be strictly parsed to verify active capability restrictions.", [name]),
	"prompt": {"cacheable": false, "options": []},
} if {
	has_non_approve_capability_policy
	some name in failed_launcher_unwrap_names
}

bash_commands := array.concat(base_bash_commands, unwrapped_restriction_commands)
# Single allow-eligible command: emit all capabilities matched for clause 0.
derived_bash_capabilities contains cap if {
	is_bash_subject
	bash_analysis.and_chain == null
	is_simple_allow_eligible
	bash_single_assign_names_allowed
	some pair in data.omp.permissions.bash_command_capabilities
	pair[0] == 0
	cap := pair[1]
}

# Restrictions (deny/prompt/nudge) and invalid configured actions always fire on any parsed
# command — including pipelines, redirections, `;`, `||`, subshells, and mixed chains.
derived_bash_capabilities contains cap if {
	input.subject.kind == "bash"
	cap_policies := object.get(input, "capability_policies", {})
	some pair in data.omp.permissions.bash_command_capabilities
	cap := pair[1]
	entry := cap_policies[cap]
	capability_action(entry.policy) != "approve"
}

# Compound `&&` chain: emit all clause capabilities only when compound approval is enabled
# and every clause has allowlisted leading env vars plus at least one configured capability.
derived_bash_capabilities contains cap if {
	is_bash_subject
	compound_clauses_eligible(object.get(data.config, "bash", {}))
	count(bash_analysis.and_chain) > 0
	every i, clause in bash_analysis.and_chain {
		bash_assign_names_allowed(clause.simple.assign_names)
		bash_clause_has_permitted_capability(i)
	}
	some pair in data.omp.permissions.bash_command_capabilities
	cap := pair[1]
}

bash_clause_has_permitted_capability(idx) if {
	permitted := object.get(input, "permitted_capabilities", [])
	some pair in data.omp.permissions.bash_command_capabilities
	pair[0] == idx
	pair[1] in permitted
}

# Shared project-layer guard for bash_interceptor / tool_interceptor rules: skip rules
# already active unchanged in operator authority config so operator overrides stay effective.
interceptor_rule_applies(_, _) if {
	data.layer == "operator"
}

interceptor_rule_applies(section, rule) if {
	data.layer == "project"
	not authority_has_interceptor_rule(section, rule)
}

authority_has_interceptor_rule(section, rule) if {
	auth := data.authority[section]
	auth.enabled == true
	rule in auth.rules
}

# Internal candidate sets contributed to by the bundled modules in this package.
builtin_decisions contains x if {
	false
	x := {}
}

interceptor_decisions contains x if {
	false
	x := {}
}

internal_judge_checks contains x if {
	false
	x := {}
}

# Within the same priority band, stricter actions win: deny > prompt > nudge > approve.
action_weight := {
	"deny": 40,
	"prompt": 30,
	"nudge": 20,
	"approve": 10,
}

all_custom_raw_rules contains raw if {
	some raw in data.omp.permissions.decisions
}

all_custom_raw_rules contains raw if {
	some raw in data.omp.permissions.deny
}

all_custom_raw_rules contains raw if {
	some raw in data.omp.permissions.nudge
}

all_custom_raw_rules contains raw if {
	some raw in data.omp.permissions.prompt
}

all_custom_raw_rules contains raw if {
	some raw in data.omp.permissions.approve
}

# Custom rules take an optional numeric `priority` offset, clamped into their action's band:
# - deny: 900 + [-49, 49] = [851, 949]. Above restricted folders (800), ACP bypass and
#   toolInterceptor (850); below the Band 950 hard denies.
# - non-deny: 700 + [-49, 99] = [651, 799]. Above capabilities (650); below restricted folders (800).
custom_priority_for(action, raw) := 900 + min([max([object.get(raw, "priority", 0), -49]), 49]) if {
	action == "deny"
} else := 700 + min([max([object.get(raw, "priority", 0), -49]), 99])

# A `permissions.capabilities` entry is either an action string ("approve") or an object with an
# `action` plus optional decision fields (reason, directions, prompt, ...).
capability_action(raw) := raw if {
	is_string(raw)
} else := object.get(raw, "action", "") if {
	is_object(raw)
} else := ""
# Capability denies sit just above restricted folders and ACP bypass; other capability actions sit
# below custom rules, so a hand-written policy can refine a capability mapping.
capability_priority(action) := 851 if {
	action == "deny"
} else := 650

valid_override_pattern(pat) if {
	is_string(pat)
	pat != ""
}

has_invalid_overrides(raw) if {
	ov := raw.overrides
	not is_array(ov)
}

has_invalid_overrides(raw) if {
	ov := raw.overrides
	is_array(ov)
	some pat in ov
	not valid_override_pattern(pat)
}

# ---------------------------------------------------------------------------
# Fail-closed validation errors (single Band 850 emitter over `policy_error_reasons`)
# ---------------------------------------------------------------------------

policy_error_reasons contains sprintf("Custom %s decision must be an object: %v", [data.layer, raw]) if {
	some raw in all_custom_raw_rules
	not is_object(raw)
}

policy_error_reasons contains sprintf("Custom %s decision has invalid or missing action: %v", [data.layer, object.get(raw, "action", null)]) if {
	some raw in data.omp.permissions.decisions
	is_object(raw)
	not action_weight[object.get(raw, "action", "")]
}
invalid_custom_priority(raw) if {
	p := raw.priority
	not is_number(p)
}

invalid_custom_priority(raw) if {
	p := raw.priority
	is_number(p)
	round(p) != p
}

policy_error_reasons contains sprintf("Custom %s decision has non-numeric priority: %v", [data.layer, object.get(raw, "priority", null)]) if {
	some raw in all_custom_raw_rules
	invalid_custom_priority(raw)
}
policy_error_reasons contains sprintf("Capability %s.%s has invalid or missing action: %v", [data.layer, entry.source_cap, capability_action(entry.policy)]) if {
	some cap in data.omp.permissions.capabilities
	entry := object.get(input, "capability_policies", {})[cap]
	not action_weight[capability_action(entry.policy)]
}

policy_error_reasons contains sprintf("Custom %s decision has invalid overrides (expected non-empty string array): %v", [data.layer, object.get(raw, "overrides", null)]) if {
	some raw in all_custom_raw_rules
	has_invalid_overrides(raw)
}

policy_error_reasons contains sprintf("Policy %s suppress_rules contains invalid pattern (expected non-empty string): %v", [data.layer, pat]) if {
	some pat in data.omp.permissions.suppress_rules
	not valid_override_pattern(pat)
}

policy_error_reasons contains "Project policies cannot use `overrides` to suppress built-in rules." if {
	data.layer == "project"
	some raw in all_custom_raw_rules
	is_object(raw)
	"overrides" in object.keys(raw)
}

policy_error_reasons contains "Project policies cannot use `suppress_rules` to suppress built-in rules." if {
	data.layer == "project"
	count(data.omp.permissions.suppress_rules) > 0
}

builtin_decisions contains {
	"action": "prompt",
	"source": "error",
	"rule_id": "builtin.policy_error",
	"priority": 850,
	"override": true,
	"tier": input.subject.tier,
	"reason": reason,
	"prompt": {"cacheable": false, "options": []},
} if {
	some reason in policy_error_reasons
}

# Operator-only override patterns collected from custom decision `overrides` and `suppress_rules`.
operator_override_patterns contains pat if {
	data.layer == "operator"
	some raw in all_custom_raw_rules
	is_object(raw)
	ov := object.get(raw, "overrides", null)
	is_array(ov)
	some pat in ov
	valid_override_pattern(pat)
}

operator_override_patterns contains pat if {
	data.layer == "operator"
	some pat in data.omp.permissions.suppress_rules
	valid_override_pattern(pat)
}

# Built-in, interceptor, and capability deny/prompt/nudge candidates matching an operator
# override pattern are suppressed. Fail-closed errors (`source == "error"`) and custom
# operator rules (`custom_candidates`) are never suppressible.
candidate_overridden(c) if {
	data.layer == "operator"
	c.action in {"deny", "prompt", "nudge"}
	c.source != "error"
	some pat in operator_override_patterns
	omp.glob_star(pat, c.rule_id)
}

raw_custom_decisions contains raw if {
	some raw in data.omp.permissions.decisions
	is_object(raw)
}

raw_custom_decisions contains object.union(raw, {"action": "deny"}) if {
	some raw in data.omp.permissions.deny
	is_object(raw)
}

raw_custom_decisions contains object.union(raw, {"action": "nudge"}) if {
	some raw in data.omp.permissions.nudge
	is_object(raw)
}

raw_custom_decisions contains object.union(raw, {"action": "prompt"}) if {
	some raw in data.omp.permissions.prompt
	is_object(raw)
}

raw_custom_decisions contains object.union(raw, {"action": "approve"}) if {
	some raw in data.omp.permissions.approve
	is_object(raw)
}

# Custom rules from user/project/plugin policies.
custom_candidates contains d if {
	some raw in raw_custom_decisions
	not invalid_custom_priority(raw)
	act := raw.action
	action_weight[act]
	d := normalize_decision(raw, custom_priority_for(act, raw))
}
# The project layer applies a capability mapping only when project config introduced or changed it.
# Unchanged operator-inherited mappings (including denies) are already evaluated in the operator
# layer, so skipping them here preserves operator `overrides` / `suppress_rules`.
inherited_unchanged_capability(cap, source_cap, raw) if {
	cap in object.get(input, "inherited_capabilities", [])
	raw == object.get(object.get(data.authority, "capabilities", {}), source_cap, null)
}

capability_applies(_, _, _) if {
	data.layer == "operator"
}

capability_applies(cap, source_cap, raw) if {
	data.layer == "project"
	not inherited_unchanged_capability(cap, source_cap, raw)
}

# One candidate per detected capability that has a valid configured action.
capability_candidates contains d if {
	some cap in data.omp.permissions.capabilities
	entry := object.get(input, "capability_policies", {})[cap]
	act := capability_action(entry.policy)
	action_weight[act]
	capability_applies(cap, entry.source_cap, entry.policy)
	extra := capability_extra_fields(entry.policy)
	d := object.union(
		{
			"action": act,
			"source": data.layer,
			"rule_id": sprintf("capability.%s.%s", [data.layer, entry.source_cap]),
			"priority": capability_priority(act),
			"tier": input.subject.tier,
		},
		extra,
	)
}

capability_extra_fields(raw) := {k: v |
	is_object(raw)
	some k in {"reason", "directions", "suggested_tool", "nudge_key", "prompt"}
	v := raw[k]
}

normalize_decision(raw, prio) := object.union(
	{"tier": input.subject.tier},
	object.union(
		object.remove(raw, ["overrides", "source", "priority"]),
		{"source": data.layer, "priority": prio},
	),
)

pre_interceptor_candidates contains c if {
	some c in custom_candidates
}

pre_interceptor_candidates contains c if {
	some c in capability_candidates | builtin_decisions
	not candidate_overridden(c)
}

all_candidates contains c if {
	some c in custom_candidates
}

all_candidates contains c if {
	some c in capability_candidates | builtin_decisions
	not candidate_overridden(c)
}

all_candidates contains c if {
	some c in interceptor_decisions
	not candidate_overridden(c)
}

# Band first, then strictness. Exact score ties resolve by Rego's deterministic set order.
candidate_score(c) := (object.get(c, "priority", 0) * 100) + action_weight[c.action]

winning_candidate(candidates) := winners[0] if {
	best := max([candidate_score(c) | some c in candidates])
	winners := [c | some c in candidates; candidate_score(c) == best]
}

# No candidate: the operator layer fails safe to a prompt; the project layer abstains with an
# approve, which the combiner can never let loosen the operator decision.
base_decision := winners[0] if {
	best := max([candidate_score(c) | some c in all_candidates])
	winners := [c | some c in all_candidates; candidate_score(c) == best]
} else := {
	"action": "approve",
	"source": "project",
	"rule_id": "builtin.project_abstain",
	"tier": input.subject.tier,
} if {
	data.layer == "project"
} else := {
	"action": "prompt",
	"source": "builtin",
	"rule_id": "builtin.fallback_prompt",
	"tier": input.subject.tier,
}

all_judge_checks := data.omp.permissions.judge_checks | internal_judge_checks

decision := object.union(
	base_decision,
	{"judge_checks": [jc | some jc in all_judge_checks]},
) if {
	base_decision.action != "deny"
	count(all_judge_checks) > 0
} else := object.union(
	base_decision,
	{"judge_checks": [jc | some jc in internal_judge_checks]},
) if {
	base_decision.action == "deny"
	object.get(base_decision, "rule_id", "") == "builtin.tool_interceptor"
	count(internal_judge_checks) > 0
} else := base_decision

eval_result := {
	"decision": decision,
	"capabilities": [c | some c in data.omp.permissions.capabilities],
}
