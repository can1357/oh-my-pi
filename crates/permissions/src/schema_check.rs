//! Static AST-based validation of Rego `input.*` and `data.*` references
//! against the bundled JSON Schemas (`schemas/input.schema.json` and
//! `schemas/data.schema.json`) and optional plugin manifest settings.

use std::{collections::HashMap, sync::LazyLock};

use regorus::Engine;
use serde_json::Value;

use crate::{
	builtins::register_omp_extensions,
	types::{DiagnosticSeverity, PluginSchemaContext, PolicyDiagnostic, PolicyError},
};

static INPUT_SCHEMA: LazyLock<Value> = LazyLock::new(|| {
	serde_json::from_str(include_str!("../schemas/input.schema.json"))
		.expect("bundled input.schema.json must be valid JSON")
});

static DATA_SCHEMA: LazyLock<Value> = LazyLock::new(|| {
	serde_json::from_str(include_str!("../schemas/data.schema.json"))
		.expect("bundled data.schema.json must be valid JSON")
});
static OUTPUT_SCHEMA: LazyLock<Value> = LazyLock::new(|| {
	serde_json::from_str(include_str!("../schemas/output.schema.json"))
		.expect("bundled output.schema.json must be valid JSON")
});

#[derive(Debug, Clone, PartialEq, Eq)]
enum PathSeg {
	Field(String),
	Index,
}

