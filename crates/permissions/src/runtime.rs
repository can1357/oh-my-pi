//! Single-crossing `PermissionRuntime` orchestrating policy compilation,
//! in-process bash analysis, grant & nudge state, layered evaluation, and
//! post-combine invariants.

use std::{collections::HashSet, path::Path};

use regorus::Value as RegoValue;
use serde::Serialize;
use serde_json::{Value as JsonValue, json};

use crate::{
	combiner::{
		InvariantContext, apply_judge_results, combine_layered_decisions,
		enforce_post_combine_invariants, tighten_with_fail_closed,
	},
	engine::{PolicyEngineCache, evaluate_engine},
	grants::{GrantStore, GrantStoreError},
	nudges::NudgeStore,
	paths::path_within,
	shell::is_tool_command_line,
	types::{
		BashSegmentStatus, CoveringFolder, GrantScope, PermissionAction, PermissionDecision,
		PermissionExplainResult, PermissionGrantSpec, PermissionJudgeVerdict, PermissionPromptSpec,
		PermissionRequest, PermissionTarget, PermissionTier, PolicyConfigSnapshot, PolicyScope,
		RestrictionPath, ToolApprovalHint,
	},
};

/// Evaluation context required when merging async LLM judge verdicts into a
/// prior [`PermissionDecision`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct JudgeContext<'a> {
	pub has_provider_safety_checks: bool,
	pub private_approval:           bool,
	pub session_id:                 &'a str,
	pub subject_name:               &'a str,
	pub args_json:                  &'a str,
}

/// Stateful permissions runtime owning compiled Rego policy cache, persistent
/// (`redb`) + session grant storage, and session nudge memory.
#[derive(Debug)]
pub struct PermissionRuntime {
	cache:  PolicyEngineCache,
	grants: GrantStore,
	nudges: NudgeStore,
}

impl PermissionRuntime {
	/// Create a runtime backed by `<agent_dir>/permissions.redb`.
	#[must_use]
	pub fn new(agent_dir: impl AsRef<Path>) -> Self {
		Self {
			cache:  PolicyEngineCache::new(),
			grants: GrantStore::new(agent_dir),
			nudges: NudgeStore::new(),
		}
	}

	/// Single-crossing evaluation: computes bash facts in-process (for
	/// `subject.kind == "bash"`), injects active grants & session nudges,
	/// evaluates operator + project layers, combines with `tighten_only`, and
	/// enforces hard runtime invariants.
	#[must_use]
	pub fn evaluate(
		&self,
		request: &PermissionRequest,
		snapshot: &PolicyConfigSnapshot,
	) -> PermissionDecision {
		self.evaluate_core(request, snapshot, false).0
	}

	/// Evaluate and return detailed operator/project trace diagnostics.
	#[must_use]
	pub fn explain(
		&self,
		request: &PermissionRequest,
		snapshot: &PolicyConfigSnapshot,
	) -> PermissionExplainResult {
		let (decision, trace) = self.evaluate_core(request, snapshot, true);
		trace.unwrap_or_else(|| PermissionExplainResult {
			operator_decision: decision.clone(),
			decision,
			project_decision: None,
			operator_modules: Vec::new(),
			project_modules: Vec::new(),
			project_error: None,
			prints: Vec::new(),
		})
	}

