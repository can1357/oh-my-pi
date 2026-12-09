//! Regorus-powered permissions engine for `omp`.
//!
//! Consolidates bundled Rego policies, `omp.*` custom builtins, in-process
//! `omp-shell` bash AST/pattern analysis, operator-wins `tighten_only` layered
//! evaluation, pure-Rust `redb` persistent grant storage, and session-scoped
//! nudge memory behind [`PermissionRuntime`].
//!
//! # Quick Start
//!
//! ```
//! use omp_permissions::{
//! 	PermissionAction, PermissionRequest, PermissionRuntime, PermissionSubjectRequest,
//! 	PermissionTier, PolicyConfigSnapshot, validate_rego_policy,
//! };
//!
//! # fn main() -> Result<(), Box<dyn std::error::Error>> {
//! let pkg = validate_rego_policy("example.rego", "package omp.permissions\nimport rego.v1\n")?;
//! assert_eq!(pkg, "data.omp.permissions");
//!
//! let dir = std::env::temp_dir().join("omp-permissions-doctest");
//! let runtime = PermissionRuntime::new(&dir);
//! let snapshot = PolicyConfigSnapshot {
//! 	agent_dir: dir.display().to_string(),
//! 	cwd: dir.display().to_string(),
//! 	..PolicyConfigSnapshot::default()
//! };
//! let request = PermissionRequest {
//! 	session_id: "s1".to_owned(),
//! 	subject: PermissionSubjectRequest {
//! 		name: "read".to_owned(),
//! 		tier: PermissionTier::Read,
//! 		..PermissionSubjectRequest::default()
//! 	},
//! 	has_ui: true,
//! 	..PermissionRequest::default()
//! };
//! let decision = runtime.evaluate(&request, &snapshot);
//! assert_eq!(decision.action, PermissionAction::Approve);
//! # Ok(())
//! # }
//! ```

#![forbid(unsafe_code)]

mod argv;
mod bash_patterns;
mod builtins;
mod combiner;
mod discovery;
mod engine;
mod grants;
mod nudges;
mod paths;
mod runtime;
mod schema_check;
mod shell;
mod types;

pub use engine::validate_rego_policy;
pub use grants::GrantStoreError;
pub use paths::{MissingPathMode, is_public_url, normalize_path, path_within};
pub use runtime::{JudgeContext, PermissionRuntime};
pub use schema_check::check_policy_schema;
pub use types::*;

#[cfg(test)]
mod api_contract_tests {
	use std::{error::Error, fmt::Debug};

	use super::*;

	const fn assert_send_sync_debug<T: Send + Sync + Debug>() {}
	const fn assert_error<T: Error + Send + Sync + 'static>() {}

	#[test]
	fn public_types_satisfy_send_sync_debug_and_error_bounds() {
		assert_send_sync_debug::<PermissionRuntime>();
		assert_send_sync_debug::<JudgeContext<'_>>();
		assert_send_sync_debug::<MissingPathMode>();
		assert_send_sync_debug::<PermissionAction>();
		assert_send_sync_debug::<PermissionTier>();
		assert_send_sync_debug::<GrantScope>();
		assert_send_sync_debug::<PolicyScope>();
		assert_send_sync_debug::<PermissionGrantSpec>();
		assert_send_sync_debug::<PermissionPromptOption>();
		assert_send_sync_debug::<PermissionPromptSpec>();
		assert_send_sync_debug::<PermissionJudgeOutcome>();
		assert_send_sync_debug::<PermissionJudgeCheck>();
		assert_send_sync_debug::<PermissionJudgeVerdict>();
		assert_send_sync_debug::<PermissionDecision>();
		assert_send_sync_debug::<PolicyConfigSnapshot>();
		assert_send_sync_debug::<PermissionRequest>();
		assert_send_sync_debug::<PermissionExplainResult>();
		assert_send_sync_debug::<BashSegmentStatus>();
		assert_send_sync_debug::<DiagnosticSeverity>();
		assert_send_sync_debug::<PolicyDiagnostic>();
		assert_send_sync_debug::<PluginSchemaContext>();
		assert_error::<GrantStoreError>();
		assert_error::<PolicyError>();
	}
}