#[derive(Debug, Clone)]
struct RootedPath {
	root:     RootKind,
	segments: Vec<PathSeg>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RootKind {
	Input,
	Data,
}

/// Validate a Rego policy module's `input.*` and `data.*` references against
/// the bundled JSON Schemas (and optional plugin manifest setting metadata).
///
/// Returns `Err` only if the policy fails to parse in Regorus; schema issues
/// are returned as structured [`PolicyDiagnostic`] entries.
///
/// # Errors
/// Returns [`PolicyError`] if the policy source fails to parse or AST
/// extraction fails.
pub fn check_policy_schema(
	path: &str,
	source: &str,
	plugin_ctx: Option<&PluginSchemaContext>,
) -> Result<Vec<PolicyDiagnostic>, PolicyError> {
	let mut engine = Engine::new();
	engine.set_rego_v0(false);
	engine.set_policy_length_config(crate::engine::default_policy_length_config());
	register_omp_extensions(&mut engine);
	engine
		.add_policy(path.to_owned(), source.to_owned())
		.map_err(|err| PolicyError::new(err.to_string()))?;

	let ast_json = engine
		.get_ast_as_json()
		.map_err(|err| PolicyError::new(err.to_string()))?;
	let modules: Value =
		serde_json::from_str(&ast_json).map_err(|err| PolicyError::new(err.to_string()))?;

	let mut diagnostics = Vec::new();
	if let Some(arr) = modules.as_array() {
		for entry in arr {
			if let Some(module) = entry.get("ast") {
				check_module(module, plugin_ctx, &mut diagnostics);
			}
		}
	}
	Ok(diagnostics)
}

fn check_module(
	module: &Value,
	plugin_ctx: Option<&PluginSchemaContext>,
	diagnostics: &mut Vec<PolicyDiagnostic>,
) {
	if let Some(rules) = module.get("rules").and_then(Value::as_array) {
		for rule in rules {
			let mut aliases: HashMap<String, RootedPath> = HashMap::new();
			collect_rule_aliases(rule, &mut aliases);
			walk_node(rule, &aliases, plugin_ctx, diagnostics);
			check_rule_output(rule, diagnostics);
		}
	}
}

/// Single-pass collection of simple local aliases (`x := input.subject`,
/// `some t in input.targets`) within one rule so `x.typo` and `t.typo` are
/// checked against the resolved schema node.
fn collect_rule_aliases(node: &Value, aliases: &mut HashMap<String, RootedPath>) {
	match node {
		Value::Object(map) => {
			if let Some(assign) = map.get("AssignExpr")
				&& let Some(lhs_var) = assign.get("lhs").and_then(extract_var_name)
				&& let Some(rhs_path) = assign
					.get("rhs")
					.and_then(|r| extract_rooted_path(r, aliases))
			{
				aliases.insert(lhs_var, rhs_path);
			}
			if let Some(some_in) = map.get("SomeIn")
				&& let Some(val_var) = some_in.get("value").and_then(extract_var_name)
				&& let Some(mut col_path) = some_in
					.get("collection")
					.and_then(|c| extract_rooted_path(c, aliases))
			{
				col_path.segments.push(PathSeg::Index);
				aliases.insert(val_var, col_path);
			}
			for v in map.values() {
				collect_rule_aliases(v, aliases);
			}
		},
		Value::Array(arr) => {
			for item in arr {
				collect_rule_aliases(item, aliases);
			}
		},
		_ => {},
	}
}

fn walk_node(
	node: &Value,
	aliases: &HashMap<String, RootedPath>,
	plugin_ctx: Option<&PluginSchemaContext>,
	diagnostics: &mut Vec<PolicyDiagnostic>,
) {
	match node {
		Value::Object(map) => {
			// Check top-level ref chains (RefDot / RefBrack) without re-reporting
			// every inner prefix; still walk dynamic index expressions.
			if map.contains_key("RefDot") || map.contains_key("RefBrack") {
				if let Some(path) = extract_rooted_path(node, aliases) {
					let (line, col) = extract_span(node);
					validate_path(&path, line, col, false, plugin_ctx, diagnostics);
				}
				// Walk any non-literal bracket indices inside the chain.
				walk_ref_dynamic_indices(node, aliases, plugin_ctx, diagnostics);
				return;
			}

			// Check `object.get(base, "field", default)` as an optional probe
			// (emits warning rather than error for forward-compatibility).
			if let Some(call) = map.get("Call")
				&& is_object_get_call(call)
				&& let Some(params) = call.get("params").and_then(Value::as_array)
				&& params.len() >= 2
				&& let Some(mut base_path) = extract_rooted_path(&params[0], aliases)
				&& let Some(field) = extract_string_literal(&params[1])
			{
				base_path.segments.push(PathSeg::Field(field));
				let (line, col) = extract_span(node);
				validate_path(&base_path, line, col, true, plugin_ctx, diagnostics);
				for p in params.iter().skip(2) {
					walk_node(p, aliases, plugin_ctx, diagnostics);
				}
				return;
			}

			// Check enum equality comparisons (`input.subject.kind == "shell"`).
			if let Some(bool_expr) = map.get("BoolExpr")
				&& matches!(bool_expr.get("op").and_then(Value::as_str), Some("Eq" | "Ne"))
				&& let (Some(lhs), Some(rhs)) = (bool_expr.get("lhs"), bool_expr.get("rhs"))
			{
				check_enum_comparison(lhs, rhs, aliases, diagnostics);
				check_enum_comparison(rhs, lhs, aliases, diagnostics);
			}

			for v in map.values() {
				walk_node(v, aliases, plugin_ctx, diagnostics);
			}
		},
		Value::Array(arr) => {
			for item in arr {
				walk_node(item, aliases, plugin_ctx, diagnostics);
			}
		},
		_ => {},
	}
}

fn walk_ref_dynamic_indices(
	node: &Value,
	aliases: &HashMap<String, RootedPath>,
	plugin_ctx: Option<&PluginSchemaContext>,
	diagnostics: &mut Vec<PolicyDiagnostic>,
) {
	if let Some(dot) = node.get("RefDot")
		&& let Some(refr) = dot.get("refr")
	{
		walk_ref_dynamic_indices(refr, aliases, plugin_ctx, diagnostics);
	} else if let Some(brack) = node.get("RefBrack") {
		if let Some(index) = brack.get("index")
			&& extract_string_literal(index).is_none()
		{
			walk_node(index, aliases, plugin_ctx, diagnostics);
		}
		if let Some(refr) = brack.get("refr") {
			walk_ref_dynamic_indices(refr, aliases, plugin_ctx, diagnostics);
		}
	}
}

fn is_object_call(call: &Value, method: &str) -> bool {
	let Some(dot) = call.get("fcn").and_then(|f| f.get("RefDot")) else {
		return false;
	};
	let base = dot.get("refr").and_then(extract_var_name);
	let field = dot
		.get("field")
		.and_then(Value::as_array)
		.and_then(|a| a.get(1))
		.and_then(extract_rego_string);
	base.as_deref() == Some("object") && field.as_deref() == Some(method)
}

fn is_object_get_call(call: &Value) -> bool {
	is_object_call(call, "get")
}

fn is_object_union_call(call: &Value) -> bool {
	is_object_call(call, "union")
}

fn check_rule_output(rule: &Value, diagnostics: &mut Vec<PolicyDiagnostic>) {
	let Some(set_head) = rule
		.get("Spec")
		.and_then(|s| s.get("head"))
		.and_then(|h| h.get("Set"))
	else {
		return;
	};
	let Some(rule_name) = set_head.get("refr").and_then(extract_var_name) else {
		return;
	};
	let Some(key_expr) = set_head.get("key") else {
		return;
	};
	let def_name = match rule_name.as_str() {
		"decisions"
		| "approve"
		| "deny"
		| "prompt"
		| "nudge"
		| "builtin_decisions"
		| "interceptor_decisions" => "decision",
		"judge_checks" => "judgeCheck",
		_ => return,
	};
	let Some(schema_node) = OUTPUT_SCHEMA
		.get("definitions")
		.and_then(|d| d.get(def_name))
	else {
		return;
	};
	validate_output_expr(key_expr, schema_node, &rule_name, diagnostics);
}

fn validate_output_expr(
	expr: &Value,
	schema_node: &Value,
	path_label: &str,
	diagnostics: &mut Vec<PolicyDiagnostic>,
) {
	let resolved = resolve_schema_node(schema_node, &OUTPUT_SCHEMA);

	if let Some(call) = expr.get("Call")
		&& is_object_union_call(call)
		&& let Some(params) = call.get("params").and_then(Value::as_array)
	{
		for param in params {
			validate_output_expr(param, resolved, path_label, diagnostics);
		}
		return;
	}

	if let Some(obj) = expr.get("Object")
		&& let Some(fields) = obj.get("fields").and_then(Value::as_array)
	{
		let closed = resolved
			.get("additionalProperties")
			.and_then(Value::as_bool)
			== Some(false);
		let props = resolved.get("properties").and_then(Value::as_object);
		if closed && let Some(props) = props {
			for entry in fields {
				let Some(arr) = entry.as_array() else {
					continue;
				};
				let (Some(k_expr), Some(v_expr)) = (arr.get(1), arr.get(2)) else {
					continue;
				};
				let Some(key) = extract_string_literal(k_expr) else {
					continue;
				};
				if let Some(prop_schema) = props.get(&key) {
					validate_output_expr(
						v_expr,
						prop_schema,
						&format!("{path_label}.{key}"),
						diagnostics,
					);
				} else {
					let (line, col) = extract_span(k_expr);
					let mut valid: Vec<&str> = props.keys().map(String::as_str).collect();
					valid.sort_unstable();
					diagnostics.push(PolicyDiagnostic {
						severity: DiagnosticSeverity::Error,
						code: "unknown_output_field".to_owned(),
						message: format!(
							"Unknown field `{key}` in `{path_label}` (valid fields: {})",
							valid.join(", ")
						),
						line,
						col,
					});
				}
			}
		}
		return;
	}

	if let Some(arr) = expr.get("Array")
		&& let Some(items) = arr.get("items").and_then(Value::as_array)
		&& let Some(item_schema) = resolved.get("items")
	{
		for item in items {
			validate_output_expr(item, item_schema, &format!("{path_label}[_]"), diagnostics);
		}
	}
}

fn check_enum_comparison(
	ref_expr: &Value,
	lit_expr: &Value,
	aliases: &HashMap<String, RootedPath>,
	diagnostics: &mut Vec<PolicyDiagnostic>,
) {
	let Some(lit) = extract_string_literal(lit_expr) else {
		return;
	};
	let Some(path) = extract_rooted_path(ref_expr, aliases) else {
		return;
	};
	let Some(schema_node) = resolve_path_schema(&path) else {
		return;
	};
	let Some(allowed) = schema_node.get("enum").and_then(Value::as_array) else {
		return;
	};
	let valid = allowed.iter().any(|v| v.as_str() == Some(lit.as_str()));
	if !valid {
		let (line, col) = extract_span(lit_expr);
		let allowed_list: Vec<&str> = allowed.iter().filter_map(Value::as_str).collect();
		diagnostics.push(PolicyDiagnostic {
			severity: DiagnosticSeverity::Error,
			code: "invalid_enum_value".to_owned(),
			message: format!(
				"Value `{lit}` is not valid for `{}`; expected one of: {}",
				format_path(&path),
				allowed_list.join(", ")
			),
			line,
			col,
		});
	}
}

fn validate_path(
	path: &RootedPath,
	line: u32,
	col: u32,
	is_optional_probe: bool,
	plugin_ctx: Option<&PluginSchemaContext>,
	diagnostics: &mut Vec<PolicyDiagnostic>,
) {
	if path.segments.is_empty() {
		return;
	}
	// `data.omp.*` references Rego packages/libraries (e.g.
	// `data.omp.lib.gitlab`), not injected config data.
	if path.root == RootKind::Data
		&& matches!(path.segments.first(), Some(PathSeg::Field(f)) if f == "omp")
	{
		return;
	}

	// Plugin-specific setting checks for `data.plugins.<name>.<key>`,
	// `data.config.plugins.<name>.<key>`, and
	// `data.authority.plugins.<name>.<key>`.
	if path.root == RootKind::Data
		&& let Some(ctx) = plugin_ctx
	{
		check_plugin_setting_path(&path.segments, line, col, ctx, diagnostics);
	}

	let root_schema: &Value = match path.root {
		RootKind::Input => &INPUT_SCHEMA,
		RootKind::Data => &DATA_SCHEMA,
	};
	let mut current = resolve_schema_node(root_schema, root_schema);
	let mut walked = Vec::new();

	for seg in &path.segments {
		current = resolve_schema_node(current, root_schema);
		if let Some(next) = step_schema(current, seg, root_schema) {
			walked.push(seg.clone());
			current = next;
			continue;
		}
		if let PathSeg::Field(field) = seg
			&& current.get("properties").is_some_and(Value::is_object)
			&& current.get("additionalProperties") == Some(&Value::Bool(false))
		{
			let parent = format_path(&RootedPath { root: path.root, segments: walked });
			let (severity, code) = if is_optional_probe {
				(DiagnosticSeverity::Warning, "unknown_optional_field")
			} else if path.root == RootKind::Input {
				(DiagnosticSeverity::Error, "unknown_input_field")
			} else {
				(DiagnosticSeverity::Error, "unknown_data_field")
			};
			diagnostics.push(PolicyDiagnostic {
				severity,
				code: code.to_owned(),
				message: format!("Unknown field `{field}` on `{parent}`"),
				line,
				col,
			});
		}
		return;
	}
}

fn check_plugin_setting_path(
	segments: &[PathSeg],
	line: u32,
	col: u32,
	ctx: &PluginSchemaContext,
	diagnostics: &mut Vec<PolicyDiagnostic>,
) {
	let plugin_slice = match segments {
		[PathSeg::Field(a), PathSeg::Field(p), PathSeg::Field(key), ..] if a == "plugins" => {
			Some((p.as_str(), key.as_str()))
		},
		[PathSeg::Field(a), PathSeg::Field(b), PathSeg::Field(p), PathSeg::Field(key), ..]
			if (a == "config" || a == "authority") && b == "plugins" =>
		{
			Some((p.as_str(), key.as_str()))
		},
		_ => None,
	};
	let Some((plugin_name, key)) = plugin_slice else {
		return;
	};
	if plugin_name != ctx.plugin_name {
		return;
	}
	if ctx.secret_settings.iter().any(|s| s == key) {
		diagnostics.push(PolicyDiagnostic {
			severity: DiagnosticSeverity::Error,
			code: "secret_plugin_setting".to_owned(),
			message: format!(
				"Plugin setting `{plugin_name}.{key}` is marked `secret: true` and is scrubbed from \
				 Rego `data` at runtime"
			),
			line,
			col,
		});
	} else if !ctx.allowed_settings.is_empty() && !ctx.allowed_settings.iter().any(|s| s == key) {
		diagnostics.push(PolicyDiagnostic {
			severity: DiagnosticSeverity::Warning,
			code: "unknown_plugin_setting".to_owned(),
			message: format!(
				"Plugin setting `{plugin_name}.{key}` is not declared in `{plugin_name}` manifest \
				 settings"
			),
			line,
			col,
		});
	}
}

fn step_schema<'a>(current: &'a Value, seg: &PathSeg, root: &'a Value) -> Option<&'a Value> {
	let node = resolve_schema_node(current, root);
	match seg {
		PathSeg::Field(field) => node
			.get("properties")
			.and_then(|p| p.get(field))
			.or_else(|| node.get("additionalProperties").filter(|v| v.is_object())),
		PathSeg::Index => node
			.get("items")
			.or_else(|| node.get("additionalProperties").filter(|v| v.is_object())),
	}
}

fn resolve_path_schema(path: &RootedPath) -> Option<&'static Value> {
	let root_schema: &'static Value = match path.root {
		RootKind::Input => &INPUT_SCHEMA,
		RootKind::Data => &DATA_SCHEMA,
	};
	let mut current = resolve_schema_node(root_schema, root_schema);
	for seg in &path.segments {
		current = step_schema(current, seg, root_schema)?;
	}
	Some(resolve_schema_node(current, root_schema))
}
fn resolve_schema_node<'a>(mut node: &'a Value, root: &'a Value) -> &'a Value {
	for _ in 0..8 {
		if let Some(ref_str) = node.get("$ref").and_then(Value::as_str)
			&& let Some(def_name) = ref_str.strip_prefix("#/definitions/")
			&& let Some(target) = root.get("definitions").and_then(|d| d.get(def_name))
		{
			node = target;
			continue;
		}
		if let Some(any_of) = node.get("anyOf").and_then(Value::as_array)
			&& let Some(non_null) = any_of
				.iter()
				.find(|branch| branch.get("type").and_then(Value::as_str) != Some("null"))
		{
			node = non_null;
			continue;
		}
		break;
	}
	node
}

