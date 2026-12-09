//! Policy-free `bash.patterns` and compound `&&` segment status matcher
//! backing `omp.internal.match_bash_patterns` and
//! `omp.internal.eval_bash_segments`.
//!
//! All policy decisions (`shell_stateful_commands`, `is_reinterpretable_argv`,
//! `CRITICAL_BASH_PATTERNS`, eligibility flags, and Band 900/600/500 decision
//! emission) remain declarative in Rego (`policies/bash_patterns.rego`,
//! `policies/bash_segments.rego`).

use std::collections::HashSet;

use regorus::Value;

use crate::{
	argv::{for_each_obj_field, parse_bool_field, parse_int_set, parse_string_set},
	builtins::glob_star_matches as glob_star,
	shell::{
		ParsedBash, RegoAndClause, RegoNonPosixSimple, RegoSimpleCommand, is_shell_env_assignment,
		normalize_bash_whitespace,
	},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RuleApproval {
	Allow,
	Deny,
	Prompt,
}

impl RuleApproval {
	const fn as_str(self) -> &'static str {
		match self {
			Self::Allow => "allow",
			Self::Deny => "deny",
			Self::Prompt => "prompt",
		}
	}
}

#[derive(Debug, Clone)]
pub(crate) struct NormalizedBashRule {
	pub(crate) pattern:  String,
	pub(crate) approval: RuleApproval,
	pub(crate) env:      HashSet<String>,
}

#[derive(Debug, Default)]
pub(crate) struct ParsedBashPatternCfg {
	pub(crate) rules:                   Vec<NormalizedBashRule>,
	pub(crate) allowed_env_vars:        HashSet<String>,
	pub(crate) allow_compound_commands: bool,
}

#[derive(Debug, Default)]
pub(crate) struct BashPatternEligibility {
	pub(crate) simple_allow:   bool,
	pub(crate) compound_allow: bool,
}

#[derive(Debug, Default)]
pub(crate) struct BashSegmentClauseInfo {
	pub(crate) allowed_indices:  HashSet<usize>,
	pub(crate) tainted_indices:  HashSet<usize>,
	pub(crate) critical_indices: HashSet<usize>,
	pub(crate) whole_critical:   bool,
}

#[derive(Debug, Clone)]
pub(crate) struct BashPatternMatchResult {
	pub(crate) decision:        &'static str,
	pub(crate) matched_pattern: String,
}

impl BashPatternMatchResult {
	const fn unmatched() -> Self {
		Self { decision: "unmatched", matched_pattern: String::new() }
	}

	fn from_rule(rule: &NormalizedBashRule) -> Self {
		Self { decision: rule.approval.as_str(), matched_pattern: rule.pattern.clone() }
	}

	fn from_decision(decision: &'static str, rule: &NormalizedBashRule) -> Self {
		Self { decision, matched_pattern: rule.pattern.clone() }
	}
}

#[derive(Debug, Clone)]
pub(crate) struct BashSegmentRow {
	pub(crate) text:    String,
	pub(crate) allowed: bool,
	pub(crate) reason:  String,
}

