//! Session-scoped nudge memory with layer provenance isolation, reset on
//! compaction.

use std::collections::{HashMap, HashSet};

use parking_lot::RwLock;
use xxhash_rust::xxh64::Xxh64;

use crate::types::PolicyScope;

/// Tracks nudge keys seen within each active session, isolated by policy layer
/// (`User` vs `Project`) so a project-generated nudge cannot suppress an
/// operator nudge or pollute operator rule inputs.
#[derive(Debug, Default)]
pub struct NudgeStore {
	sessions: RwLock<HashMap<String, HashSet<(PolicyScope, String)>>>,
}

impl NudgeStore {
	#[must_use]
	pub fn new() -> Self {
		Self::default()
	}

	/// List all active nudge keys for `session_id` visible to `layer` in sorted
	/// order. Operator (`User`) sees only operator nudges; project (`Project`)
	/// sees only project nudges.
	#[must_use]
	pub fn list_for_layer(&self, session_id: &str, layer: PolicyScope) -> Vec<String> {
		let guard = self.sessions.read();
		let mut keys: Vec<String> = guard.get(session_id).map_or_default(|set| {
			set.iter()
				.filter(|(scope, _)| *scope == layer)
				.map(|(_, key)| key.clone())
				.collect()
		});
		keys.sort();
		keys
	}

	/// Whether `nudge_key` has already been surfaced for `layer` in
	/// `session_id`.
	#[must_use]
	pub fn has_for_layer(&self, session_id: &str, nudge_key: &str, layer: PolicyScope) -> bool {
		self
			.sessions
			.read()
			.get(session_id)
			.is_some_and(|set| set.contains(&(layer, nudge_key.to_owned())))
	}

	/// Record `nudge_key` as surfaced for `layer` in `session_id`.
	pub fn record_for_layer(
		&self,
		session_id: &str,
		nudge_key: impl Into<String>,
		layer: PolicyScope,
	) {
		let mut guard = self.sessions.write();
		guard
			.entry(session_id.to_owned())
			.or_default()
			.insert((layer, nudge_key.into()));
	}

	/// Record an operator-layer nudge key in `session_id`.
	pub fn record(&self, session_id: &str, nudge_key: impl Into<String>) {
		self.record_for_layer(session_id, nudge_key, PolicyScope::User);
	}

	/// Reset all nudges for `session_id` after context compaction.
	pub fn reset_on_compaction(&self, session_id: &str) {
		self.sessions.write().remove(session_id);
	}

	/// Remove session state on teardown.
	pub fn delete_session(&self, session_id: &str) {
		self.sessions.write().remove(session_id);
	}
}

/// Compute a deterministic default nudge key when a policy omits `nudge_key`.
#[must_use]
pub fn default_nudge_key(rule_id: &str, subject_name: &str, args_json: &str) -> String {
	let mut hasher = Xxh64::new(0);
	hasher.update(rule_id.as_bytes());
	hasher.update(b"\0");
	hasher.update(subject_name.as_bytes());
	hasher.update(b"\0");
	hasher.update(args_json.as_bytes());
	format!("{rule_id}:{:016x}", hasher.digest())
}
