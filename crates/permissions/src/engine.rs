//! Embedded bundled Rego policies, policy discovery, `xxh64`-keyed engine
//! cache, and configured `regorus::Engine` evaluation.
//!
//! **Critical `regorus 0.15.0` invariant**: `CompiledPolicy::eval_with_input`
//! drops `ExecutionTimerConfig` and resets `gather_prints = false`. Therefore
//! we keep pre-parsed, configured `regorus::Engine` instances (whose internal
//! AST and data structures are `Arc`-backed) and clone them per evaluation to
//! call `set_input` + `eval_rule` while preserving execution timeouts and
//! TUI-safe print capture.

use std::{
	collections::{BTreeMap, BTreeSet},
	fmt,
	num::{NonZeroU32, NonZeroUsize},
	sync::Arc,
	time::Duration,
};

use lru::LruCache;
use parking_lot::Mutex;
use regorus::{Engine, PolicyLengthConfig, Value, utils::limits::ExecutionTimerConfig};
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};
use xxhash_rust::xxh64::Xxh64;

use crate::{
	builtins::register_omp_extensions,
	discovery::{
		DEFAULT_MAX_POLICY_BYTES, PolicyFile, discover_operator_files, discover_project_files,
		load_policy_sources,
	},
	types::{
		InlinePolicyModule, LayerConfigData, PermissionDecision, PermissionTier,
		PolicyConfigSnapshot, PolicyError, PolicyScope,
	},
};

const DEFAULT_MAX_POLICY_LINES: NonZeroUsize = NonZeroUsize::new(50_000).unwrap();
const DEFAULT_MAX_POLICY_COLUMNS: NonZeroU32 = NonZeroU32::new(8_192).unwrap();
const DEFAULT_TIMER_CHECK_INTERVAL: NonZeroU32 = NonZeroU32::new(100).unwrap();

pub(crate) const fn default_policy_length_config() -> PolicyLengthConfig {
	PolicyLengthConfig {
		max_col:        DEFAULT_MAX_POLICY_COLUMNS,
		max_file_bytes: DEFAULT_MAX_POLICY_BYTES,
		max_lines:      DEFAULT_MAX_POLICY_LINES,
	}
}
const DECISION_RULE: &str = "data.omp.permissions.internal.decision";
const EVAL_RESULT_RULE: &str = "data.omp.permissions.internal.eval_result";
const MAX_CACHED_BUNDLES: NonZeroUsize = NonZeroUsize::new(16).unwrap();
const MAX_COMPILE_ATTEMPTS: usize = 3;
const CAPABILITY_GROUPS_RULE: &str = "data.omp.permissions.capability_groups";

/// Pre-expanded effective policy for one atomic capability ID, passed to Rego
/// in `input.capability_policies[cap]`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EffectiveCapabilityPolicy {
	pub source_cap: String,
	pub policy:     JsonValue,
}

/// Precomputed transitive closure of `data.omp.permissions.capability_groups`
/// (`group -> {members}`), built once per compiled bundle (arbitrary depth,
/// cycle-safe).
#[derive(Debug, Clone, Default)]
pub struct CapabilityGroupGraph {
	pub descendants: BTreeMap<String, BTreeSet<String>>,
}

impl CapabilityGroupGraph {
	#[must_use]
	pub fn from_edges(edges: BTreeMap<String, BTreeSet<String>>) -> Self {
		let mut descendants: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
		for group in edges.keys() {
			let mut visited: BTreeSet<String> = BTreeSet::new();
			let mut stack: Vec<&str> = edges
				.get(group)
				.into_iter()
				.flat_map(|members| members.iter().map(String::as_str))
				.collect();
			while let Some(node) = stack.pop() {
				if !visited.insert(node.to_owned()) {
					continue;
				}
				if let Some(children) = edges.get(node) {
					for child in children {
						if !visited.contains(child.as_str()) {
							stack.push(child.as_str());
						}
					}
				}
			}
			descendants.insert(group.clone(), visited);
		}
		Self { descendants }
	}

