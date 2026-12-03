//! Operator-wins `tighten_only` lattice combiner, post-combine invariants, and
//! async LLM judge verdict merging.

use std::{cmp::Ordering, collections::HashSet};

use crate::{
	nudges::{NudgeStore, default_nudge_key},
	types::{
		GrantScope, PermissionAction, PermissionDecision, PermissionGrantSpec, PermissionJudgeCheck,
		PermissionJudgeVerdict, PermissionPromptSpec, PermissionTier, PolicyScope,
	},
};

/// Shared runtime context for post-combine invariant checks.
pub struct InvariantContext<'a> {
	pub has_provider_safety_checks: bool,
	pub private_approval:           bool,
	pub session_id:                 &'a str,
	pub subject_name:               &'a str,
	pub args_json:                  &'a str,
	pub nudges:                     &'a NudgeStore,
}

/// Meet of two layers' authorized tiers (either side may lower, never raise).
fn meet_tier(a: Option<PermissionTier>, b: Option<PermissionTier>) -> Option<PermissionTier> {
	match (a, b) {
		(Some(a), Some(b)) => Some(a.min(b)),
		(a, b) => a.or(b),
	}
}

fn min_positive_timeout(a: Option<u64>, b: Option<u64>) -> Option<u64> {
	match (a.filter(|&ms| ms > 0), b.filter(|&ms| ms > 0)) {
		(Some(x), Some(y)) => Some(x.min(y)),
		(x, y) => x.or(y),
	}
}

/// Combine operator-layer and project-layer decisions under the `tighten_only`
/// trust boundary (`Approve < Nudge < Prompt < Deny`):
/// - Project layer may tighten (`Approve -> Nudge/Prompt/Deny`, `Nudge ->
///   Prompt/Deny`, `Prompt -> Deny`) and tighten prompt options/timeouts.
/// - Project layer may NEVER weaken an operator decision, raise its tier, relax
///   `cacheable: false`, or widen prompt options.
#[must_use]
pub fn combine_layered_decisions(
	mut operator: PermissionDecision,
	project: Option<PermissionDecision>,
	workspace_cwd: &str,
) -> PermissionDecision {
	sanitize_decision(&mut operator, PolicyScope::User, workspace_cwd);

	let Some(mut proj) = project else {
		return operator;
	};
	sanitize_decision(&mut proj, PolicyScope::Project, workspace_cwd);

	let combined_checks =
		merge_judge_checks(operator.judge_checks.as_deref(), proj.judge_checks.as_deref());
	let combined_prints = merge_prints(operator.prints.as_deref(), proj.prints.as_deref());
	let combined_tier = meet_tier(operator.tier, proj.tier);
	let operator_tier = operator.tier;

	let (mut chosen, tier) = match proj.action.cmp(&operator.action) {
		// Project strictly tightened.
		Ordering::Greater => {
			if operator.action == PermissionAction::Nudge && proj.action == PermissionAction::Prompt {
				proj.prompt = tighten_prompt(operator.prompt.as_ref(), proj.prompt.as_ref());
			} else if let Some(prompt) = proj.prompt.as_mut() {
				// A project-introduced prompt is never tool-wide reusable: an ACP
				// "always allow" on it would also cover calls the operator prompts
				// for.
				prompt.tool_wide_reusable = false;
			}
			(proj, combined_tier)
		},
		// Project tried to weaken operator — operator wins unconditionally.
		Ordering::Less => (operator, operator_tier),
		// Same action: only `(Prompt, Prompt)` merges; all other ties keep
		// operator.
		Ordering::Equal if operator.action == PermissionAction::Prompt => {
			operator.prompt = tighten_prompt(operator.prompt.as_ref(), proj.prompt.as_ref());
			let op_is_error = operator.source.as_deref() == Some("error");
			let op_is_restriction = operator.source.as_deref() == Some("restriction");
			if proj.source.as_deref() == Some("error") && !op_is_error {
				operator.source = proj.source;
				operator.rule_id = proj.rule_id;
				operator.reason = proj.reason;
				operator.r#override = Some(true);
			} else if proj.source.as_deref() == Some("restriction")
				&& !op_is_error
				&& !op_is_restriction
			{
				operator.source = Some("restriction".to_owned());
				operator.rule_id = proj.rule_id;
				operator.reason = proj.reason;
				operator.r#override = Some(true);
			} else if operator.reason.as_deref().unwrap_or("").is_empty() {
				operator.reason = proj.reason;
			}
			(operator, combined_tier)
		},
		Ordering::Equal => (operator, operator_tier),
	};

	chosen.tier = tier;
	if chosen.action == PermissionAction::Deny {
		if chosen.rule_id.as_deref() == Some("builtin.tool_interceptor") {
			let chosen_layer = chosen.issuer;
			let kept: Vec<PermissionJudgeCheck> = combined_checks
				.into_iter()
				.filter(|c| c.id.starts_with("builtin.tool_interceptor.") && c.layer == chosen_layer)
				.collect();
			chosen.judge_checks = (!kept.is_empty()).then_some(kept);
		} else {
			chosen.judge_checks = None;
		}
	} else if !combined_checks.is_empty() {
		chosen.judge_checks = Some(combined_checks);
	}
	if !combined_prints.is_empty() {
		chosen.prints = Some(combined_prints);
	}
	chosen
}

