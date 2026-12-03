# Built-in decisions derived from the tool's own approval hint (`tool.approval`), the
# `tools.approval` per-tool settings, and the `tools.approvalMode` default. Band numbers are
# explained in internal.rego.

package omp.permissions.internal

import rego.v1

tool_hint := object.get(input.subject, "tool_hint", {})
tool_hint_policy := object.get(tool_hint, "policy", "")
tool_hint_override := object.get(tool_hint, "override", false)

# Band 950: the tool itself declared `policy: "deny"` for these arguments.
builtin_decisions contains {
	"action": "deny",
	"source": "tool",
	"rule_id": "builtin.tool_hint_deny",
	"priority": 950,
	"tier": input.subject.tier,
	"reason": object.get(tool_hint, "reason", "Tool call denied"),
} if {
	data.layer == "operator"
	tool_hint_policy == "deny"
}
# The `tools.approval` entry for this subject: looked up by tool name, else by the tool's legacy
# policy name. A legacy name only carries over `deny`/`prompt`, so renaming a tool keeps old
# restrictions without reviving old allows.
tool_approval_entry := {"policy": p, "key": input.subject.name} if {
	p := data.config.tools_approval[input.subject.name]
} else := {"policy": p, "key": input.subject.legacy_policy_name} if {
	object.get(input.subject, "legacy_policy_name", "") != ""
	p := data.config.tools_approval[input.subject.legacy_policy_name]
	p in {"deny", "prompt"}
}

# The project layer emits `tools.approval` `deny` / `prompt` only when the operator did not
# already configure the exact same policy for that key (preserving operator overrides).
tools_approval_applies(_) if {
	data.layer == "operator"
}

tools_approval_applies(policy) if {
	data.layer == "project"
	object.get(data.authority.tools_approval, tool_approval_entry.key, "") != policy
}

# Band 950: `tools.approval.<tool>: deny` beats every other rule, including interceptors.
builtin_decisions contains {
	"action": "deny",
	"source": "user",
	"rule_id": "builtin.tools_approval_deny",
	"priority": 950,
	"tier": input.subject.tier,
	"policy_key": tool_approval_entry.key,
	"reason": sprintf("Tool `%s` is denied by tools.approval", [tool_approval_entry.key]),
} if {
	tool_approval_entry.policy == "deny"
	tools_approval_applies("deny")
}

# Band 850: the ACP client already approved this exact call. Approve over inner prompts (bands up to
# 800: restricted folders, custom non-deny rules, capabilities, modes) so the user is not asked
# twice; denies at 850 and above still win, and Rust still forces a prompt for provider safety checks.
builtin_decisions contains {
	"action": "approve",
	"source": "mode",
	"rule_id": "builtin.acp_bypass_approve",
	"priority": 850,
	"tier": input.subject.tier,
} if {
	input.acp_bypass == true
}

# Approval mode used by a layer. An explicit caller auto-approve forces yolo. On the ACP channel,
# schema-default (implicit) `yolo` is treated as `always-ask` so ACP clients still see permission
# requests; operator-configured explicit `yolo` (`input.acp_explicit_yolo`) stays `yolo` on the
# operator layer while stricter project modes (`always-ask`, `write`, `always-ask-cached`) still
# tighten on the project layer.
effective_mode_for(raw_mode) := "yolo" if {
	input.auto_approve == true
} else := "always-ask" if {
	raw_mode == "yolo"
	input.channel == "acp"
	not input.acp_explicit_yolo
} else := raw_mode

effective_mode := effective_mode_for(data.config.approval_mode)
authority_effective_mode := effective_mode_for(data.authority.approval_mode)

# Shared project-layer guard for rules that run in every mode except yolo (tool-hint override
# prompts, critical bash prompts): the project layer re-emits them only when the project disabled
# the operator's yolo.
non_yolo_rule_applies if {
	data.layer == "operator"
	effective_mode != "yolo"
}