	/// Expand static `configured` capability policies plus any per-call dynamic
	/// `extra_permitted` capability/group IDs into a flat atomic map and sorted
	/// list of approved capability IDs.
	#[must_use]
	pub fn expand_capability_policies(
		&self,
		configured: &BTreeMap<String, JsonValue>,
		extra_permitted: &[String],
	) -> (BTreeMap<String, EffectiveCapabilityPolicy>, Vec<String>) {
		let mut effective: BTreeMap<String, EffectiveCapabilityPolicy> = BTreeMap::new();
		for (cap, raw) in configured {
			self.apply_with_descendants(&mut effective, cap, raw);
		}
		let approve_val = JsonValue::String("approve".to_owned());
		for cap in extra_permitted {
			self.apply_with_descendants(&mut effective, cap, &approve_val);
		}
		let permitted: Vec<String> = effective
			.iter()
			.filter(|(_, entry)| capability_action_str(&entry.policy) == "approve")
			.map(|(cap, _)| cap.clone())
			.collect();
		(effective, permitted)
	}

	fn apply_with_descendants(
		&self,
		effective: &mut BTreeMap<String, EffectiveCapabilityPolicy>,
		cap: &str,
		raw: &JsonValue,
	) {
		let score = capability_policy_score(raw);
		apply_effective_capability(effective, cap, cap, raw, score);
		if let Some(members) = self.descendants.get(cap) {
			for member in members {
				apply_effective_capability(effective, member, cap, raw, score);
			}
		}
	}
}

fn capability_action_str(raw: &JsonValue) -> &str {
	if let Some(s) = raw.as_str() {
		return s;
	}
	raw.as_object()
		.and_then(|o| o.get("action"))
		.and_then(JsonValue::as_str)
		.unwrap_or("")
}

fn capability_policy_score(raw: &JsonValue) -> u32 {
	match capability_action_str(raw) {
		"deny" => 851 * 100 + 40,
		"prompt" => 650 * 100 + 30,
		"nudge" => 650 * 100 + 20,
		"approve" => 650 * 100 + 10,
		// Invalid or missing action fails closed at Band 850 prompt.
		_ => 850 * 100 + 30,
	}
}

fn apply_effective_capability(
	effective: &mut BTreeMap<String, EffectiveCapabilityPolicy>,
	target: &str,
	source_cap: &str,
	raw: &JsonValue,
	score: u32,
) {
	let replace = match effective.get(target) {
		None => true,
		Some(existing) => score > capability_policy_score(&existing.policy),
	};
	if replace {
		effective.insert(target.to_owned(), EffectiveCapabilityPolicy {
			source_cap: source_cap.to_owned(),
			policy:     raw.clone(),
		});
	}
}

fn extract_capability_group_edges(
	engine: &Engine,
	layer_label: &str,
) -> Result<BTreeMap<String, BTreeSet<String>>, String> {
	let mut cloned = engine.clone();
	let val = cloned
		.eval_rule(CAPABILITY_GROUPS_RULE.to_owned())
		.map_err(|err| format!("{layer_label} capability_groups evaluation error: {err}"))?;
	let _ = cloned.take_prints();
	let mut edges: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
	if let Value::Object(map) = val {
		for (k, v) in map.iter() {
			let Ok(group) = k.as_string() else {
				continue;
			};
			let entry = edges.entry(group.as_ref().to_owned()).or_default();
			if let Ok(members) = crate::argv::parse_str_vec(v, "capability_groups") {
				entry.extend(members.into_iter().map(str::to_owned));
			}
		}
	}
	Ok(edges)
}
#[derive(Deserialize)]
struct EvalBundle {
	decision:     PermissionDecision,
	#[serde(default)]
	capabilities: Vec<String>,
}
/// Bundled `.rego` policies embedded directly into the Rust binary via
/// `include_str!`.
pub const BUNDLED_POLICIES: &[(&str, &str)] = &[
	("builtin/permissions.rego", include_str!("../policies/permissions.rego")),
	("builtin/internal.rego", include_str!("../policies/internal.rego")),
	("builtin/lib_cli.rego", include_str!("../policies/lib_cli.rego")),
	("builtin/restricted_folders.rego", include_str!("../policies/restricted_folders.rego")),
	("builtin/grants.rego", include_str!("../policies/grants.rego")),
	("builtin/modes.rego", include_str!("../policies/modes.rego")),
	("builtin/bash_patterns.rego", include_str!("../policies/bash_patterns.rego")),
	("builtin/bash_critical.rego", include_str!("../policies/bash_critical.rego")),
	("builtin/bash_segments.rego", include_str!("../policies/bash_segments.rego")),
	("builtin/bash_reinterpretable.rego", include_str!("../policies/bash_reinterpretable.rego")),
	("builtin/bash_interceptor.rego", include_str!("../policies/bash_interceptor.rego")),
	("builtin/tool_interceptor.rego", include_str!("../policies/tool_interceptor.rego")),
	("builtin/cfg.rego", include_str!("../policies/cfg.rego")),
	("builtin/computer.rego", include_str!("../policies/computer.rego")),
	("builtin/bash_capabilities.rego", include_str!("../policies/bash_capabilities.rego")),
	(
		"builtin/bash_capabilities_internal.rego",
		include_str!("../policies/bash_capabilities_internal.rego"),
	),
];