	fn evaluate_core(
		&self,
		request: &PermissionRequest,
		snapshot: &PolicyConfigSnapshot,
		collect_trace: bool,
	) -> (PermissionDecision, Option<PermissionExplainResult>) {
		let bundle = match self.cache.get_or_compile(snapshot) {
			Ok(bundle) => bundle,
			Err(err) => {
				return fail_closed_result(
					format!("Permission policy compilation failed: {err}"),
					"builtin.policy_compile_error",
					request.subject.tier,
					err,
					collect_trace,
				);
			},
		};

		let has_project_engine = bundle.project_engine.is_some();
		let built = match self.build_rego_inputs(request, snapshot, &bundle, has_project_engine) {
			Ok(built) => built,
			Err(err) => {
				return fail_closed_result(
					format!("Permission input serialization failed: {err}"),
					"builtin.policy_error",
					request.subject.tier,
					err,
					collect_trace,
				);
			},
		};

		let BuiltRegoInputs { operator_input, mut project_ctx, effective_tier, args_json } = built;
		let op_eval = evaluate_engine(
			&bundle.operator_engine,
			operator_input,
			effective_tier,
			"operator",
			has_project_engine,
		);
		let mut prints = op_eval.prints;

		// If operator plugin discovery failed, fail closed WITHOUT downgrading an
		// operator hard Deny and without letting a generic prompt reason hide the
		// discovery error.
		let operator_decision = tighten_plugin_discovery_error(
			Some(op_eval.decision),
			snapshot.operator_plugin_error.as_deref(),
			"Operator plugin policy discovery failed",
			"builtin.plugin_policy_load_error",
			effective_tier,
		)
		.expect("operator decision is always Some");

		let mut project_decision = if let Some(proj_engine) = &bundle.project_engine {
			let operator_path_grant_approved = operator_decision.action == PermissionAction::Approve
				&& operator_decision.rule_id.as_deref() == Some("builtin.path_grant_matched");
			let operator_offers_path_grants = operator_decision.action == PermissionAction::Prompt
				&& operator_decision.prompt.as_ref().is_some_and(|p| {
					p.options.iter().any(|opt| {
						opt.all_grants()
							.any(|g| g.fact.get("kind").and_then(JsonValue::as_str) == Some("path_tier"))
					})
				});
			if let Some(ctx) = project_ctx.as_mut() {
				ctx.inherited_capabilities = op_eval.capabilities;
				ctx.operator_path_grant_approved = operator_path_grant_approved;
				ctx.operator_offers_path_grants = operator_offers_path_grants;
			}
			match project_ctx
				.as_ref()
				.ok_or_else(|| "missing project input".to_owned())
				.and_then(|ctx| ctx.to_rego_value())
			{
				Ok(proj_input) => {
					let proj_eval =
						evaluate_engine(proj_engine, proj_input, effective_tier, "project", false);
					prints.extend(proj_eval.prints);
					Some(proj_eval.decision)
				},
				Err(err) => Some(PermissionDecision::fail_closed(
					format!("Project input serialization failed: {err}"),
					"builtin.policy_error",
					effective_tier,
				)),
			}
		} else {
			bundle.project_compile_error.as_ref().map(|err| {
				PermissionDecision::fail_closed(
					format!("Project policy failed to load: {err}"),
					"builtin.project_policy_error",
					effective_tier,
				)
			})
		};

		// If project plugin discovery failed, tighten the project layer
		// fail-closed (isolated from operator denies and user plugins).
		project_decision = tighten_plugin_discovery_error(
			project_decision,
			snapshot.project_plugin_error.as_deref(),
			"Project plugin policy discovery failed",
			"builtin.project_plugin_policy_error",
			effective_tier,
		);

		// When `private_approval` masks `restriction_paths` from untrusted
		// project Rego, host-owned built-in `tools.restrictedFolders` from
		// project config still matches the real execution paths so a masked value
		// in content cannot bypass a folder prompt.
		if request.private_approval {
			project_decision = tighten_private_project_restricted_folder(
				project_decision,
				snapshot,
				&request.restriction_paths,
				effective_tier,
			);
		}

		let op_for_trace = collect_trace.then(|| operator_decision.clone());
		let proj_for_trace = collect_trace.then(|| project_decision.clone()).flatten();

		let combined = combine_layered_decisions(operator_decision, project_decision, &snapshot.cwd);
		let final_decision = enforce_post_combine_invariants(combined, &InvariantContext {
			has_provider_safety_checks: !request.provider_safety_checks.is_empty(),
			private_approval:           request.private_approval,
			session_id:                 &request.session_id,
			subject_name:               &request.subject.name,
			args_json:                  &args_json,
			nudges:                     &self.nudges,
		});

		let trace = collect_trace.then(|| PermissionExplainResult {
			operator_decision: op_for_trace.unwrap_or_else(|| final_decision.clone()),
			decision: final_decision.clone(),
			project_decision: proj_for_trace,
			operator_modules: bundle.operator_modules.clone(),
			project_modules: bundle.project_modules.clone(),
			project_error: bundle
				.project_compile_error
				.clone()
				.or_else(|| snapshot.project_plugin_error.clone()),
			prints,
		});
		(final_decision, trace)
	}

