//! Thin N-API façade for `omp-permissions` (`PermissionRuntime`, policy
//! validation, path normalization, and public-URL classification).

use std::sync::Arc;

use napi::bindgen_prelude::*;
use napi_derive::napi;
use omp_permissions::{
	BashSegmentStatus, GrantScope, JudgeContext, MissingPathMode, PermissionDecision,
	PermissionGrantSpec, PermissionJudgeVerdict, PermissionRequest, PermissionRuntime,
	PolicyConfigSnapshot, PolicyScope,
};

use crate::task::{self, Blocking};

fn parse_json_arg<T: serde::de::DeserializeOwned>(json: &str, label: &str) -> Result<T> {
	serde_json::from_str(json)
		.map_err(|err| Error::new(Status::InvalidArg, format!("invalid {label} JSON: {err}")))
}

fn to_json_result<T: serde::Serialize>(val: &T) -> Result<String> {
	serde_json::to_string(val).map_err(|err| Error::new(Status::GenericFailure, err.to_string()))
}

/// Native stateful permissions runtime backed by `omp-permissions`
/// (`regorus` + `omp-shell` + `redb`).
#[napi]
pub struct NativePermissionRuntime {
	inner: Arc<PermissionRuntime>,
}

#[napi]
impl NativePermissionRuntime {
	/// Create a permissions runtime storing persistent grants at
	/// `<agentDir>/permissions.redb`.
	#[napi(constructor)]
	#[must_use]
	pub fn new(agent_dir: String) -> Self {
		Self { inner: Arc::new(PermissionRuntime::new(agent_dir)) }
	}

	/// Single-crossing evaluation: parses JSON request and config snapshot,
	/// runs in-process bash analysis + layered Rego evaluation + combiner +
	/// invariants, and returns the serialized `PermissionDecision` JSON.
	///
	/// # Errors
	/// Returns `InvalidArg` if `requestJson` or `snapshotJson` is malformed
	/// JSON.
	#[napi]
	pub fn evaluate(&self, request_json: String, snapshot_json: String) -> Result<String> {
		let request: PermissionRequest = parse_json_arg(&request_json, "request")?;
		let snapshot: PolicyConfigSnapshot = parse_json_arg(&snapshot_json, "snapshot")?;
		to_json_result(&self.inner.evaluate(&request, &snapshot))
	}

	/// Evaluate and return detailed operator/project trace diagnostics as JSON.
	///
	/// # Errors
	/// Returns `InvalidArg` if `requestJson` or `snapshotJson` is malformed
	/// JSON.
	#[napi]
	pub fn explain(&self, request_json: String, snapshot_json: String) -> Result<String> {
		let request: PermissionRequest = parse_json_arg(&request_json, "request")?;
		let snapshot: PolicyConfigSnapshot = parse_json_arg(&snapshot_json, "snapshot")?;
		to_json_result(&self.inner.explain(&request, &snapshot))
	}

	/// Async single-crossing evaluation on a background worker thread so policy
	/// discovery, compilation, and `redb` I/O never block the JS/TUI event loop.
	#[napi(ts_return_type = "Promise<string>")]
	pub fn evaluate_async(
		&self,
		request_json: String,
		snapshot_json: String,
	) -> AsyncTask<Blocking<String>> {
		let inner = Arc::clone(&self.inner);
		task::blocking("permissions.evaluate", (), move |_| {
			let request: PermissionRequest = parse_json_arg(&request_json, "request")?;
			let snapshot: PolicyConfigSnapshot = parse_json_arg(&snapshot_json, "snapshot")?;
			to_json_result(&inner.evaluate(&request, &snapshot))
		})
	}

	/// Async variant of `explain` running on a background worker thread.
	#[napi(ts_return_type = "Promise<string>")]
	pub fn explain_async(
		&self,
		request_json: String,
		snapshot_json: String,
	) -> AsyncTask<Blocking<String>> {
		let inner = Arc::clone(&self.inner);
		task::blocking("permissions.explain", (), move |_| {
			let request: PermissionRequest = parse_json_arg(&request_json, "request")?;
			let snapshot: PolicyConfigSnapshot = parse_json_arg(&snapshot_json, "snapshot")?;
			to_json_result(&inner.explain(&request, &snapshot))
		})
	}