/// Validate a Rego policy module's syntax and return its package name.
///
/// # Errors
/// Returns [`PolicyError`] if `source` fails to parse as Rego v1.
pub fn validate_rego_policy(path: &str, source: &str) -> Result<String, PolicyError> {
	let mut engine = build_configured_engine(50);
	engine
		.add_policy(path.to_owned(), source.to_owned())
		.map_err(|err| PolicyError::new(err.to_string()))
}

/// Compiled operator + optional project `regorus::Engine` pair for one cache
/// key.
pub struct CompiledBundle {
	pub operator_engine:              Engine,
	pub project_engine:               Option<Engine>,
	pub project_compile_error:        Option<String>,
	pub operator_modules:             Vec<String>,
	pub project_modules:              Vec<String>,
	pub operator_capability_groups:   CapabilityGroupGraph,
	pub project_capability_groups:    CapabilityGroupGraph,
	pub operator_static_capabilities: BTreeMap<String, EffectiveCapabilityPolicy>,
	pub operator_static_permitted:    Vec<String>,
	pub project_static_capabilities:  BTreeMap<String, EffectiveCapabilityPolicy>,
	pub project_static_permitted:     Vec<String>,
}
impl CompiledBundle {
	fn operator_only(
		operator_engine: Engine,
		operator_modules: Vec<String>,
		operator_capability_groups: CapabilityGroupGraph,
		operator_static_capabilities: BTreeMap<String, EffectiveCapabilityPolicy>,
		operator_static_permitted: Vec<String>,
		project_compile_error: Option<String>,
	) -> Self {
		Self {
			operator_engine,
			project_engine: None,
			project_compile_error,
			operator_modules,
			project_modules: Vec::new(),
			operator_capability_groups,
			project_capability_groups: CapabilityGroupGraph::default(),
			operator_static_capabilities,
			operator_static_permitted,
			project_static_capabilities: BTreeMap::new(),
			project_static_permitted: Vec::new(),
		}
	}
}

/// Result of evaluating one layer's engine.
pub struct LayerEvalResult {
	pub decision:     PermissionDecision,
	pub capabilities: Vec<String>,
	pub prints:       Vec<String>,
}

/// Content-addressed LRU cache of compiled `CompiledBundle` instances.
pub struct PolicyEngineCache {
	entries: Mutex<LruCache<u64, Arc<CompiledBundle>>>,
}

impl fmt::Debug for PolicyEngineCache {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.debug_struct("PolicyEngineCache")
			.field("cached_bundles", &self.entries.lock().len())
			.finish()
	}
}

impl Default for PolicyEngineCache {
	fn default() -> Self {
		Self::new()
	}
}

impl PolicyEngineCache {
	#[must_use]
	pub fn new() -> Self {
		Self { entries: Mutex::new(LruCache::new(MAX_CACHED_BUNDLES)) }
	}

	/// Resolve (or compile and cache) the operator + project `CompiledBundle`
	/// for `snapshot`.
	pub fn get_or_compile(
		&self,
		snapshot: &PolicyConfigSnapshot,
	) -> Result<Arc<CompiledBundle>, String> {
		self.get_or_compile_with(snapshot, || {})
	}