pub(crate) fn parse_bash_cfg(val: &Value, name: &str) -> Result<ParsedBashPatternCfg, String> {
	let mut cfg = ParsedBashPatternCfg::default();
	for_each_obj_field(val, name, |key, v| {
		match key {
			"patterns" => {
				let Value::Array(arr) = v else {
					return Err(format!("expected array for `{name}.patterns`"));
				};
				for item in arr.iter() {
					let Value::Object(rule_map) = item else {
						continue;
					};
					let raw_pat = rule_map
						.get(&Value::from("match"))
						.and_then(|v| v.as_string().ok())
						.map_or("", |s| s.as_ref());
					let pattern = normalize_bash_whitespace(raw_pat);
					if pattern.is_empty() {
						continue;
					}
					let raw_approval = rule_map
						.get(&Value::from("approval"))
						.and_then(|v| v.as_string().ok())
						.map_or("", |s| s.as_ref());
					let approval = match raw_approval.trim().to_ascii_lowercase().as_str() {
						"allow" => RuleApproval::Allow,
						"deny" => RuleApproval::Deny,
						"prompt" => RuleApproval::Prompt,
						_ => continue,
					};
					let mut env = HashSet::new();
					if let Some(env_val) = rule_map.get(&Value::from("env"))
						&& let Ok(env_set) = parse_string_set(env_val, &format!("{name}.patterns.env"))
					{
						for raw_e in env_set {
							let trimmed = raw_e.trim();
							if !trimmed.is_empty() {
								env.insert(trimmed.to_owned());
							}
						}
					}
					cfg.rules
						.push(NormalizedBashRule { pattern, approval, env });
				}
			},
			"allowed_env_vars" => {
				cfg.allowed_env_vars = parse_string_set(v, &format!("{name}.allowed_env_vars"))?;
			},
			"allow_compound_commands" => {
				cfg.allow_compound_commands =
					parse_bool_field(v, &format!("{name}.allow_compound_commands"))?;
			},
			_ => {},
		}
		Ok(())
	})?;
	Ok(cfg)
}

pub(crate) fn parse_pattern_eligibility(val: &Value) -> Result<BashPatternEligibility, String> {
	let mut elig = BashPatternEligibility::default();
	for_each_obj_field(val, "omp.internal.match_bash_patterns.eligibility", |key, v| {
		match key {
			"simple_allow" => elig.simple_allow = parse_bool_field(v, "eligibility.simple_allow")?,
			"compound_allow" => {
				elig.compound_allow = parse_bool_field(v, "eligibility.compound_allow")?;
			},
			other => return Err(format!("unknown eligibility field `{other}`")),
		}
		Ok(())
	})?;
	Ok(elig)
}

pub(crate) fn parse_segment_clause_info(val: &Value) -> Result<BashSegmentClauseInfo, String> {
	let mut info = BashSegmentClauseInfo::default();
	for_each_obj_field(val, "omp.internal.eval_bash_segments.clause_info", |key, v| {
		match key {
			"allowed_indices" => {
				info.allowed_indices = parse_int_set(v, "clause_info.allowed_indices")?;
			},
			"tainted_indices" => {
				info.tainted_indices = parse_int_set(v, "clause_info.tainted_indices")?;
			},
			"critical_indices" => {
				info.critical_indices = parse_int_set(v, "clause_info.critical_indices")?;
			},
			"whole_critical" => {
				info.whole_critical = parse_bool_field(v, "clause_info.whole_critical")?;
			},
			other => return Err(format!("unknown clause_info field `{other}`")),
		}
		Ok(())
	})?;
	Ok(info)
}

fn norm_matches(norm_text: &str, pat: &str) -> bool {
	!norm_text.is_empty() && glob_star(pat, norm_text)
}

fn segment_matches(norm_cmd: &str, norm_segs: &[String], pat: &str) -> bool {
	norm_matches(norm_cmd, pat) || norm_segs.iter().any(|s| norm_matches(s, pat))
}

fn any_segment_matches(norm_segs: &[String], pat: &str) -> bool {
	norm_segs.iter().any(|s| norm_matches(s, pat))
}

fn simple_command_allows_rule(
	norm_cmd: &str,
	simple: Option<&RegoSimpleCommand>,
	non_posix_simple: Option<&RegoNonPosixSimple>,
	rule: &NormalizedBashRule,
	allowed_env_vars: &HashSet<String>,
) -> bool {
	let (base_text, assign_names, without_assigns) = if let Some(s) = simple {
		(
			normalize_bash_whitespace(&s.text),
			s.assign_names.as_slice(),
			s.without_assigns_text.as_str(),
		)
	} else if let Some(np) = non_posix_simple {
		(norm_cmd.to_owned(), np.assign_names.as_slice(), np.without_assigns_text.as_str())
	} else {
		return norm_matches(norm_cmd, &rule.pattern);
	};
	if assign_names.is_empty() || is_shell_env_assignment(&rule.pattern) {
		return norm_matches(&base_text, &rule.pattern);
	}
	if assign_names
		.iter()
		.all(|n| rule.env.contains(n) || allowed_env_vars.contains(n))
	{
		let norm_without = normalize_bash_whitespace(without_assigns);
		return norm_matches(&norm_without, &rule.pattern);
	}
	false
}