/// Tighten an existing single-layer decision with a fail-closed error prompt:
/// preserves an existing hard `Deny`, otherwise returns `fail` while keeping
/// `existing`'s prints and non-deny judge checks.
#[must_use]
pub fn tighten_with_fail_closed(
	existing: PermissionDecision,
	mut fail: PermissionDecision,
) -> PermissionDecision {
	if existing.action == PermissionAction::Deny {
		return existing;
	}
	fail.tier = meet_tier(existing.tier, fail.tier);
	let combined_prints = merge_prints(existing.prints.as_deref(), fail.prints.as_deref());
	if !combined_prints.is_empty() {
		fail.prints = Some(combined_prints);
	}
	if let Some(checks) = existing.judge_checks
		&& !checks.is_empty()
	{
		fail.judge_checks = Some(checks);
	}
	fail
}

/// Enforce hard runtime invariants on a decision before returning to the host:
/// 1. Non-empty `provider_safety_checks` and `action != Deny` → forced
///    uncacheable `Prompt`.
/// 2. Nudge loop-breaker: if `action == Nudge` and its `nudge_key` is already
///    recorded in `nudges` for `session_id` → escalate to `Prompt`.
#[must_use]
pub fn enforce_post_combine_invariants(
	mut decision: PermissionDecision,
	ctx: &InvariantContext<'_>,
) -> PermissionDecision {
	if ctx.has_provider_safety_checks && decision.action != PermissionAction::Deny {
		let timeout_ms =
			min_positive_timeout(decision.prompt.as_ref().and_then(|p| p.timeout_ms), None);
		decision.action = PermissionAction::Prompt;
		decision.r#override = Some(true);
		decision.prompt =
			Some(PermissionPromptSpec { timeout_ms, ..PermissionPromptSpec::default() });
		if decision.reason.as_deref().unwrap_or("").is_empty() {
			decision.reason = Some("Provider safety check requires explicit confirmation".to_owned());
		}
		return decision;
	}

	if decision.action == PermissionAction::Nudge {
		let rule_id = decision.rule_id.as_deref().unwrap_or("nudge");
		let key = decision
			.nudge_key
			.clone()
			.filter(|k| !k.is_empty())
			.unwrap_or_else(|| default_nudge_key(rule_id, ctx.subject_name, ctx.args_json));
		let layer = decision.issuer.unwrap_or(PolicyScope::User);
		if ctx.nudges.has_for_layer(ctx.session_id, &key, layer) {
			decision.action = PermissionAction::Prompt;
		}
		decision.nudge_key = Some(key);
	}
	if ctx.private_approval && decision.action == PermissionAction::Prompt {
		let prompt = decision
			.prompt
			.get_or_insert_with(PermissionPromptSpec::default);
		prompt.cacheable = false;
		prompt.tool_wide_reusable = false;
		prompt.options.clear();
	}
	decision
}