non_yolo_rule_applies if {
	data.layer == "project"
	authority_effective_mode == "yolo"
	effective_mode != "yolo"
}

# Band 600: the tool forced a prompt (`override: true`), shown in every mode except yolo and above
# `tools.approval` allows and mode defaults.
builtin_decisions contains {
	"action": "prompt",
	"source": "tool",
	"rule_id": "builtin.tool_hint_override_prompt",
	"priority": 600,
	"tier": input.subject.tier,
	"override": true,
	"reason": object.get(tool_hint, "reason", "Tool requires approval"),
	"prompt": {"cacheable": false, "options": []},
} if {
	non_yolo_rule_applies
	tool_hint_override == true
	not tool_hint_policy in {"allow", "deny"}
}

# Band 500: the tool asks for a prompt without forcing one. Above mode defaults, so it applies even
# in yolo. Operator layer only: it depends on the tool, not on project config.
builtin_decisions contains {
	"action": "prompt",
	"source": "tool",
	"rule_id": "builtin.tool_hint_prompt",
	"priority": 500,
	"tier": input.subject.tier,
	"reason": object.get(tool_hint, "reason", "Tool requires approval"),
	"prompt": {"cacheable": false, "options": []},
} if {
	data.layer == "operator"
	tool_hint_policy == "prompt"
}

# Band 500: the tool allows the call. Beats `tools.approval` prompts and mode defaults.
builtin_decisions contains {
	"action": "approve",
	"source": "tool",
	"rule_id": "builtin.tool_hint_allow",
	"priority": 500,
	"tier": input.subject.tier,
} if {
	tool_hint_policy == "allow"
}
# Band 400: `tools.approval.<tool>: prompt | allow`. The prompt is cacheable and tool-wide reusable
# (one ACP "always allow" covers the tool).
builtin_decisions contains {
	"action": "prompt",
	"source": "user",
	"rule_id": "builtin.tools_approval_prompt",
	"priority": 400,
	"tier": input.subject.tier,
	"policy_key": tool_approval_entry.key,
	"prompt": {"cacheable": true, "options": [], "tool_wide_reusable": true},
} if {
	tool_approval_entry.policy == "prompt"
	tools_approval_applies("prompt")
}
builtin_decisions contains {
	"action": "approve",
	"source": "user",
	"rule_id": "builtin.tools_approval_allow",
	"priority": 400,
	"tier": input.subject.tier,
	"policy_key": tool_approval_entry.key,
} if {
	tool_approval_entry.policy == "allow"
}

# Band 200: approval-mode defaults, used when no stronger rule decided.
#   yolo               approve everything
#   write              approve read and write tiers, prompt for exec
#   always-ask         approve read tier only
#   always-ask-cached  approve read-tier calls without path targets; calls with targets prompt with
#                      folder/file grant options and are approved later through grants.rego
# Caller auto-approved calls force yolo via `effective_mode_for`; ACP-preapproved calls win at Band 850.
mode_auto_approves_for("yolo") := true

mode_auto_approves_for("write") if {
	input.subject.tier in {"read", "write"}
}

mode_auto_approves_for("always-ask") if {
	input.subject.tier == "read"
}

mode_auto_approves_for("always-ask-cached") if {
	count(input.targets) == 0
	input.subject.tier == "read"
}

mode_auto_approves if {
	mode_auto_approves_for(effective_mode)
}

authority_mode_auto_approves if {
	mode_auto_approves_for(authority_effective_mode)
}

builtin_decisions contains {
	"action": "approve",
	"source": "mode",
	"rule_id": "builtin.mode_approve",
	"priority": 200,
	"tier": input.subject.tier,
} if {
	mode_auto_approves
}

# Prompt reason: cached mode names the missing target grant, otherwise reuse the tool's reason.
mode_prompt_reason := "target not yet approved" if {
	is_cached_target_prompt
} else := object.get(tool_hint, "reason", "")