	/// Merge async LLM judge verdicts into a prior decision using the same
	/// Rust precedence and loop-breaker invariants.
	#[must_use]
	pub fn apply_judge_results(
		&self,
		base: PermissionDecision,
		verdicts: &[PermissionJudgeVerdict],
		ctx: &JudgeContext<'_>,
	) -> PermissionDecision {
		apply_judge_results(base, verdicts, &InvariantContext {
			has_provider_safety_checks: ctx.has_provider_safety_checks,
			private_approval:           ctx.private_approval,
			session_id:                 ctx.session_id,
			subject_name:               ctx.subject_name,
			args_json:                  ctx.args_json,
			nudges:                     &self.nudges,
		})
	}

	/// Evaluate compound `&&` bash segments for approval prompt formatting.
	#[must_use]
	pub fn evaluate_bash_segments(
		&self,
		command: &str,
		shell: Option<&str>,
		snapshot: &PolicyConfigSnapshot,
	) -> Option<Vec<BashSegmentStatus>> {
		if !snapshot.authority.bash.allow_compound_commands
			|| !snapshot.config.bash.allow_compound_commands
			|| snapshot.project_plugin_error.is_some()
			|| snapshot.operator_plugin_error.is_some()
		{
			return None;
		}
		let bundle = self.cache.get_or_compile(snapshot).ok()?;
		if bundle.project_compile_error.is_some() {
			return None;
		}
		let mut engine = bundle
			.project_engine
			.as_ref()
			.unwrap_or(&bundle.operator_engine)
			.clone();
		let input_json = serde_json::to_string(&json!({
			"subject": {
				"kind": "bash",
				"command": command,
				"shell": shell.unwrap_or(""),
			}
		}))
		.ok()?;
		let rego_input = RegoValue::from_json_str(&input_json).ok()?;
		engine.set_input(rego_input);
		let val = engine
			.eval_rule("data.omp.permissions.internal.bash_segment_statuses".to_owned())
			.ok()?;
		if matches!(val, RegoValue::Undefined | RegoValue::Null) {
			return None;
		}
		let json_str = val.to_json_str().ok()?;
		serde_json::from_str(&json_str).ok()
	}

	/// Record a session or persistent (`redb`) grant.
	///
	/// # Errors
	/// Returns [`GrantStoreError`] if persisting a
	/// [`crate::GrantScope::Persistent`] grant to disk fails.
	pub fn record_grant(
		&self,
		session_id: &str,
		grant: PermissionGrantSpec,
	) -> Result<(), GrantStoreError> {
		self.grants.record(session_id, grant)
	}

	/// Revoke a single grant by `scope` and `key`, returning `true` if a grant
	/// was removed.
	///
	/// # Errors
	/// Returns [`GrantStoreError`] if removing a
	/// [`GrantScope::Persistent`] grant from disk fails.
	pub fn revoke_grant(
		&self,
		session_id: &str,
		scope: GrantScope,
		key: &str,
	) -> Result<bool, GrantStoreError> {
		self.grants.revoke(session_id, scope, key)
	}

	/// Revoke a grant matching `scope`, `key`, and optional `(issuer,
	/// workspace_cwd)` identity.
	///
	/// # Errors
	/// Returns [`GrantStoreError`] if removing a
	/// [`crate::GrantScope::Persistent`] grant from disk fails.
	pub fn revoke_grant_matching(
		&self,
		session_id: &str,
		scope: GrantScope,
		key: &str,
		issuer: Option<PolicyScope>,
		workspace_cwd: Option<&str>,
	) -> Result<bool, GrantStoreError> {
		self
			.grants
			.revoke_matching(session_id, scope, key, issuer, workspace_cwd)
	}

	/// Check which keys in `keys` are currently present in persistent or
	/// session grants without cloning the full grant list.
	#[must_use]
	pub fn has_grants(&self, session_id: &str, keys: &[String]) -> Vec<String> {
		self.grants.has_grants(session_id, keys)
	}