	/// Merge async LLM judge verdicts into a prior decision JSON using the
	/// same Rust precedence and nudge loop-breaker invariants.
	///
	/// # Errors
	/// Returns `InvalidArg` if `decisionJson` or `verdictsJson` is malformed
	/// JSON.
	#[napi]
	pub fn apply_judge_results(
		&self,
		decision_json: String,
		verdicts_json: String,
		has_provider_safety_checks: bool,
		session_id: String,
		subject_name: String,
		args_json: String,
		private_approval: Option<bool>,
	) -> Result<String> {
		let base: PermissionDecision = parse_json_arg(&decision_json, "decision")?;
		let verdicts: Vec<PermissionJudgeVerdict> = parse_json_arg(&verdicts_json, "verdicts")?;
		let merged = self
			.inner
			.apply_judge_results(base, &verdicts, &JudgeContext {
				has_provider_safety_checks,
				private_approval: private_approval.unwrap_or(false),
				session_id: &session_id,
				subject_name: &subject_name,
				args_json: &args_json,
			});
		to_json_result(&merged)
	}

	/// Evaluate per-clause status for compound `&&` bash approval prompt
	/// display. Returns `null` when the command is not a displayable `&&` chain.
	///
	/// # Errors
	/// Returns `InvalidArg` if `snapshotJson` is malformed JSON.
	#[napi]
	pub fn evaluate_bash_segments(
		&self,
		command: String,
		shell: Option<String>,
		snapshot_json: String,
	) -> Result<Option<String>> {
		let snapshot: PolicyConfigSnapshot = parse_json_arg(&snapshot_json, "snapshot")?;
		let segments: Option<Vec<BashSegmentStatus>> =
			self
				.inner
				.evaluate_bash_segments(&command, shell.as_deref(), &snapshot);
		segments.as_ref().map(to_json_result).transpose()
	}

	/// Record a session or persistent (`redb`) grant.
	///
	/// # Errors
	/// Returns `InvalidArg` on bad JSON or `GenericFailure` on `redb` write
	/// error.
	#[napi]
	pub fn record_grant(&self, session_id: String, grant_json: String) -> Result<()> {
		let grant: PermissionGrantSpec = parse_json_arg(&grant_json, "grant")?;
		self
			.inner
			.record_grant(&session_id, grant)
			.map_err(|err| Error::new(Status::GenericFailure, err.to_string()))
	}

	/// Async variant of `recordGrant` running `redb` writes off the JS thread.
	#[napi(ts_return_type = "Promise<void>")]
	pub fn record_grant_async(
		&self,
		session_id: String,
		grant_json: String,
	) -> AsyncTask<Blocking<()>> {
		let inner = Arc::clone(&self.inner);
		task::blocking("permissions.record_grant", (), move |_| {
			let grant: PermissionGrantSpec = parse_json_arg(&grant_json, "grant")?;
			inner
				.record_grant(&session_id, grant)
				.map_err(|err| Error::new(Status::GenericFailure, err.to_string()))
		})
	}

	/// Revoke a single grant by `scope` (`"session"` or `"persistent"`), `key`,
	/// and optional `issuer` (`"user"` | `"project"`) / `workspaceCwd`,
	/// returning `true` if a grant was removed.
	///
	/// # Errors
	/// Returns `InvalidArg` for an unknown scope or issuer, or `GenericFailure`
	/// on `redb` error.
	#[napi]
	pub fn revoke_grant(
		&self,
		session_id: String,
		scope: String,
		key: String,
		issuer: Option<String>,
		workspace_cwd: Option<String>,
	) -> Result<bool> {
		let scope = parse_grant_scope(&scope)?;
		let issuer = parse_optional_policy_scope(issuer.as_deref())?;
		self
			.inner
			.revoke_grant_matching(&session_id, scope, &key, issuer, workspace_cwd.as_deref())
			.map_err(|err| Error::new(Status::GenericFailure, err.to_string()))
	}