	/// `before_load` runs between discovery and reading the discovered files
	/// (test seam for replacing a policy inside that window).
	fn get_or_compile_with(
		&self,
		snapshot: &PolicyConfigSnapshot,
		mut before_load: impl FnMut(),
	) -> Result<Arc<CompiledBundle>, String> {
		for attempt in 0..MAX_COMPILE_ATTEMPTS {
			let op_files = discover_operator_files(snapshot)?;
			let proj_files_res = discover_project_files(snapshot);
			let cache_key = compute_cache_key(
				snapshot,
				&op_files,
				proj_files_res.as_deref().unwrap_or(&[]),
				proj_files_res.as_ref().err(),
			);

			if let Some(hit) = self.entries.lock().get(&cache_key) {
				return Ok(Arc::clone(hit));
			}

			before_load();
			// Compile only bytes whose descriptor stamp equals the one keyed
			// above; a file replaced since discovery restarts discovery instead.
			let Some(op_sources) = load_policy_sources(&op_files, "operator")? else {
				continue;
			};
			let proj_sources_res = match proj_files_res {
				Ok(files) => match load_policy_sources(&files, "project") {
					Ok(Some(sources)) => Ok(sources),
					Ok(None) if attempt + 1 == MAX_COMPILE_ATTEMPTS => {
						Err("project policy files changed during compilation".to_string())
					},
					Ok(None) => continue,
					Err(err) => Err(err),
				},
				Err(err) => Err(err),
			};

			let bundle = Arc::new(compile_bundle(snapshot, op_sources, proj_sources_res)?);
			self.entries.lock().put(cache_key, Arc::clone(&bundle));
			return Ok(bundle);
		}
		Err(format!(
			"policy files changed during compilation on {MAX_COMPILE_ATTEMPTS} consecutive attempts"
		))
	}

	/// Clear all cached compiled engines.
	pub fn clear(&self) {
		self.entries.lock().clear();
	}
}

/// Evaluate `data.omp.permissions.decision` (or `eval_result` when capabilities
/// are needed) in a single Regorus VM invocation.
pub fn evaluate_engine(
	engine: &Engine,
	input: Value,
	tier: PermissionTier,
	layer_name: &str,
	collect_capabilities: bool,
) -> LayerEvalResult {
	let mut eval_engine = engine.clone();
	eval_engine.set_input(input);
	let rule = if collect_capabilities {
		EVAL_RESULT_RULE
	} else {
		DECISION_RULE
	};
	let result = eval_engine.eval_rule(rule.to_owned());
	let prints = eval_engine.take_prints().unwrap_or_default();

	match parse_eval_result(result, collect_capabilities, layer_name) {
		Ok(mut bundle) => {
			if !prints.is_empty() {
				bundle.decision.prints = Some(prints.clone());
			}
			LayerEvalResult { decision: bundle.decision, capabilities: bundle.capabilities, prints }
		},
		Err((rule_id, message)) => LayerEvalResult {
			decision: PermissionDecision::fail_closed(message, rule_id, tier),
			capabilities: Vec::new(),
			prints,
		},
	}
}

fn parse_eval_result(
	result: Result<Value, impl std::fmt::Display>,
	collect_capabilities: bool,
	layer_name: &str,
) -> Result<EvalBundle, (&'static str, String)> {
	let val = result.map_err(|err| {
		let msg = err.to_string();
		let lower = msg.to_ascii_lowercase();
		let rule_id = if lower.contains("time") || lower.contains("limit") {
			"builtin.policy_timeout"
		} else {
			"builtin.policy_error"
		};
		(rule_id, format!("{layer_name} policy evaluation error: {msg}"))
	})?;
	let json_str = val.to_json_str().map_err(|err| {
		("builtin.policy_error", format!("{layer_name} policy serialization error: {err}"))
	})?;
	if collect_capabilities {
		serde_json::from_str::<EvalBundle>(&json_str).map(|mut b| {
			b.capabilities.sort();
			b.capabilities.dedup();
			b
		})
	} else {
		serde_json::from_str::<PermissionDecision>(&json_str)
			.map(|decision| EvalBundle { decision, capabilities: Vec::new() })
	}
	.map_err(|err| {
		(
			"builtin.policy_error",
			format!("{layer_name} policy returned invalid decision/capabilities: {err}"),
		)
	})
}