fn extract_rooted_path(node: &Value, aliases: &HashMap<String, RootedPath>) -> Option<RootedPath> {
	if let Some(var_name) = extract_var_name(node) {
		return match var_name.as_str() {
			"input" => Some(RootedPath { root: RootKind::Input, segments: Vec::new() }),
			"data" => Some(RootedPath { root: RootKind::Data, segments: Vec::new() }),
			_ => aliases.get(&var_name).cloned(),
		};
	}
	if let Some(dot) = node.get("RefDot") {
		let mut base = extract_rooted_path(dot.get("refr")?, aliases)?;
		let field = dot
			.get("field")
			.and_then(Value::as_array)
			.and_then(|a| a.get(1))
			.and_then(extract_rego_string)?;
		base.segments.push(PathSeg::Field(field));
		return Some(base);
	}
	if let Some(brack) = node.get("RefBrack") {
		let mut base = extract_rooted_path(brack.get("refr")?, aliases)?;
		let index = brack.get("index")?;
		if let Some(field) = extract_string_literal(index) {
			base.segments.push(PathSeg::Field(field));
		} else {
			base.segments.push(PathSeg::Index);
		}
		return Some(base);
	}
	None
}

fn extract_var_name(node: &Value) -> Option<String> {
	node
		.get("Var")
		.and_then(|v| v.get("value"))
		.and_then(extract_rego_string)
}