	/// Import legacy `approval-cache.db` grants at most once per
	/// `permissions.redb`; `false` when a prior import or `clear_all_grants`
	/// already ran.
	///
	/// # Errors
	/// Returns [`GrantStoreError`] if opening or committing the grant database
	/// fails.
	pub fn import_legacy_grants_once(
		&self,
		grants: &[PermissionGrantSpec],
	) -> Result<bool, GrantStoreError> {
		self.grants.import_legacy_once(grants)
	}

	/// List all active (persistent + session) grants for `session_id`.
	#[must_use]
	pub fn list_grants(&self, session_id: &str) -> Vec<PermissionGrantSpec> {
		self.grants.list_active(session_id)
	}

	/// Record a nudge key as shown in `session_id` for the operator layer.
	pub fn record_nudge(&self, session_id: &str, nudge_key: impl Into<String>) {
		self.nudges.record(session_id, nudge_key);
	}

	/// Record a nudge key as shown in `session_id` for a specific policy layer.
	pub fn record_nudge_for_layer(
		&self,
		session_id: &str,
		nudge_key: impl Into<String>,
		layer: PolicyScope,
	) {
		self.nudges.record_for_layer(session_id, nudge_key, layer);
	}

	/// Reset all nudges for `session_id` after context compaction.
	pub fn reset_nudges_on_compaction(&self, session_id: &str) {
		self.nudges.reset_on_compaction(session_id);
	}

	/// Clear session-scoped grants and nudges for `session_id`.
	pub fn clear_session(&self, session_id: &str) {
		self.grants.clear_session(session_id);
		self.nudges.delete_session(session_id);
	}

	/// Clear only session-scoped grants whose `key` starts with `prefix`.
	pub fn clear_session_grants_by_prefix(&self, session_id: &str, prefix: &str) {
		self.grants.clear_session_prefix(session_id, prefix);
	}

	/// Clear all persistent (`redb`) and session grants (`/forget-approvals`).
	///
	/// # Errors
	/// Returns [`GrantStoreError`] if clearing the persistent grant database
	/// fails.
	pub fn clear_all_grants(&self) -> Result<(), GrantStoreError> {
		self.grants.clear_all()
	}

	/// Invalidate the compiled policy engine cache (e.g. on plugin
	/// install/toggle).
	pub fn invalidate_cache(&self) {
		self.cache.clear();
	}