fn match_allow_or_restriction_rule<'a>(
	norm_cmd: &str,
	simple: Option<&RegoSimpleCommand>,
	non_posix_simple: Option<&RegoNonPosixSimple>,
	norm_segs: &[String],
	rules: &'a [NormalizedBashRule],
	allowed_env_vars: &HashSet<String>,
) -> Option<&'a NormalizedBashRule> {
	for rule in rules {
		let matched = match rule.approval {
			RuleApproval::Allow => {
				simple_command_allows_rule(norm_cmd, simple, non_posix_simple, rule, allowed_env_vars)
			},
			RuleApproval::Deny | RuleApproval::Prompt => {
				segment_matches(norm_cmd, norm_segs, &rule.pattern)
			},
		};
		if matched {
			return Some(rule);
		}
	}
	None
}

fn first_whole_restriction<'a>(
	norm_cmd: &str,
	norm_segs: &[String],
	rules: &'a [NormalizedBashRule],
	approval: RuleApproval,
) -> Option<&'a NormalizedBashRule> {
	rules.iter().find(|r| {
		r.approval == approval
			&& norm_matches(norm_cmd, &r.pattern)
			&& !any_segment_matches(norm_segs, &r.pattern)
	})
}

fn first_segment_restriction<'a>(
	norm_segs: &[String],
	rules: &'a [NormalizedBashRule],
	approval: RuleApproval,
) -> Option<&'a NormalizedBashRule> {
	for seg in norm_segs {
		let first_rule = rules
			.iter()
			.find(|r| r.approval != RuleApproval::Allow && norm_matches(seg, &r.pattern));
		if let Some(rule) = first_rule
			&& rule.approval == approval
		{
			return Some(rule);
		}
	}
	None
}

fn find_non_compound_restriction_rule<'a>(
	norm_cmd: &str,
	norm_segs: &[String],
	rules: &'a [NormalizedBashRule],
) -> Option<&'a NormalizedBashRule> {
	first_whole_restriction(norm_cmd, norm_segs, rules, RuleApproval::Deny)
		.or_else(|| first_segment_restriction(norm_segs, rules, RuleApproval::Deny))
		.or_else(|| first_whole_restriction(norm_cmd, norm_segs, rules, RuleApproval::Prompt))
		.or_else(|| first_segment_restriction(norm_segs, rules, RuleApproval::Prompt))
}

fn normalized_all_restriction_segments(parsed: &ParsedBash) -> Vec<String> {
	let mut segs = Vec::new();
	if !parsed.non_posix && parsed.valid {
		segs.extend(
			parsed
				.restriction_segments
				.iter()
				.map(|s| normalize_bash_whitespace(s)),
		);
	}
	segs.extend(
		parsed
			.fallback_restriction_segments
			.iter()
			.map(|s| normalize_bash_whitespace(s)),
	);
	segs.extend(
		parsed
			.extra_restriction_segments
			.iter()
			.map(|s| normalize_bash_whitespace(s)),
	);
	segs
}

fn normalized_clause_segments(clause: &RegoAndClause, include_fallback: bool) -> Vec<String> {
	let mut segs: Vec<String> = clause
		.restriction_segments
		.iter()
		.map(|s| normalize_bash_whitespace(s))
		.collect();
	if include_fallback {
		segs.extend(
			clause
				.fallback_restriction_segments
				.iter()
				.map(|s| normalize_bash_whitespace(s)),
		);
	}
	segs
}