/// Pre-prepare a cached `regorus::Engine` once so `Analyzer`, rule gathering,
/// import processing, and loop hoisting do not repeat on every cloned
/// evaluation.
fn prepare_engine(engine: &mut Engine, layer_label: &str) -> Result<(), String> {
	engine
		.eval_query("true".to_owned(), false)
		.map_err(|err| format!("{layer_label} policy prepare error: {err}"))?;
	let _ = engine.take_prints();
	Ok(())
}

fn build_configured_engine(timeout_ms: u32) -> Engine {
	let mut engine = Engine::new();
	engine.set_rego_v0(false);
	engine.set_strict_builtin_errors(false);
	engine.set_gather_prints(true);
	engine.set_policy_length_config(default_policy_length_config());
	engine.set_execution_timer_config(ExecutionTimerConfig {
		limit:          Duration::from_millis(u64::from(timeout_ms.clamp(5, 5_000))),
		check_interval: DEFAULT_TIMER_CHECK_INTERVAL,
	});
	register_omp_extensions(&mut engine);
	engine
}

fn load_bundled_policies(engine: &mut Engine) -> Result<(), String> {
	for &(name, src) in BUNDLED_POLICIES {
		engine
			.add_policy(name.to_owned(), src.to_owned())
			.map_err(|err| format!("bundled policy {name}: {err}"))?;
	}
	Ok(())
}

fn layer_data_value(
	layer: &str,
	authority: &LayerConfigData,
	config: &LayerConfigData,
) -> Result<Value, String> {
	let data_json = json!({
		"layer": layer,
		"authority": authority,
		"config": config,
		"plugins": config.plugins,
	});
	Value::from_json_str(&data_json.to_string()).map_err(|err| err.to_string())
}