	fn build_rego_inputs<'a>(
		&self,
		request: &'a PermissionRequest,
		snapshot: &'a PolicyConfigSnapshot,
		bundle: &'a crate::engine::CompiledBundle,
		need_project_input: bool,
	) -> Result<BuiltRegoInputs<'a>, String> {
		let (op_grants, proj_grants) = if request.private_approval {
			(Vec::new(), Vec::new())
		} else {
			self
				.grants
				.list_active_for_layers(&request.session_id, &snapshot.cwd, need_project_input)
		};
		let op_nudges = self
			.nudges
			.list_for_layer(&request.session_id, PolicyScope::User);
		let args_json = serde_json::to_string(&request.args).map_err(|e| e.to_string())?;

		let mut effective_tier = request.subject.tier;
		let is_bash = request.subject.kind == "bash";
		let bash_command = is_bash.then(|| {
			let raw_cmd = request
				.subject
				.command
				.as_deref()
				.or_else(|| {
					request
						.args
						.as_object()
						.and_then(|o| o.get("command"))
						.and_then(JsonValue::as_str)
				})
				.unwrap_or("");
			if !request.subject.tool_commands.is_empty() {
				let tool_set: HashSet<&str> = request
					.subject
					.tool_commands
					.iter()
					.map(String::as_str)
					.collect();
				if is_tool_command_line(raw_cmd, &tool_set) {
					effective_tier = PermissionTier::Read;
				}
			}
			raw_cmd
		});

		let is_cfg = request.subject.kind == "cfg";
		let subject = RegoSubject {
			kind:               &request.subject.kind,
			name:               &request.subject.name,
			command:            bash_command,
			shell:              is_bash.then(|| request.subject.shell.as_deref().unwrap_or("")),
			tool_commands:      is_bash.then_some(request.subject.tool_commands.as_slice()),
			service_name:       is_bash
				.then_some(request.subject.service_name.as_deref())
				.flatten(),
			tier:               effective_tier,
			legacy_policy_name: request.subject.legacy_policy_name.as_deref(),
			aliases:            (!request.subject.aliases.is_empty())
				.then_some(request.subject.aliases.as_slice()),
			tool_hint:          request.subject.tool_hint.as_ref(),
			save:               is_cfg.then_some(request.subject.save),
			cfg_key:            is_cfg
				.then_some(request.subject.cfg_key.as_deref())
				.flatten(),
			base_policy:        request.subject.base_policy.as_deref(),
		};

		let dynamic_op = (!request.permitted_capabilities.is_empty()).then(|| {
			bundle
				.operator_capability_groups
				.expand_capability_policies(
					&snapshot.authority.capabilities,
					&request.permitted_capabilities,
				)
		});
		let (op_cap_policies, op_permitted) = match &dynamic_op {
			Some((policies, permitted)) => (policies, permitted.as_slice()),
			None => {
				(&bundle.operator_static_capabilities, bundle.operator_static_permitted.as_slice())
			},
		};

		static EMPTY_CAPS: std::sync::LazyLock<
			std::collections::BTreeMap<String, crate::engine::EffectiveCapabilityPolicy>,
		> = std::sync::LazyLock::new(std::collections::BTreeMap::new);
		static EMPTY_ARGS: std::sync::LazyLock<JsonValue> = std::sync::LazyLock::new(|| json!({}));
		let op_input = RegoInput {
			session_id: &request.session_id,
			channel: &request.channel,
			cwd: &snapshot.cwd,
			home_dir: &snapshot.home_dir,
			subject,
			args: &request.args,
			targets: &request.targets,
			restriction_paths: &request.restriction_paths,
			available_tools: &request.available_tools,
			provider_safety_checks: &request.provider_safety_checks,
			grants: op_grants,
			nudges: op_nudges,
			has_ui: request.has_ui,
			auto_approve: request.auto_approve,
			acp_bypass: request.acp_bypass,
			acp_explicit_yolo: request.acp_explicit_yolo,
			covering_folder: request.covering_folder.as_ref(),
			target_label: request.target_label.as_deref(),
			target_always_label: request.target_always_label.as_deref(),
			capability_policies: &EMPTY_CAPS,
			permitted_capabilities: &[],
			inherited_capabilities: &[],
			operator_path_grant_approved: false,
			operator_offers_path_grants: false,
		};

		let op_json = serde_json::to_string(&RegoInput {
			capability_policies: op_cap_policies,
			permitted_capabilities: op_permitted,
			..op_input.clone()
		})
		.map_err(|e| e.to_string())?;
		let operator_input = RegoValue::from_json_str(&op_json).map_err(|e| e.to_string())?;

		let project_ctx = need_project_input.then(|| {
			let mut base = op_input;
			if request.private_approval {
				let proj_args = request.project_args.as_ref().unwrap_or(&EMPTY_ARGS);
				base.args = proj_args;
				if is_bash {
					let proj_cmd = request
						.project_command
						.as_deref()
						.or_else(|| {
							proj_args
								.as_object()
								.and_then(|o| o.get("command"))
								.and_then(JsonValue::as_str)
						})
						.unwrap_or("");
					base.subject.command = Some(proj_cmd);
				}
				base.targets = &[];
				base.restriction_paths = &[];
				base.covering_folder = None;
				base.target_label = None;
				base.target_always_label = None;
			}
			let dynamic_proj = (!request.permitted_capabilities.is_empty()).then(|| {
				bundle.project_capability_groups.expand_capability_policies(
					&snapshot.config.capabilities,
					&request.permitted_capabilities,
				)
			});
			ProjectInputCtx {
				base,
				proj_grants,
				proj_nudges: self
					.nudges
					.list_for_layer(&request.session_id, PolicyScope::Project),
				dynamic_proj,
				static_proj_caps: &bundle.project_static_capabilities,
				static_proj_permitted: &bundle.project_static_permitted,
				inherited_capabilities: Vec::new(),
				operator_path_grant_approved: false,
				operator_offers_path_grants: false,
			}
		});
		Ok(BuiltRegoInputs { operator_input, project_ctx, effective_tier, args_json })
	}
}