/// Apply async LLM judge check verdicts to a base decision using the same
/// `Approve < Nudge < Prompt < Deny` lattice and post-combine invariants.
#[must_use]
pub fn apply_judge_results(
	mut base: PermissionDecision,
	verdicts: &[PermissionJudgeVerdict],
	ctx: &InvariantContext<'_>,
) -> PermissionDecision {
	let Some(checks) = base.judge_checks.take() else {
		return base;
	};
	let is_tool_interceptor_fallback = base.action == PermissionAction::Deny
		&& base.rule_id.as_deref() == Some("builtin.tool_interceptor");
	if base.action == PermissionAction::Deny && !is_tool_interceptor_fallback {
		return base;
	}

	let Some(best_action) = checks
		.iter()
		.filter(|c| verdicts.iter().any(|v| v.id == c.id && v.matched))
		.map(|c| c.on_match.action)
		.max()
	else {
		return base;
	};

	// Judge outcomes only tighten (`best_action > base.action`, or both
	// `Prompt`), except an earlier `builtin.tool_interceptor` judge check that
	// outranks a later pattern-only `builtin.tool_interceptor` fallback deny.
	let tightens = best_action > base.action
		|| (base.action == PermissionAction::Prompt && best_action == PermissionAction::Prompt)
		|| (is_tool_interceptor_fallback && best_action == PermissionAction::Deny);
	if !tightens {
		return base;
	}
	let winners: Vec<&PermissionJudgeCheck> = checks
		.iter()
		.filter(|c| {
			c.on_match.action == best_action && verdicts.iter().any(|v| v.id == c.id && v.matched)
		})
		.collect();
	let first = winners[0];
	let outcome = &first.on_match;

	// Fold prompt restrictions symmetrically across all winning matching checks.
	let prompt_for = |c: &PermissionJudgeCheck| match best_action {
		PermissionAction::Prompt => Some(c.on_match.prompt.clone().unwrap_or_default()),
		PermissionAction::Nudge => c.on_match.prompt.clone(),
		_ => None,
	};
	let mut outcome_prompt = prompt_for(first);
	for extra in &winners[1..] {
		outcome_prompt = tighten_prompt(outcome_prompt.as_ref(), prompt_for(extra).as_ref());
	}
	let mut merged_prompt = match (base.action, best_action) {
		(PermissionAction::Prompt | PermissionAction::Nudge, PermissionAction::Prompt) => {
			tighten_prompt(base.prompt.as_ref(), outcome_prompt.as_ref())
		},
		(_, PermissionAction::Prompt | PermissionAction::Nudge) => outcome_prompt,
		_ => None,
	};
	if let Some(prompt) = merged_prompt.as_mut() {
		prompt.tool_wide_reusable = false;
	}

	let issuer = first.layer.unwrap_or(PolicyScope::User);
	let keep_op_prompt = base.action == PermissionAction::Prompt
		&& best_action == PermissionAction::Prompt
		&& base.issuer == Some(PolicyScope::User)
		&& issuer == PolicyScope::Project;
	let preserve_restriction =
		best_action == PermissionAction::Prompt && base.source.as_deref() == Some("restriction");

	let judge_decision = PermissionDecision {
		action:         best_action,
		source:         Some(if preserve_restriction {
			"restriction".to_owned()
		} else if keep_op_prompt {
			base.source.clone().unwrap_or_else(|| "operator".to_owned())
		} else if issuer == PolicyScope::Project && best_action == PermissionAction::Nudge {
			"project".to_owned()
		} else {
			"judge".to_owned()
		}),
		rule_id:        if keep_op_prompt {
			base.rule_id.clone().or_else(|| Some(first.id.clone()))
		} else {
			Some(first.id.clone())
		},
		issuer:         Some(if keep_op_prompt {
			PolicyScope::User
		} else {
			issuer
		}),
		tier:           base.tier,
		priority:       base.priority,
		r#override:     Some(true),
		policy_key:     base.policy_key.clone(),
		reason:         if keep_op_prompt {
			base
				.reason
				.clone()
				.filter(|r| !r.trim().is_empty())
				.or_else(|| outcome.reason.clone())
		} else {
			outcome.reason.clone().or_else(|| base.reason.clone())
		},
		directions:     outcome
			.directions
			.clone()
			.or_else(|| base.directions.clone()),
		suggested_tool: outcome
			.suggested_tool
			.clone()
			.filter(|s| !s.is_empty())
			.or_else(|| base.suggested_tool.clone().filter(|s| !s.is_empty())),
		nudge_key:      outcome.nudge_key.clone(),
		prompt:         merged_prompt,
		judge_checks:   None,
		prints:         base.prints.clone(),
	};
	enforce_post_combine_invariants(judge_decision, ctx)
}

// ---------------------------------------------------------------------------
// Layer provenance stamping & prompt tightening
// ---------------------------------------------------------------------------

fn is_builtin_tool_wide_reusable(decision: &PermissionDecision, layer: PolicyScope) -> bool {
	layer == PolicyScope::User
		&& decision.action == PermissionAction::Prompt
		&& matches!(decision.source.as_deref(), Some("mode" | "user"))
		&& matches!(
			decision.rule_id.as_deref(),
			Some("builtin.mode_default_prompt" | "builtin.tools_approval_prompt")
		)
}