fn compile_bundle(
	snapshot: &PolicyConfigSnapshot,
	op_sources: Vec<(String, String)>,
	proj_sources_res: Result<Vec<(String, String)>, String>,
) -> Result<CompiledBundle, String> {
	let mut operator_engine = build_configured_engine(snapshot.execution_timeout_ms);
	load_bundled_policies(&mut operator_engine)?;

	let mut operator_modules = Vec::new();
	// Non-`data.omp.permissions` operator modules (e.g. `package omp.lib.*`) are
	// shared with the project engine without re-reading from disk.
	let mut shared_op_libs: Vec<(String, String)> = Vec::new();
	let mut add_op = |name: String, src: String, label: &str| -> Result<(), String> {
		let pkg = operator_engine
			.add_policy(name.clone(), src.clone())
			.map_err(|err| format!("{label} {name}: {err}"))?;
		if is_reserved_internal_package(&pkg) {
			return Err(format!("{label} {name}: package {pkg} is reserved"));
		}
		if pkg != "data.omp.permissions" {
			shared_op_libs.push((name.clone(), src));
		}
		operator_modules.push(name);
		Ok(())
	};
	for (name, src) in op_sources {
		add_op(name, src, "operator policy")?;
	}
	for inline in snapshot
		.inline_modules
		.iter()
		.filter(|m| m.scope == PolicyScope::User)
	{
		add_op(inline.id.clone(), inline.source.clone(), "operator inline policy")?;
	}

	// Operator layer evaluates with `data.config == data.authority` so project
	// config cannot weaken operator decisions.
	let op_data = layer_data_value("operator", &snapshot.authority, &snapshot.authority)?;
	operator_engine
		.add_data(op_data)
		.map_err(|err| format!("operator data error: {err}"))?;
	prepare_engine(&mut operator_engine, "operator")?;
	let op_group_edges = extract_capability_group_edges(&operator_engine, "operator")?;
	let operator_capability_groups = CapabilityGroupGraph::from_edges(op_group_edges.clone());
	let (operator_static_capabilities, operator_static_permitted) =
		operator_capability_groups.expand_capability_policies(&snapshot.authority.capabilities, &[]);
	let proj_inline: Vec<&InlinePolicyModule> = snapshot
		.inline_modules
		.iter()
		.filter(|m| m.scope == PolicyScope::Project)
		.collect();

	let proj_sources = match proj_sources_res {
		Ok(sources) => sources,
		Err(err) => {
			return Ok(CompiledBundle::operator_only(
				operator_engine,
				operator_modules,
				operator_capability_groups,
				operator_static_capabilities,
				operator_static_permitted,
				Some(err),
			));
		},
	};

	let needs_project_engine =
		!proj_sources.is_empty() || !proj_inline.is_empty() || snapshot.config != snapshot.authority;

	if !needs_project_engine {
		return Ok(CompiledBundle::operator_only(
			operator_engine,
			operator_modules,
			operator_capability_groups,
			operator_static_capabilities,
			operator_static_permitted,
			None,
		));
	}

	let mut project_modules = Vec::new();
	match compile_project_engine(
		snapshot,
		&shared_op_libs,
		proj_sources,
		&proj_inline,
		&mut project_modules,
	) {
		Ok((engine, proj_only_edges)) => {
			let mut merged_proj_edges = op_group_edges;
			for (group, members) in proj_only_edges {
				merged_proj_edges.entry(group).or_default().extend(members);
			}
			let project_capability_groups = CapabilityGroupGraph::from_edges(merged_proj_edges);
			let (project_static_capabilities, project_static_permitted) = project_capability_groups
				.expand_capability_policies(&snapshot.config.capabilities, &[]);
			Ok(CompiledBundle {
				operator_engine,
				project_engine: Some(engine),
				project_compile_error: None,
				operator_modules,
				project_modules,
				operator_capability_groups,
				project_capability_groups,
				operator_static_capabilities,
				operator_static_permitted,
				project_static_capabilities,
				project_static_permitted,
			})
		},
		Err(err) => Ok(CompiledBundle::operator_only(
			operator_engine,
			operator_modules,
			operator_capability_groups,
			operator_static_capabilities,
			operator_static_permitted,
			Some(err),
		)),
	}
}

fn compile_project_engine(
	snapshot: &PolicyConfigSnapshot,
	shared_op_libs: &[(String, String)],
	proj_sources: Vec<(String, String)>,
	proj_inline: &[&InlinePolicyModule],
	project_modules: &mut Vec<String>,
) -> Result<(Engine, BTreeMap<String, BTreeSet<String>>), String> {
	let mut engine = build_configured_engine(snapshot.execution_timeout_ms);
	load_bundled_policies(&mut engine)?;

	for (name, src) in shared_op_libs {
		engine
			.add_policy(name.clone(), src.clone())
			.map_err(|err| format!("operator policy library {name}: {err}"))?;
	}

	for (name, src) in proj_sources {
		let pkg = engine
			.add_policy(name.clone(), src)
			.map_err(|err| format!("project policy {name}: {err}"))?;
		if is_reserved_internal_package(&pkg) {
			return Err(format!("project policy {name}: package {pkg} is reserved"));
		}
		project_modules.push(name);
	}
	for inline in proj_inline {
		let pkg = engine
			.add_policy(inline.id.clone(), inline.source.clone())
			.map_err(|err| format!("project inline policy {}: {err}", inline.id))?;
		if is_reserved_internal_package(&pkg) {
			return Err(format!("project inline policy {}: package {pkg} is reserved", inline.id));
		}
		project_modules.push(inline.id.clone());
	}

	let proj_data = layer_data_value("project", &snapshot.authority, &snapshot.config)?;
	engine
		.add_data(proj_data)
		.map_err(|err| format!("project data error: {err}"))?;
	prepare_engine(&mut engine, "project")?;
	let proj_only_edges = extract_capability_group_edges(&engine, "project")?;
	Ok((engine, proj_only_edges))
}

fn is_reserved_internal_package(pkg: &str) -> bool {
	pkg == "data.omp.permissions.internal"
		|| pkg.starts_with("data.omp.permissions.internal.")
		|| pkg == "data.omp.lib.cli"
		|| pkg.starts_with("data.omp.lib.cli.")
}