# Whether this layer emits the mode-default prompt. The operator layer always does. The project
# layer does when the project's stricter mode is what turns the call into a prompt: the operator
# mode would auto-approve it, or the operator's answer depends on cached path grants that the
# project's non-cached mode switches off.
mode_default_applies if {
	data.layer == "operator"
}

mode_default_applies if {
	data.layer == "project"
	authority_mode_auto_approves
}

# Operator approved only through a cached path grant (Rust stamps this from the operator winner) that
# a non-cached project mode deactivates.
mode_default_applies if {
	data.layer == "project"
	effective_mode != "always-ask-cached"
	input.operator_path_grant_approved == true
}

# Operator offered cached path-grant options (Rust-stamped) that a stricter non-cached project
# mode would deactivate: tighten to a non-cacheable prompt so no ineffective grant is offered.
project_deactivates_operator_path_grants if {
	data.layer == "project"
	effective_mode != "always-ask-cached"
	input.operator_offers_path_grants == true
}

mode_default_applies if {
	project_deactivates_operator_path_grants
}

builtin_decisions contains {
	"action": "prompt",
	"source": "mode",
	"rule_id": "builtin.mode_default_prompt",
	"priority": 200,
	"tier": input.subject.tier,
	"reason": mode_prompt_reason,
	"prompt": default_prompt_spec,
} if {
	mode_default_applies
	not mode_auto_approves
}

# The mode-default prompt is cacheable and offers grant options, unless the project is overriding
# operator path-grant options it deactivates: then offer nothing a grant could not honor.
default_prompt_spec := {"cacheable": false, "options": []} if {
	project_deactivates_operator_path_grants
} else := {
	"cacheable": true,
	"options": default_prompt_options,
	"tool_wide_reusable": true,
}

# Cached mode with path targets: offer folder/file grants instead of a whole-tool session grant.
is_cached_target_prompt if {
	effective_mode == "always-ask-cached"
	count(input.targets) > 0
}

default_prompt_options := array.concat(folder_options, target_options) if {
	is_cached_target_prompt
} else := session_options

path_tier_grant(scope, target) := {
	"scope": scope,
	"key": sprintf("%s\u0000%s", [input.subject.tier, target]),
	"fact": {"kind": "path_tier", "tier": input.subject.tier, "target": target},
}

# "Approve Directory": a path_tier grant for the folder covering every target; the "always" variant
# persists across sessions.
folder_options := [{
	"id": "folder",
	"label": sprintf("Approve Directory: %s", [input.covering_folder.label]),
	"always_label": sprintf("Always Approve Directory: %s", [input.covering_folder.label]),
	"grants": [path_tier_grant("session", input.covering_folder.key)],
	"always_grants": [path_tier_grant("persistent", input.covering_folder.key)],
}] if {
	input.covering_folder
} else := []

# One path_tier grant per exact target, plus the root folder of tree operations (e.g. recursive
# searches) so later calls under that tree are covered too.
target_grants_for_scope(scope) := array.concat(
	[path_tier_grant(scope, t.key) | some t in input.targets],
	[path_tier_grant(scope, t.tree_folder) |
		some t in input.targets
		t.is_tree == true
		object.get(t, "tree_folder", "") != ""
	],
)

# "Approve File(s)": grants for exactly these targets.
target_options := [{
	"id": "target",
	"label": input.target_label,
	"always_label": object.get(input, "target_always_label", "Always Approve File"),
	"grants": target_grants_for_scope("session"),
	"always_grants": target_grants_for_scope("persistent"),
}] if {
	count(input.targets) > 0
	object.get(input, "target_label", "") != ""
} else := []

# "Approve <tool> for this session": a tool_tier grant matched by grants.rego.
session_options := [{
	"id": "session",
	"label": sprintf("Approve %s for this session", [input.subject.name]),
	"grants": [{
		"scope": "session",
		"key": sprintf("tool:%s:%s", [input.subject.tier, input.subject.name]),
		"fact": {"kind": "tool_tier", "tier": input.subject.tier, "tool": input.subject.name},
	}],
}]