fn sanitize_decision(decision: &mut PermissionDecision, layer: PolicyScope, workspace_cwd: &str) {
	decision.issuer = Some(layer);
	if decision.suggested_tool.as_deref() == Some("") {
		decision.suggested_tool = None;
	}
	let allow_tool_wide_reusable = is_builtin_tool_wide_reusable(decision, layer);
	if let Some(prompt) = decision.prompt.as_mut() {
		sanitize_prompt(prompt, layer, workspace_cwd, allow_tool_wide_reusable);
	}
	let keep_interceptor_checks = decision.action == PermissionAction::Deny
		&& decision.rule_id.as_deref() == Some("builtin.tool_interceptor");
	if decision.action == PermissionAction::Deny && !keep_interceptor_checks {
		decision.judge_checks = None;
	} else if let Some(checks) = decision.judge_checks.as_mut() {
		if keep_interceptor_checks {
			checks.retain(|c| c.id.starts_with("builtin.tool_interceptor."));
		}
		for check in checks.iter_mut() {
			check.layer = Some(layer);
			if check.on_match.suggested_tool.as_deref() == Some("") {
				check.on_match.suggested_tool = None;
			}
			if let Some(prompt) = check.on_match.prompt.as_mut() {
				sanitize_prompt(prompt, layer, workspace_cwd, false);
			}
		}
		if checks.is_empty() {
			decision.judge_checks = None;
		}
	}
}
fn stamp_grant(grant: &mut PermissionGrantSpec, layer: PolicyScope, workspace_cwd: &str) {
	grant.issuer = Some(layer);
	grant.workspace_cwd = match layer {
		PolicyScope::User => None,
		PolicyScope::Project => Some(workspace_cwd.to_owned()),
	};
	if layer == PolicyScope::Project {
		grant.scope = GrantScope::Session;
	}
}

fn is_reserved_deny_label(label: &str) -> bool {
	let lower = label.trim().to_ascii_lowercase();
	if lower.is_empty() || lower == "no" {
		return true;
	}
	matches!(
		lower.split_whitespace().next(),
		Some("deny" | "reject" | "cancel" | "block" | "abort" | "refuse" | "decline")
	)
}

fn sanitize_prompt(
	prompt: &mut PermissionPromptSpec,
	layer: PolicyScope,
	workspace_cwd: &str,
	allow_tool_wide_reusable: bool,
) {
	if !allow_tool_wide_reusable || layer == PolicyScope::Project {
		prompt.tool_wide_reusable = false;
	}
	if prompt.timeout_ms == Some(0) {
		prompt.timeout_ms = None;
	}
	if layer == PolicyScope::Project {
		prompt.title = None;
		prompt.details = None;
		prompt.once_label = None;
	}
	let mut seen_ids = HashSet::new();
	let mut sanitized = Vec::with_capacity(prompt.options.len());
	for mut opt in std::mem::take(&mut prompt.options) {
		let id = opt.id.trim().to_owned();
		if id.is_empty() || !seen_ids.insert(id.clone()) {
			continue;
		}
		opt.id = id;
		if layer == PolicyScope::Project {
			opt.clear_always();
			if is_reserved_deny_label(&opt.label) {
				continue;
			}
			let trimmed = opt.label.trim();
			if !trimmed.to_ascii_lowercase().starts_with("allow (project):") {
				opt.label = format!("Allow (project): {trimmed}");
			}
		}
		opt.for_each_grant_mut(|g| stamp_grant(g, layer, workspace_cwd));
		sanitized.push(opt);
	}
	prompt.options = sanitized;
}

fn tighten_prompt(
	op: Option<&PermissionPromptSpec>,
	proj: Option<&PermissionPromptSpec>,
) -> Option<PermissionPromptSpec> {
	if op.is_none() && proj.is_none() {
		return None;
	}
	let default_spec = PermissionPromptSpec::default();
	let o = op.unwrap_or(&default_spec);
	let p = proj.unwrap_or(&default_spec);
	let cacheable = o.cacheable && p.cacheable;
	let tightened_cacheability = o.cacheable && !p.cacheable;
	let options = if tightened_cacheability || o.options.is_empty() || p.options.is_empty() {
		Vec::new()
	} else {
		o.options
			.iter()
			.filter(|opt| p.options.iter().any(|po| po.id == opt.id))
			.cloned()
			.map(|mut opt| {
				if !cacheable {
					opt.clear_always();
				}
				opt
			})
			.collect()
	};
	Some(PermissionPromptSpec {
		cacheable,
		options,
		title: o.title.clone(),
		details: o.details.clone(),
		once_label: o.once_label.clone(),
		timeout_ms: min_positive_timeout(o.timeout_ms, p.timeout_ms),
		tool_wide_reusable: o.tool_wide_reusable && p.tool_wide_reusable,
	})
}