	/// Async variant of `revokeGrant` running `redb` writes off the JS thread.
	#[napi(ts_return_type = "Promise<boolean>")]
	pub fn revoke_grant_async(
		&self,
		session_id: String,
		scope: String,
		key: String,
		issuer: Option<String>,
		workspace_cwd: Option<String>,
	) -> AsyncTask<Blocking<bool>> {
		let inner = Arc::clone(&self.inner);
		task::blocking("permissions.revoke_grant", (), move |_| {
			let scope = parse_grant_scope(&scope)?;
			let issuer = parse_optional_policy_scope(issuer.as_deref())?;
			inner
				.revoke_grant_matching(&session_id, scope, &key, issuer, workspace_cwd.as_deref())
				.map_err(|err| Error::new(Status::GenericFailure, err.to_string()))
		})
	}

	/// Import legacy grants at most once per `permissions.redb` (marker set in
	/// the same transaction; `clearAllGrants` also sets it). Returns `false` if
	/// already done.
	///
	/// # Errors
	/// Returns `InvalidArg` on bad JSON or `GenericFailure` on `redb` write
	/// error.
	#[napi]
	pub fn import_legacy_grants_once(&self, grants_json: String) -> Result<bool> {
		let grants: Vec<PermissionGrantSpec> = parse_json_arg(&grants_json, "grants")?;
		self
			.inner
			.import_legacy_grants_once(&grants)
			.map_err(|err| Error::new(Status::GenericFailure, err.to_string()))
	}

	/// Async variant of `importLegacyGrantsOnce` running off the JS thread.
	#[napi(ts_return_type = "Promise<boolean>")]
	pub fn import_legacy_grants_once_async(&self, grants_json: String) -> AsyncTask<Blocking<bool>> {
		let inner = Arc::clone(&self.inner);
		task::blocking("permissions.import_legacy_grants_once", (), move |_| {
			let grants: Vec<PermissionGrantSpec> = parse_json_arg(&grants_json, "grants")?;
			inner
				.import_legacy_grants_once(&grants)
				.map_err(|err| Error::new(Status::GenericFailure, err.to_string()))
		})
	}

	/// Check which keys in `keys` are currently present in persistent or
	/// session grants without serializing the full grant table.
	#[napi]
	pub fn has_grants(&self, session_id: String, keys: Vec<String>) -> Vec<String> {
		self.inner.has_grants(&session_id, &keys)
	}

	/// List active grants (persistent + session) for `sessionId` as JSON.
	///
	/// # Errors
	/// Returns `GenericFailure` if serialization fails.
	#[napi]
	pub fn list_grants(&self, session_id: String) -> Result<String> {
		to_json_result(&self.inner.list_grants(&session_id))
	}

	/// Record a nudge key as shown in `sessionId`, optionally scoped to
	/// `"project"` or `"user"`.
	#[napi]
	pub fn record_nudge(
		&self,
		session_id: String,
		nudge_key: String,
		scope: Option<String>,
	) -> Result<()> {
		let layer = match scope.as_deref() {
			None | Some("user") => omp_permissions::PolicyScope::User,
			Some("project") => omp_permissions::PolicyScope::Project,
			Some(other) => {
				return Err(Error::new(
					Status::InvalidArg,
					format!("Invalid nudge scope '{other}'; expected 'user' or 'project'"),
				));
			},
		};
		self
			.inner
			.record_nudge_for_layer(&session_id, nudge_key, layer);
		Ok(())
	}

	/// Reset all nudges for `sessionId` on compaction.
	#[napi]
	pub fn reset_nudges_on_compaction(&self, session_id: String) {
		self.inner.reset_nudges_on_compaction(&session_id);
	}

	/// Clear session-scoped grants and nudges for `sessionId`.
	#[napi]
	pub fn clear_session(&self, session_id: String) {
		self.inner.clear_session(&session_id);
	}