fn tighten_plugin_discovery_error(
	existing: Option<PermissionDecision>,
	error: Option<&str>,
	prefix: &str,
	rule_id: &str,
	tier: PermissionTier,
) -> Option<PermissionDecision> {
	let Some(err) = error else {
		return existing;
	};
	let fail = PermissionDecision::fail_closed(format!("{prefix}: {err}"), rule_id, tier);
	Some(match existing {
		Some(dec) => tighten_with_fail_closed(dec, fail),
		None => fail,
	})
}

/// Match project-only `tools.restrictedFolders` entries against the real
/// execution `restriction_paths` when `private_approval` hides those paths from
/// untrusted project Rego. Preserves higher-priority project decisions (hard
/// denies, compile/discovery errors, or Band > 800 rules).
fn tighten_private_project_restricted_folder(
	existing: Option<PermissionDecision>,
	snapshot: &PolicyConfigSnapshot,
	restriction_paths: &[RestrictionPath],
	tier: PermissionTier,
) -> Option<PermissionDecision> {
	if restriction_paths.is_empty() || snapshot.config.restricted_folders.is_empty() {
		return existing;
	}
	let matched = snapshot.config.restricted_folders.iter().find(|folder| {
		!snapshot.authority.restricted_folders.contains(folder)
			&& restriction_paths.iter().any(|entry| {
				path_within(&folder.key, &entry.path)
					|| (entry.recursive && path_within(&entry.path, &folder.key))
			})
	});
	let Some(folder) = matched else {
		return existing;
	};
	let mut restriction = PermissionDecision {
		action:         PermissionAction::Prompt,
		source:         Some("restriction".to_owned()),
		rule_id:        Some("builtin.restricted_folder".to_owned()),
		issuer:         Some(PolicyScope::Project),
		tier:           Some(tier),
		priority:       Some(800),
		r#override:     Some(true),
		policy_key:     None,
		reason:         Some(format!("Restricted folder: {}", folder.label)),
		directions:     None,
		suggested_tool: None,
		nudge_key:      None,
		prompt:         Some(PermissionPromptSpec {
			cacheable: false,
			options: Vec::new(),
			..PermissionPromptSpec::default()
		}),
		judge_checks:   None,
		prints:         None,
	};
	match existing {
		Some(dec)
			if dec.action == PermissionAction::Deny
				|| dec.source.as_deref() == Some("error")
				|| dec.priority.unwrap_or(0) > 800 =>
		{
			Some(dec)
		},
		Some(dec) => {
			if let Some(existing_tier) = dec.tier {
				restriction.tier = Some(existing_tier.min(tier));
			}
			restriction.prints = dec.prints;
			restriction.judge_checks = dec.judge_checks;
			Some(restriction)
		},
		None => Some(restriction),
	}
}

fn fail_closed_result(
	reason: String,
	rule_id: &str,
	tier: PermissionTier,
	project_error: String,
	collect_trace: bool,
) -> (PermissionDecision, Option<PermissionExplainResult>) {
	let dec = PermissionDecision::fail_closed(reason, rule_id, tier);
	let trace = collect_trace.then(|| PermissionExplainResult {
		operator_decision: dec.clone(),
		decision:          dec.clone(),
		project_decision:  None,
		operator_modules:  Vec::new(),
		project_modules:   Vec::new(),
		project_error:     Some(project_error),
		prints:            Vec::new(),
	});
	(dec, trace)
}