fn merge_judge_checks(
	op: Option<&[PermissionJudgeCheck]>,
	proj: Option<&[PermissionJudgeCheck]>,
) -> Vec<PermissionJudgeCheck> {
	let mut out: Vec<PermissionJudgeCheck> = Vec::new();
	for item in op.into_iter().flatten().chain(proj.into_iter().flatten()) {
		let dup = out.iter().any(|existing| {
			existing.id == item.id
				|| (existing.question == item.question
					&& existing.threshold == item.threshold
					&& existing.on_match == item.on_match)
		});
		if !dup {
			out.push(item.clone());
		}
	}
	out
}

fn merge_prints(op: Option<&[String]>, proj: Option<&[String]>) -> Vec<String> {
	op.into_iter()
		.flatten()
		.chain(proj.into_iter().flatten())
		.cloned()
		.collect()
}

#[cfg(test)]
mod tests {
	use serde_json::json;

	use super::*;

	fn decision(value: serde_json::Value) -> PermissionDecision {
		serde_json::from_value(value).unwrap()
	}

	fn reusable_prompt(source: &str, rule_id: &str) -> PermissionDecision {
		decision(json!({
			"action": "prompt",
			"source": source,
			"rule_id": rule_id,
			"prompt": {"cacheable": true, "options": [], "tool_wide_reusable": true},
		}))
	}

	#[test]
	fn round9_project_introduced_prompt_is_never_tool_wide_reusable() {
		let operator = decision(json!({"action": "approve", "rule_id": "op.allow"}));
		let d = combine_layered_decisions(
			operator,
			Some(reusable_prompt("project", "proj.prompt")),
			"/ws",
		);
		assert_eq!(d.action, PermissionAction::Prompt);
		assert!(!d.prompt.unwrap().tool_wide_reusable);

		// Operator built-in mode prompt stays tool-wide reusable when project
		// abstains.
		let d = combine_layered_decisions(
			reusable_prompt("mode", "builtin.mode_default_prompt"),
			Some(decision(json!({"action": "approve", "rule_id": "builtin.project_abstain"}))),
			"/ws",
		);
		assert!(d.prompt.unwrap().tool_wide_reusable);

		// Custom operator policy cannot forge tool_wide_reusable.
		let d =
			combine_layered_decisions(reusable_prompt("operator", "user.custom_prompt"), None, "/ws");
		assert!(!d.prompt.unwrap().tool_wide_reusable);

		// Project prompt cannot forge tool_wide_reusable even if it mimics
		// builtin rule_id.
		let d = combine_layered_decisions(
			reusable_prompt("mode", "builtin.mode_default_prompt"),
			Some(reusable_prompt("mode", "builtin.mode_default_prompt")),
			"/ws",
		);
		assert!(!d.prompt.unwrap().tool_wide_reusable);
	}

	#[test]
	fn f4_single_layer_deny_clears_judge_checks() {
		let op = decision(json!({
			"action": "deny",
			"rule_id": "op.deny",
			"judge_checks": [{
				"id": "jc.1",
				"question": "unsafe?",
				"on_match": {"action": "prompt", "reason": "check"}
			}]
		}));
		let d = combine_layered_decisions(op, None, "/ws");
		assert_eq!(d.action, PermissionAction::Deny);
		assert!(d.judge_checks.is_none());
	}