fn whole_chain_only_restriction(
	norm_cmd: &str,
	clauses: &[(String, Vec<String>)],
	rule: &NormalizedBashRule,
) -> bool {
	rule.approval != RuleApproval::Allow
		&& norm_matches(norm_cmd, &rule.pattern)
		&& !clauses
			.iter()
			.any(|(c_text, c_segs)| segment_matches(c_text, c_segs, &rule.pattern))
}

pub(crate) fn eval_bash_patterns_generic(
	command: &str,
	parsed: &ParsedBash,
	cfg: &ParsedBashPatternCfg,
	eligibility: &BashPatternEligibility,
) -> BashPatternMatchResult {
	let norm_cmd = normalize_bash_whitespace(command);
	if cfg.rules.is_empty() {
		return BashPatternMatchResult::unmatched();
	}

	if !eligibility.compound_allow {
		let norm_segs = normalized_all_restriction_segments(parsed);
		let valid_single = if !parsed.non_posix && parsed.valid {
			parsed.single.as_ref()
		} else {
			None
		};
		let matched = eval_simple_or_restriction(
			eligibility.simple_allow,
			&norm_cmd,
			valid_single,
			parsed.non_posix_simple.as_ref(),
			&norm_segs,
			&cfg.rules,
			&cfg.allowed_env_vars,
		);
		return matched
			.map_or_else(BashPatternMatchResult::unmatched, BashPatternMatchResult::from_rule);
	}

	let Some(clauses) = parsed.and_chain.as_deref() else {
		return BashPatternMatchResult::unmatched();
	};
	let prepared: Vec<(String, Vec<String>)> = clauses
		.iter()
		.map(|c| (normalize_bash_whitespace(&c.text), normalized_clause_segments(c, false)))
		.collect();

	if let Some(rule) = cfg.rules.iter().find(|r| {
		r.approval == RuleApproval::Deny && whole_chain_only_restriction(&norm_cmd, &prepared, r)
	}) {
		return BashPatternMatchResult::from_decision("deny", rule);
	}

	let clause_matches: Vec<Option<&NormalizedBashRule>> = clauses
		.iter()
		.zip(&prepared)
		.map(|(c, (c_text, c_segs))| {
			match_allow_or_restriction_rule(
				c_text,
				c.simple.as_ref(),
				None,
				c_segs,
				&cfg.rules,
				&cfg.allowed_env_vars,
			)
		})
		.collect();

	if let Some(rule) = clause_matches
		.iter()
		.flatten()
		.find(|r| r.approval == RuleApproval::Deny)
	{
		return BashPatternMatchResult::from_decision("deny", rule);
	}
	if let Some(rule) = cfg.rules.iter().find(|r| {
		r.approval == RuleApproval::Prompt && whole_chain_only_restriction(&norm_cmd, &prepared, r)
	}) {
		return BashPatternMatchResult::from_decision("prompt", rule);
	}
	if let Some(rule) = clause_matches
		.iter()
		.flatten()
		.find(|r| r.approval == RuleApproval::Prompt)
	{
		return BashPatternMatchResult::from_decision("prompt", rule);
	}
	if !clause_matches.is_empty()
		&& clause_matches
			.iter()
			.all(|m| matches!(m, Some(r) if r.approval == RuleApproval::Allow))
	{
		return BashPatternMatchResult { decision: "allow", matched_pattern: String::new() };
	}
	BashPatternMatchResult::unmatched()
}