#[derive(Clone, Copy, Serialize)]
struct RegoSubject<'a> {
	kind:               &'a str,
	name:               &'a str,
	#[serde(skip_serializing_if = "Option::is_none")]
	command:            Option<&'a str>,
	#[serde(skip_serializing_if = "Option::is_none")]
	shell:              Option<&'a str>,
	#[serde(skip_serializing_if = "Option::is_none")]
	tool_commands:      Option<&'a [String]>,
	#[serde(skip_serializing_if = "Option::is_none")]
	service_name:       Option<&'a str>,
	tier:               PermissionTier,
	#[serde(skip_serializing_if = "Option::is_none")]
	legacy_policy_name: Option<&'a str>,
	#[serde(skip_serializing_if = "Option::is_none")]
	aliases:            Option<&'a [String]>,
	#[serde(skip_serializing_if = "Option::is_none")]
	tool_hint:          Option<&'a ToolApprovalHint>,
	#[serde(skip_serializing_if = "Option::is_none")]
	save:               Option<bool>,
	#[serde(skip_serializing_if = "Option::is_none")]
	cfg_key:            Option<&'a str>,
	#[serde(skip_serializing_if = "Option::is_none")]
	base_policy:        Option<&'a str>,
}

#[derive(Clone, Serialize)]
struct RegoInput<'a> {
	session_id: &'a str,
	channel: &'a str,
	cwd: &'a str,
	home_dir: &'a str,
	subject: RegoSubject<'a>,
	args: &'a JsonValue,
	targets: &'a [PermissionTarget],
	restriction_paths: &'a [RestrictionPath],
	available_tools: &'a [String],
	provider_safety_checks: &'a [JsonValue],
	grants: Vec<PermissionGrantSpec>,
	nudges: Vec<String>,
	has_ui: bool,
	auto_approve: bool,
	acp_bypass: bool,
	acp_explicit_yolo: bool,
	#[serde(skip_serializing_if = "Option::is_none")]
	covering_folder: Option<&'a CoveringFolder>,
	#[serde(skip_serializing_if = "Option::is_none")]
	target_label: Option<&'a str>,
	#[serde(skip_serializing_if = "Option::is_none")]
	target_always_label: Option<&'a str>,
	#[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
	capability_policies:
		&'a std::collections::BTreeMap<String, crate::engine::EffectiveCapabilityPolicy>,
	#[serde(skip_serializing_if = "<[String]>::is_empty")]
	permitted_capabilities: &'a [String],
	#[serde(skip_serializing_if = "<[String]>::is_empty")]
	inherited_capabilities: &'a [String],
	#[serde(skip_serializing_if = "std::ops::Not::not")]
	operator_path_grant_approved: bool,
	#[serde(skip_serializing_if = "std::ops::Not::not")]
	operator_offers_path_grants: bool,
}

struct ProjectInputCtx<'a> {
	base: RegoInput<'a>,
	proj_grants: Vec<PermissionGrantSpec>,
	proj_nudges: Vec<String>,
	dynamic_proj: Option<(
		std::collections::BTreeMap<String, crate::engine::EffectiveCapabilityPolicy>,
		Vec<String>,
	)>,
	static_proj_caps:
		&'a std::collections::BTreeMap<String, crate::engine::EffectiveCapabilityPolicy>,
	static_proj_permitted: &'a [String],
	inherited_capabilities: Vec<String>,
	operator_path_grant_approved: bool,
	operator_offers_path_grants: bool,
}

impl ProjectInputCtx<'_> {
	fn to_rego_value(&self) -> Result<RegoValue, String> {
		let (proj_cap_policies, proj_permitted) = match &self.dynamic_proj {
			Some((policies, permitted)) => (policies, permitted.as_slice()),
			None => (self.static_proj_caps, self.static_proj_permitted),
		};
		let mut input = self.base.clone();
		input.grants.clone_from(&self.proj_grants);
		input.nudges.clone_from(&self.proj_nudges);
		input.capability_policies = proj_cap_policies;
		input.permitted_capabilities = proj_permitted;
		input.inherited_capabilities = &self.inherited_capabilities;
		input.operator_path_grant_approved = self.operator_path_grant_approved;
		input.operator_offers_path_grants = self.operator_offers_path_grants;
		let json_str = serde_json::to_string(&input).map_err(|e| e.to_string())?;
		RegoValue::from_json_str(&json_str).map_err(|e| e.to_string())
	}
}

struct BuiltRegoInputs<'a> {
	operator_input: RegoValue,
	project_ctx:    Option<ProjectInputCtx<'a>>,
	effective_tier: PermissionTier,
	args_json:      String,
}

#[cfg(test)]
#[path = "runtime_tests.rs"]
mod tests;