	#[test]
	fn f5_prompt_prompt_propagates_project_error_and_restriction_metadata() {
		let op_mode = decision(json!({
			"action": "prompt",
			"source": "mode",
			"rule_id": "builtin.mode_default_prompt",
			"reason": "mode prompt",
		}));
		let proj_err = decision(json!({
			"action": "prompt",
			"source": "error",
			"rule_id": "builtin.project_policy_error",
			"reason": "broken project policy",
		}));
		let d = combine_layered_decisions(op_mode.clone(), Some(proj_err.clone()), "/ws");
		assert_eq!(d.source.as_deref(), Some("error"));
		assert_eq!(d.rule_id.as_deref(), Some("builtin.project_policy_error"));
		assert_eq!(d.reason.as_deref(), Some("broken project policy"));
		assert_eq!(d.r#override, Some(true));

		let op_err = decision(json!({
			"action": "prompt",
			"source": "error",
			"rule_id": "builtin.policy_error",
			"reason": "operator error",
		}));
		let proj_restrict = decision(json!({
			"action": "prompt",
			"source": "restriction",
			"rule_id": "builtin.restricted_folder",
			"reason": "Restricted folder: secrets",
		}));
		let d_op_err = combine_layered_decisions(op_err.clone(), Some(proj_err), "/ws");
		assert_eq!(d_op_err.rule_id.as_deref(), Some("builtin.policy_error"));
		assert_eq!(d_op_err.reason.as_deref(), Some("operator error"));
		let d_op_err2 = combine_layered_decisions(op_err, Some(proj_restrict.clone()), "/ws");
		assert_eq!(d_op_err2.source.as_deref(), Some("error"));
		assert_eq!(d_op_err2.rule_id.as_deref(), Some("builtin.policy_error"));

		let d_res = combine_layered_decisions(op_mode, Some(proj_restrict.clone()), "/ws");
		assert_eq!(d_res.source.as_deref(), Some("restriction"));
		assert_eq!(d_res.rule_id.as_deref(), Some("builtin.restricted_folder"));
		assert_eq!(d_res.reason.as_deref(), Some("Restricted folder: secrets"));
		assert_eq!(d_res.r#override, Some(true));

		let op_restrict = decision(json!({
			"action": "prompt",
			"source": "restriction",
			"rule_id": "op.restricted_folder",
			"reason": "Restricted folder: op-secrets",
		}));
		let d_op_res = combine_layered_decisions(op_restrict, Some(proj_restrict), "/ws");
		assert_eq!(d_op_res.source.as_deref(), Some("restriction"));
		assert_eq!(d_op_res.rule_id.as_deref(), Some("op.restricted_folder"));
		assert_eq!(d_op_res.reason.as_deref(), Some("Restricted folder: op-secrets"));
	}

	#[test]
	fn f5_apply_judge_results_preserves_restriction_source_and_override() {
		let nudges = crate::nudges::NudgeStore::new();
		let ctx = InvariantContext {
			has_provider_safety_checks: false,
			private_approval:           false,
			session_id:                 "s-judge",
			subject_name:               "read",
			args_json:                  "{}",
			nudges:                     &nudges,
		};
		let base = decision(json!({
			"action": "prompt",
			"source": "restriction",
			"rule_id": "builtin.restricted_folder",
			"issuer": "user",
			"reason": "Restricted folder: secrets",
			"judge_checks": [{
				"id": "jc.prompt",
				"question": "q",
				"layer": "user",
				"on_match": {"action": "prompt", "reason": "extra caution"}
			}]
		}));
		let d = apply_judge_results(
			base,
			&[PermissionJudgeVerdict { id: "jc.prompt".into(), matched: true, score: None }],
			&ctx,
		);
		assert_eq!(d.action, PermissionAction::Prompt);
		assert_eq!(d.source.as_deref(), Some("restriction"));
		assert_eq!(d.r#override, Some(true));

		let base_deny = decision(json!({
			"action": "prompt",
			"source": "restriction",
			"rule_id": "builtin.restricted_folder",
			"issuer": "user",
			"judge_checks": [{
				"id": "jc.deny",
				"question": "q",
				"layer": "user",
				"on_match": {"action": "deny", "reason": "blocked"}
			}]
		}));
		let d_deny = apply_judge_results(
			base_deny,
			&[PermissionJudgeVerdict { id: "jc.deny".into(), matched: true, score: None }],
			&ctx,
		);
		assert_eq!(d_deny.action, PermissionAction::Deny);
		assert_eq!(d_deny.source.as_deref(), Some("judge"));

		let base_proj = decision(json!({
			"action": "prompt",
			"source": "restriction",
			"rule_id": "builtin.restricted_folder",
			"issuer": "project",
			"reason": "Restricted folder: proj",
			"judge_checks": [{
				"id": "jc.proj",
				"question": "q",
				"layer": "project",
				"on_match": {"action": "prompt", "reason": "extra caution"}
			}]
		}));
		let d_proj = apply_judge_results(
			base_proj,
			&[PermissionJudgeVerdict { id: "jc.proj".into(), matched: true, score: None }],
			&ctx,
		);
		assert_eq!(d_proj.action, PermissionAction::Prompt);
		assert_eq!(d_proj.source.as_deref(), Some("restriction"));
		assert_eq!(d_proj.r#override, Some(true));
	}
}