pub(crate) fn eval_bash_segments_generic(
	command: &str,
	parsed: &ParsedBash,
	auth_cfg: &ParsedBashPatternCfg,
	sess_cfg: &ParsedBashPatternCfg,
	clause_info: &BashSegmentClauseInfo,
) -> Option<Vec<BashSegmentRow>> {
	if !auth_cfg.allow_compound_commands
		|| !sess_cfg.allow_compound_commands
		|| parsed.non_posix
		|| !parsed.valid
		|| parsed.has_control_chars
		|| parsed.has_comment
		|| !parsed.extra_restriction_segments.is_empty()
	{
		return None;
	}
	let clauses = parsed.and_chain.as_deref()?;
	let norm_cmd = normalize_bash_whitespace(command);
	let prepared: Vec<(String, Vec<String>)> = clauses
		.iter()
		.map(|c| (normalize_bash_whitespace(&c.text), normalized_clause_segments(c, true)))
		.collect();

	let whole_only_restriction = auth_cfg
		.rules
		.iter()
		.chain(&sess_cfg.rules)
		.any(|r| whole_chain_only_restriction(&norm_cmd, &prepared, r));
	if whole_only_restriction {
		return None;
	}

	let any_clause_critical = (0..clauses.len()).any(|i| clause_info.critical_indices.contains(&i));
	if clause_info.whole_critical && !any_clause_critical {
		return None;
	}

	let mut rows = Vec::with_capacity(clauses.len());
	for (i, (clause, (c_text, c_segs))) in clauses.iter().zip(&prepared).enumerate() {
		let allow_eligible = clause_info.allowed_indices.contains(&i);
		let tainted = clause_info.tainted_indices.contains(&i);
		let critical = clause_info.critical_indices.contains(&i);
		let auth_rule = eval_clause_rule(allow_eligible, c_text, clause, c_segs, auth_cfg);
		let sess_rule = eval_clause_rule(allow_eligible, c_text, clause, c_segs, sess_cfg);
		let prompt_pat = match (auth_rule, sess_rule) {
			(Some(r), _) if r.approval == RuleApproval::Prompt => Some(r.pattern.as_str()),
			(_, Some(r)) if r.approval == RuleApproval::Prompt => Some(r.pattern.as_str()),
			_ => None,
		};
		let sess_denied = matches!(sess_rule, Some(r) if r.approval == RuleApproval::Deny);
		let auth_allow = auth_rule.filter(|r| r.approval == RuleApproval::Allow);

		let (allowed, reason) = if !tainted
			&& allow_eligible
			&& !critical
			&& prompt_pat.is_none()
			&& !sess_denied
			&& let Some(r) = auth_allow
		{
			(true, format!("allowed: {}", r.pattern))
		} else if let Some(pat) = prompt_pat {
			(false, format!("prompt: {pat}"))
		} else if critical {
			(false, "critical pattern".to_owned())
		} else {
			(false, "requires approval".to_owned())
		};
		rows.push(BashSegmentRow { text: clause.text.clone(), allowed, reason });
	}
	Some(rows)
}

fn eval_simple_or_restriction<'a>(
	allow_eligible: bool,
	norm_cmd: &str,
	simple: Option<&RegoSimpleCommand>,
	non_posix_simple: Option<&RegoNonPosixSimple>,
	norm_segs: &[String],
	rules: &'a [NormalizedBashRule],
	allowed_env_vars: &HashSet<String>,
) -> Option<&'a NormalizedBashRule> {
	if allow_eligible {
		match_allow_or_restriction_rule(
			norm_cmd,
			simple,
			non_posix_simple,
			norm_segs,
			rules,
			allowed_env_vars,
		)
	} else {
		find_non_compound_restriction_rule(norm_cmd, norm_segs, rules)
	}
}

fn eval_clause_rule<'a>(
	allow_eligible: bool,
	c_text: &str,
	clause: &RegoAndClause,
	c_segs: &[String],
	cfg: &'a ParsedBashPatternCfg,
) -> Option<&'a NormalizedBashRule> {
	eval_simple_or_restriction(
		allow_eligible,
		c_text,
		clause.simple.as_ref(),
		None,
		c_segs,
		&cfg.rules,
		&cfg.allowed_env_vars,
	)
}