fn compute_cache_key(
	snapshot: &PolicyConfigSnapshot,
	op_files: &[PolicyFile],
	proj_files: &[PolicyFile],
	proj_err: Option<&String>,
) -> u64 {
	let mut hasher = Xxh64::new(0);
	hasher.update(snapshot.agent_dir.as_bytes());
	hasher.update(b"\0");
	hasher.update(snapshot.cwd.as_bytes());
	hasher.update(b"\0");
	hasher.update(&snapshot.execution_timeout_ms.to_le_bytes());

	if let Ok(auth_json) = serde_json::to_vec(&snapshot.authority) {
		hasher.update(b"\0A");
		hasher.update(&auth_json);
	}
	if let Ok(cfg_json) = serde_json::to_vec(&snapshot.config) {
		hasher.update(b"\0C");
		hasher.update(&cfg_json);
	}
	hasher.update(b"\0OF");
	for f in op_files {
		hash_policy_file(&mut hasher, f);
	}
	hasher.update(b"\0PF");
	for f in proj_files {
		hash_policy_file(&mut hasher, f);
	}
	hasher.update(b"\0IN");
	for m in &snapshot.inline_modules {
		hasher.update(b"\0");
		hasher.update(m.id.as_bytes());
		hasher.update(b"\0");
		hasher.update(m.source.as_bytes());
		hasher.update(b"\0");
		hasher.update(&[match m.scope {
			PolicyScope::User => 0,
			PolicyScope::Project => 1,
		}]);
	}
	if let Some(err) = proj_err {
		hasher.update(b"\0PE");
		hasher.update(err.as_bytes());
	}
	hasher.digest()
}

fn hash_policy_file(hasher: &mut Xxh64, f: &PolicyFile) {
	hasher.update(b"\0");
	hasher.update(f.path.to_string_lossy().as_bytes());
	hasher.update(b"\0");
	hasher.update(&f.stamp.len.to_le_bytes());
	hasher.update(&f.stamp.mtime_nanos.to_le_bytes());
	hasher.update(&f.stamp.identity.to_le_bytes());
}

#[cfg(all(test, unix))]
mod tests {
	use std::{fs, path::Path};

	use super::*;
	#[test]
	fn round9_policy_swapped_after_discovery_never_caches_under_old_stamp() {
		let dir = tempfile::tempdir().unwrap();
		let agent = dir.path().join("agent");
		let policies = agent.join("policies");
		fs::create_dir_all(&policies).unwrap();
		let restrictive = dir.path().join("restrictive.rego");
		let permissive = dir.path().join("permissive.rego");
		fs::write(&restrictive, "package omp.lib.swap\n\nmarker := \"deny\"\n").unwrap();
		fs::write(&permissive, "package omp.lib.swap\n\nmarker := \"okay\"\n").unwrap();
		let link = policies.join("swap.rego");
		let point_at = |target: &Path| {
			let tmp = policies.join("swap.tmp");
			std::os::unix::fs::symlink(target, &tmp).unwrap();
			fs::rename(&tmp, &link).unwrap();
		};
		point_at(&restrictive);
		let snapshot: PolicyConfigSnapshot =
			serde_json::from_value(json!({ "agent_dir": agent.to_str().unwrap(), "cwd": "" }))
				.unwrap();
		let marker = |bundle: &CompiledBundle| {
			bundle
				.operator_engine
				.clone()
				.eval_rule("data.omp.lib.swap.marker".to_owned())
				.unwrap()
		};

		let cache = PolicyEngineCache::new();
		// Discovery stamps the restrictive target; the link flips before the
		// read.
		let mut swapped = false;
		let first = cache
			.get_or_compile_with(&snapshot, || {
				if !swapped {
					swapped = true;
					point_at(&permissive);
				}
			})
			.unwrap();
		assert_eq!(marker(&first), Value::from("okay"));

		point_at(&restrictive);
		let second = cache.get_or_compile(&snapshot).unwrap();
		assert_eq!(marker(&second), Value::from("deny"));
	}
}