fn extract_string_literal(node: &Value) -> Option<String> {
	node
		.get("String")
		.or_else(|| node.get("RawString"))
		.and_then(|v| v.get("value"))
		.and_then(extract_rego_string)
}

fn extract_rego_string(val: &Value) -> Option<String> {
	if let Some(s) = val.as_str() {
		return Some(s.to_owned());
	}
	val.get("String").and_then(Value::as_str).map(str::to_owned)
}

fn extract_span(node: &Value) -> (u32, u32) {
	let span = node
		.get("RefDot")
		.or_else(|| node.get("RefBrack"))
		.or_else(|| node.get("Call"))
		.or_else(|| node.get("String"))
		.or_else(|| node.get("RawString"))
		.or_else(|| node.get("Var"))
		.and_then(|v| v.get("span"));
	let line = span
		.and_then(|s| s.get("line"))
		.and_then(Value::as_u64)
		.and_then(|n| u32::try_from(n).ok())
		.unwrap_or(0);
	let col = span
		.and_then(|s| s.get("col"))
		.and_then(Value::as_u64)
		.and_then(|n| u32::try_from(n).ok())
		.unwrap_or(0);
	(line, col)
}

fn format_path(path: &RootedPath) -> String {
	let mut out = match path.root {
		RootKind::Input => "input".to_owned(),
		RootKind::Data => "data".to_owned(),
	};
	for seg in &path.segments {
		match seg {
			PathSeg::Field(f) => {
				out.push('.');
				out.push_str(f);
			},
			PathSeg::Index => out.push_str("[_]"),
		}
	}
	out
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn bundled_policies_pass_schema_check_cleanly() {
		for &(raw_name, src) in crate::engine::BUNDLED_POLICIES {
			let name = raw_name.strip_prefix("builtin/").unwrap_or(raw_name);
			let diags = check_policy_schema(name, src, None).unwrap();
			assert!(diags.is_empty(), "bundled policy {name} had schema diagnostics: {diags:?}");
		}
	}

	#[test]
	fn catches_unknown_fields_aliases_enums_and_plugin_secrets() {
		let policy = r#"
package omp.permissions
import rego.v1
import data.omp.lib.gitlab

deny contains {"rule_id": "p.bad"} if {
	input.subject.kind == "shell"
	input.subject.cmd == "rm"
	s := input.subject
	s.nonexistent == true
	some t in input.targets
	t.file == "/etc/passwd"
	data.layer == "user"
	data.config.bogus_setting == true
	data.plugins.gitlab.api_token == "x"
	data.plugins.gitlab.undeclared_key == "y"
	object.get(input.subject, "future_field", "") != ""
}

# Valid open subtrees and bash analysis paths should produce zero diagnostics.
approve contains {"rule_id": "p.ok"} if {
	input.subject.kind == "bash"
	bash_analysis.single.argv[0] == "git"
	input.args.anything.nested == 1
	some g in input.grants
	g.fact.custom_field == "ok"
	gitlab.is_read
}
"#;
		let ctx = PluginSchemaContext {
			plugin_name:      "gitlab".to_owned(),
			allowed_settings: vec!["host".to_owned()],
			secret_settings:  vec!["api_token".to_owned()],
		};
		let diags = check_policy_schema("plugin.rego", policy, Some(&ctx)).unwrap();
		let codes: Vec<&str> = diags.iter().map(|d| d.code.as_str()).collect();
		assert!(codes.contains(&"invalid_enum_value"), "missing invalid_enum_value: {diags:?}");
		assert!(codes.contains(&"unknown_input_field"), "missing unknown_input_field: {diags:?}");
		assert!(codes.contains(&"unknown_data_field"), "missing unknown_data_field: {diags:?}");
		assert!(codes.contains(&"secret_plugin_setting"), "missing secret_plugin_setting: {diags:?}");
		assert!(
			codes.contains(&"unknown_plugin_setting"),
			"missing unknown_plugin_setting: {diags:?}"
		);
		assert!(
			codes.contains(&"unknown_optional_field"),
			"missing unknown_optional_field: {diags:?}"
		);
		// Ensure the optional probe is a warning, not an error.
		let opt = diags
			.iter()
			.find(|d| d.code == "unknown_optional_field")
			.unwrap();
		assert_eq!(opt.severity, DiagnosticSeverity::Warning);
		// Ensure alias (`s.nonexistent`) and `some t in input.targets` (`t.file`)
		// were caught.
		assert!(diags.iter().any(|d| d.message.contains("nonexistent")));
		assert!(diags.iter().any(|d| d.message.contains("file")));
		// Ensure valid open subtrees & bash analysis produced no diagnostics.
		assert!(!diags.iter().any(|d| d.message.contains("argv")));
		assert!(!diags.iter().any(|d| d.message.contains("anything")));
		assert!(!diags.iter().any(|d| d.message.contains("custom_field")));
	}

	#[test]
	fn opa_check_bundled_policies_strict_with_schema() {
		let opa_bin =
			std::env::var_os("OMP_OPA_BIN").unwrap_or_else(|| std::ffi::OsString::from("opa"));
		let opa_ok = std::process::Command::new(&opa_bin)
			.arg("version")
			.output()
			.is_ok_and(|o| o.status.success());
		if !opa_ok {
			assert!(
				std::env::var_os("OMP_REQUIRE_OPA").is_none(),
				"OMP_REQUIRE_OPA is set, but OPA binary ({}) was not found or failed to run",
				opa_bin.to_string_lossy()
			);
			return;
		}

		let dir = tempfile::tempdir().unwrap();
		let policies_dir = dir.path().join("policies");
		let schemas_dir = dir.path().join("schemas");
		std::fs::create_dir_all(&policies_dir).unwrap();
		std::fs::create_dir_all(&schemas_dir).unwrap();

		for &(raw_name, src) in crate::engine::BUNDLED_POLICIES {
			let name = raw_name.strip_prefix("builtin/").unwrap_or(raw_name);
			std::fs::write(policies_dir.join(name), src).unwrap();
		}

		// OPA maps `<schemas_dir>/input.json` to `input`.
		std::fs::write(schemas_dir.join("input.json"), include_str!("../schemas/input.schema.json"))
			.unwrap();

		// Merge `omp-capabilities.json` builtins into OPA's current capabilities
		// because `--capabilities` replaces rather than merges the default list.
		let cap_out = std::process::Command::new(&opa_bin)
			.args(["capabilities", "--current"])
			.output()
			.expect("opa capabilities --current failed");
		assert!(cap_out.status.success(), "opa capabilities failed");
		let mut caps: Value = serde_json::from_slice(&cap_out.stdout).unwrap();
		let omp_caps: Value =
			serde_json::from_str(include_str!("../schemas/omp-capabilities.json")).unwrap();
		if let (Some(dst), Some(extra)) = (
			caps.get_mut("builtins").and_then(Value::as_array_mut),
			omp_caps.get("builtins").and_then(Value::as_array),
		) {
			dst.extend(extra.iter().cloned());
		}
		let cap_path = dir.path().join("capabilities.json");
		std::fs::write(&cap_path, serde_json::to_vec(&caps).unwrap()).unwrap();

		let out = std::process::Command::new(&opa_bin)
			.arg("check")
			.arg("--strict")
			.arg("--schema")
			.arg(&schemas_dir)
			.arg("--capabilities")
			.arg(&cap_path)
			.arg(&policies_dir)
			.output()
			.expect("failed to execute opa check");
		assert!(
			out.status.success(),
			"opa check --strict failed:\nstdout: {}\nstderr: {}",
			String::from_utf8_lossy(&out.stdout),
			String::from_utf8_lossy(&out.stderr),
		);
	}

	#[test]
	fn catches_unknown_output_fields() {
		let src = r#"
package omp.permissions
import rego.v1

deny contains {
	"rule_id": "user.bad_deny",
	"suggestedTool": "read",
} if {
	input.subject.name == "bash"
}

prompt contains {
	"rule_id": "user.bad_prompt",
	"prompt": {
		"cacheable": false,
		"options": [{
			"id": "opt1",
			"label": "Allow",
			"alwaysLabel": "Always",
		}],
	},
} if {
	input.subject.name == "bash"
}

judge_checks contains {
	"id": "user.bad_judge",
	"question": "Is this bad?",
	"on_match": {
		"action": "nudge",
		"nudgeKey": "k1",
	},
} if {
	input.subject.name == "eval"
}
"#;
		let diags = check_policy_schema("bad_out.rego", src, None).unwrap();
		let unknown_out: Vec<&str> = diags
			.iter()
			.filter(|d| d.code == "unknown_output_field")
			.map(|d| d.message.as_str())
			.collect();
		assert!(
			unknown_out.iter().any(|m| m.contains("suggestedTool")),
			"expected suggestedTool diagnostic, got: {unknown_out:?}"
		);
		assert!(
			unknown_out.iter().any(|m| m.contains("alwaysLabel")),
			"expected alwaysLabel diagnostic, got: {unknown_out:?}"
		);
		assert!(
			unknown_out.iter().any(|m| m.contains("nudgeKey")),
			"expected nudgeKey diagnostic, got: {unknown_out:?}"
		);
	}

	#[test]
	fn runtime_outputs_conform_to_output_schema() {
		use crate::{
			PermissionRuntime, PolicyConfigSnapshot,
			engine::BUNDLED_POLICIES,
			types::{
				BashPatternPolicyConfig, BashPatternRule, InlinePolicyModule, PermissionRequest,
				PermissionSubjectRequest, PermissionTier, PolicyScope,
			},
		};

		fn assert_matches_schema(doc: &Value, def: Option<&str>) {
			let mut schema = OUTPUT_SCHEMA.clone();
			if let Some(def) = def {
				schema
					.as_object_mut()
					.unwrap()
					.insert("$ref".to_owned(), Value::String(format!("#/definitions/{def}")));
			}
			let mut engine = Engine::new();
			engine.set_rego_v0(false);
			engine
				.add_policy(
					"check.rego".to_owned(),
					"package test\nimport rego.v1\nresult := json.match_schema(input.doc, \
					 input.schema)\n"
						.to_owned(),
				)
				.unwrap();
			let input_val = serde_json::json!({ "doc": doc, "schema": schema });
			engine.set_input(regorus::Value::from_json_str(&input_val.to_string()).unwrap());
			let out = engine.eval_rule("data.test.result".to_owned()).unwrap();
			let json_out: Value = serde_json::from_str(&out.to_json_str().unwrap()).unwrap();
			let label = def.unwrap_or("root");
			assert_eq!(
				json_out.get(0).and_then(Value::as_bool),
				Some(true),
				"output failed schema `{label}`: {json_out}\ndoc: {doc}"
			);
		}

		let dir = tempfile::tempdir().unwrap();
		let rt = PermissionRuntime::new(dir.path());
		let mut cfg = PolicyConfigSnapshot {
			agent_dir: dir.path().to_string_lossy().into_owned(),
			cwd: dir.path().to_string_lossy().into_owned(),
			home_dir: dir.path().to_string_lossy().into_owned(),
			..PolicyConfigSnapshot::default()
		};
		cfg.authority.bash = BashPatternPolicyConfig {
			allow_compound_commands: true,
			patterns: vec![BashPatternRule {
				pattern:  "cargo test*".to_owned(),
				approval: "allow".to_owned(),
				env:      Vec::new(),
			}],
			..BashPatternPolicyConfig::default()
		};
		cfg.config.bash = cfg.authority.bash.clone();
		cfg.inline_modules.push(InlinePolicyModule {
			id:     "test.rego".to_owned(),
			source: r#"
package omp.permissions
import rego.v1

deny contains {
	"rule_id": "test.deny",
	"reason": "blocked",
	"directions": "use read",
	"suggested_tool": "read",
} if {
	input.subject.name == "deny_me"
}

nudge contains {
	"rule_id": "test.nudge",
	"nudge_key": "nk1",
	"reason": "consider alternative",
	"directions": "try edit",
} if {
	input.subject.name == "nudge_me"
}

prompt contains {
	"rule_id": "test.prompt",
	"reason": "needs confirmation",
	"prompt": {
		"cacheable": true,
		"title": "Confirm action",
		"once_label": "Allow once",
		"options": [{
			"id": "session_opt",
			"label": "Allow for session",
			"always_label": "Always allow",
			"grant": {"scope": "session", "key": "k:s", "fact": {"kind": "custom"}},
			"always_grant": {"scope": "persistent", "key": "k:p", "fact": {"kind": "custom"}},
		}],
	},
} if {
	input.subject.name == "prompt_me"
}

judge_checks contains {
	"id": "test.judge",
	"question": "modify files?",
	"on_match": {"action": "prompt", "reason": "judge flagged"},
} if {
	input.subject.name == "judge_me"
}
"#
			.to_owned(),
			scope:  PolicyScope::User,
		});

		// 1. Decision outputs: deny, nudge, prompt (with options/grants),
		//    judge_checks, approve.
		for name in ["deny_me", "nudge_me", "prompt_me", "judge_me", "bash"] {
			let req = PermissionRequest {
				session_id: "s1".to_owned(),
				subject: PermissionSubjectRequest {
					kind: "tool".to_owned(),
					name: name.to_owned(),
					tier: PermissionTier::Exec,
					..PermissionSubjectRequest::default()
				},
				available_tools: vec!["read".to_owned()],
				has_ui: true,
				..PermissionRequest::default()
			};
			let decision = rt.evaluate(&req, &cfg);
			assert_matches_schema(&serde_json::to_value(&decision).unwrap(), Some("decision"));
		}

		// 2. Bash segment statuses conform to `#/definitions/bashSegmentStatus`.
		let segs = rt
			.evaluate_bash_segments("cargo test && echo hi", Some("/bin/bash"), &cfg)
			.expect("expected compound bash segments");
		assert_eq!(segs.len(), 2);
		for seg in &segs {
			assert_matches_schema(&serde_json::to_value(seg).unwrap(), Some("bashSegmentStatus"));
		}

		// 3. Raw `data.omp.permissions.eval_result` conforms to top-level
		//    `output.schema.json`.
		let mut eval_engine = Engine::new();
		eval_engine.set_rego_v0(false);
		register_omp_extensions(&mut eval_engine);
		for &(path, src) in BUNDLED_POLICIES {
			eval_engine
				.add_policy(path.to_owned(), src.to_owned())
				.unwrap();
		}
		eval_engine
			.add_policy(
				"cap.rego".to_owned(),
				"package omp.permissions\nimport rego.v1\ncapabilities contains \"demo.read\" if \
				 true\n"
					.to_owned(),
			)
			.unwrap();
		let data_json = serde_json::json!({
			"layer": "operator",
			"authority": &cfg.authority,
			"config": &cfg.authority,
			"plugins": {},
		});
		eval_engine
			.add_data(regorus::Value::from_json_str(&data_json.to_string()).unwrap())
			.unwrap();
		let input_json = serde_json::json!({
			"session_id": "s1",
			"channel": "interactive",
			"cwd": &cfg.cwd,
			"home_dir": &cfg.home_dir,
			"subject": {"kind": "tool", "name": "read", "tier": "read"},
			"args": {},
			"targets": [],
			"restriction_paths": [],
			"available_tools": ["read"],
			"provider_safety_checks": [],
			"grants": [],
			"nudges": [],
			"has_ui": true,
			"auto_approve": false,
			"acp_bypass": false,
		});
		eval_engine.set_input(regorus::Value::from_json_str(&input_json.to_string()).unwrap());
		let raw_eval = eval_engine
			.eval_rule("data.omp.permissions.eval_result".to_owned())
			.unwrap();
		let eval_doc: Value = serde_json::from_str(&raw_eval.to_json_str().unwrap()).unwrap();
		assert_matches_schema(&eval_doc, None);
	}

	#[test]
	fn nit_schema_check_enforces_policy_length_config() {
		let src = format!("package omp.permissions\n{}", "#\n".repeat(50_005));
		let err = check_policy_schema("oversized.rego", &src, None).unwrap_err();
		assert!(
			err.to_string().to_lowercase().contains("line")
				|| err.to_string().to_lowercase().contains("limit"),
			"unexpected error: {err}"
		);
	}
}