	/// Clear only session-scoped grants whose `key` starts with `prefix`.
	#[napi]
	pub fn clear_session_grants_by_prefix(&self, session_id: String, prefix: String) {
		self
			.inner
			.clear_session_grants_by_prefix(&session_id, &prefix);
	}

	/// Clear all persistent (`redb`) and session grants (`/forget-approvals`).
	///
	/// # Errors
	/// Returns `GenericFailure` on `redb` error.
	#[napi]
	pub fn clear_all_grants(&self) -> Result<()> {
		self
			.inner
			.clear_all_grants()
			.map_err(|err| Error::new(Status::GenericFailure, err.to_string()))
	}

	/// Async variant of `clearAllGrants` running `redb` writes off the JS
	/// thread.
	#[napi(ts_return_type = "Promise<void>")]
	pub fn clear_all_grants_async(&self) -> AsyncTask<Blocking<()>> {
		let inner = Arc::clone(&self.inner);
		task::blocking("permissions.clear_all_grants", (), move |_| {
			inner
				.clear_all_grants()
				.map_err(|err| Error::new(Status::GenericFailure, err.to_string()))
		})
	}

	/// Invalidate the compiled policy engine cache.
	#[napi]
	pub fn invalidate_cache(&self) {
		self.inner.invalidate_cache();
	}
}

fn parse_grant_scope(scope: &str) -> Result<GrantScope> {
	match scope {
		"session" => Ok(GrantScope::Session),
		"persistent" => Ok(GrantScope::Persistent),
		other => Err(Error::new(
			Status::InvalidArg,
			format!("invalid grant scope `{other}` (expected \"session\" or \"persistent\")"),
		)),
	}
}

fn parse_optional_policy_scope(scope: Option<&str>) -> Result<Option<PolicyScope>> {
	match scope {
		None => Ok(None),
		Some("user") => Ok(Some(PolicyScope::User)),
		Some("project") => Ok(Some(PolicyScope::Project)),
		Some(other) => Err(Error::new(
			Status::InvalidArg,
			format!("invalid grant issuer `{other}` (expected \"user\" or \"project\")"),
		)),
	}
}

/// Validate a Rego policy module's syntax and return its package name.
///
/// # Errors
/// Returns `InvalidArg` if the policy fails to parse.
#[napi]
pub fn validate_rego_policy(path: String, source: String) -> Result<String> {
	omp_permissions::validate_rego_policy(&path, &source)
		.map_err(|err| Error::new(Status::InvalidArg, err.to_string()))
}

/// Statically validate a Rego policy's `input.*` and `data.*` references
/// against the bundled JSON Schemas (and optional plugin manifest context).
/// Returns a JSON array of `PolicyDiagnostic` objects.
///
/// # Errors
/// Returns `InvalidArg` if the policy fails to parse or `plugin_context_json`
/// is invalid JSON.
#[napi]
pub fn check_rego_policy_schema(
	path: String,
	source: String,
	plugin_context_json: Option<String>,
) -> Result<String> {
	let ctx: Option<omp_permissions::PluginSchemaContext> = plugin_context_json
		.as_deref()
		.map(|s| parse_json_arg(s, "plugin context"))
		.transpose()?;
	let diags = omp_permissions::check_policy_schema(&path, &source, ctx.as_ref())
		.map_err(|err| Error::new(Status::InvalidArg, err.to_string()))?;
	serde_json::to_string(&diags).map_err(|err| {
		Error::new(Status::GenericFailure, format!("Serialize diagnostics failed: {err}"))
	})
}

/// Whether a readable URL's host is public (non-intranet, non-private IP).
#[napi]
#[must_use]
pub fn is_permission_public_url(url: String) -> bool {
	omp_permissions::is_public_url(&url)
}

/// Normalize a filesystem path into a canonical permission/grant key.
#[napi]
#[must_use]
pub fn normalize_permission_path(path: String, through_missing: Option<bool>) -> String {
	let mode = if through_missing.unwrap_or(true) {
		MissingPathMode::ResolveAncestors
	} else {
		MissingPathMode::LexicalFallback
	};
	omp_permissions::normalize_path(&path, mode)
}
