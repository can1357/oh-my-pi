//! Core types for the Regorus-powered permissions engine.

use std::{collections::BTreeMap, fmt};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Authorization action returned by a permission evaluation.
///
/// Variant order is the `tighten_only` security lattice order:
/// `Approve < Nudge < Prompt < Deny`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PermissionAction {
	Approve,
	Nudge,
	Prompt,
	Deny,
}
impl fmt::Display for PermissionAction {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.write_str(match self {
			Self::Approve => "approve",
			Self::Nudge => "nudge",
			Self::Prompt => "prompt",
			Self::Deny => "deny",
		})
	}
}

/// Capability tier for a tool or subject; variant order is privilege order
/// (`Read < Write < Exec`).
#[derive(
	Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Default,
)]
#[serde(rename_all = "lowercase")]
pub enum PermissionTier {
	Read,
	Write,
	#[default]
	Exec,
}
impl fmt::Display for PermissionTier {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.write_str(match self {
			Self::Read => "read",
			Self::Write => "write",
			Self::Exec => "exec",
		})
	}
}

/// Scope of a recorded permission grant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GrantScope {
	Session,
	Persistent,
}
impl fmt::Display for GrantScope {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.write_str(match self {
			Self::Session => "session",
			Self::Persistent => "persistent",
		})
	}
}

/// A grant recorded when the user approves a prompt option.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionGrantSpec {
	pub scope:         GrantScope,
	pub key:           String,
	pub fact:          Value,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub issuer:        Option<PolicyScope>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub workspace_cwd: Option<String>,
}

/// A policy-supplied choice shown in the approval dialog.
///
/// Singular `grant` / `always_grant` shorthands in Rego policies are folded
/// into `grants` / `always_grants` during Rust deserialization.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "RawPermissionPromptOption")]
pub struct PermissionPromptOption {
	pub id:            String,
	pub label:         String,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub always_label:  Option<String>,
	#[serde(default, skip_serializing_if = "Vec::is_empty")]
	pub grants:        Vec<PermissionGrantSpec>,
	#[serde(default, skip_serializing_if = "Vec::is_empty")]
	pub always_grants: Vec<PermissionGrantSpec>,
}

#[derive(Deserialize)]
struct RawPermissionPromptOption {
	id:            String,
	label:         String,
	#[serde(default)]
	always_label:  Option<String>,
	#[serde(default)]
	grants:        Vec<PermissionGrantSpec>,
	#[serde(default)]
	grant:         Option<PermissionGrantSpec>,
	#[serde(default)]
	always_grants: Vec<PermissionGrantSpec>,
	#[serde(default)]
	always_grant:  Option<PermissionGrantSpec>,
}

impl From<RawPermissionPromptOption> for PermissionPromptOption {
	fn from(raw: RawPermissionPromptOption) -> Self {
		let mut grants = raw.grants;
		if let Some(g) = raw.grant {
			grants.push(g);
		}
		let mut always_grants = raw.always_grants;
		if let Some(g) = raw.always_grant {
			always_grants.push(g);
		}
		Self { id: raw.id, label: raw.label, always_label: raw.always_label, grants, always_grants }
	}
}
impl PermissionPromptOption {
	/// Iterate over every attached session/persistent grant spec.
	pub(crate) fn all_grants(&self) -> impl Iterator<Item = &PermissionGrantSpec> {
		self.grants.iter().chain(&self.always_grants)
	}

	/// Visit every attached session/persistent grant spec in place.
	pub(crate) fn for_each_grant_mut(&mut self, mut f: impl FnMut(&mut PermissionGrantSpec)) {
		for g in self.grants.iter_mut().chain(self.always_grants.iter_mut()) {
			f(g);
		}
	}

	/// Strip persistent (`always`) grant fields from this option.
	pub(crate) fn clear_always(&mut self) {
		self.always_label = None;
		self.always_grants.clear();
	}
}

/// Prompt configuration attached to a `prompt` or `nudge` decision.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct PermissionPromptSpec {
	#[serde(default)]
	pub cacheable:          bool,
	#[serde(default)]
	pub options:            Vec<PermissionPromptOption>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub title:              Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub details:            Option<Vec<String>>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub once_label:         Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub timeout_ms:         Option<u64>,
	/// Built-in mode-default prompt eligible for ACP tool-wide "always allow"
	/// reuse. Combining keeps it only when every contributing prompt sets it.
	#[serde(default)]
	pub tool_wide_reusable: bool,
}

/// Outcome applied if an async LLM judge check matches above threshold.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionJudgeOutcome {
	pub action:         PermissionAction,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub reason:         Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub directions:     Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub suggested_tool: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub nudge_key:      Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub prompt:         Option<PermissionPromptSpec>,
}

/// Async LLM judge check requested by a Rego policy.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PermissionJudgeCheck {
	pub id:        String,
	pub question:  String,
	#[serde(default = "default_judge_threshold")]
	pub threshold: f64,
	pub on_match:  PermissionJudgeOutcome,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub layer:     Option<PolicyScope>,
}

const fn default_judge_threshold() -> f64 {
	0.7
}

/// Result of one async LLM judge check executed by the TS host.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PermissionJudgeVerdict {
	pub id:      String,
	pub matched: bool,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub score:   Option<f64>,
}

/// Final combined permission decision returned to callers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PermissionDecision {
	pub action:         PermissionAction,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub source:         Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub rule_id:        Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub issuer:         Option<PolicyScope>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub tier:           Option<PermissionTier>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub priority:       Option<i64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub r#override:     Option<bool>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub policy_key:     Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub reason:         Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub directions:     Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub suggested_tool: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub nudge_key:      Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub prompt:         Option<PermissionPromptSpec>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub judge_checks:   Option<Vec<PermissionJudgeCheck>>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub prints:         Option<Vec<String>>,
}

impl PermissionDecision {
	/// Build a fail-closed prompt decision when a policy layer errors or times
	/// out.
	#[must_use]
	pub(crate) fn fail_closed(
		reason: impl Into<String>,
		rule_id: &str,
		tier: PermissionTier,
	) -> Self {
		Self {
			action:         PermissionAction::Prompt,
			source:         Some("error".to_owned()),
			rule_id:        Some(rule_id.to_owned()),
			issuer:         None,
			tier:           Some(tier),
			priority:       Some(1000),
			r#override:     Some(true),
			policy_key:     None,
			reason:         Some(reason.into()),
			directions:     None,
			suggested_tool: None,
			nudge_key:      None,
			prompt:         Some(PermissionPromptSpec::default()),
			judge_checks:   None,
			prints:         None,
		}
	}
}

/// Tool-declared approval hint forwarded into Rego `input.subject.tool_hint`.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
pub struct ToolApprovalHint {
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub policy:     Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub reason:     Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub r#override: Option<bool>,
}

/// Target descriptor passed in `input.targets`.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct PermissionTarget {
	pub key:         String,
	#[serde(default)]
	pub path:        String,
	#[serde(default)]
	pub folder_key:  String,
	#[serde(default)]
	pub is_tree:     bool,
	#[serde(default)]
	pub tree_folder: String,
}

/// Covering folder candidate for directory-scoped approval options.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct CoveringFolder {
	pub key:   String,
	pub label: String,
}

/// Path checked against `tools.restrictedFolders`.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct RestrictionPath {
	pub path:      String,
	#[serde(default)]
	pub recursive: bool,
}

/// One `bash.patterns` rule from config/authority.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct BashPatternRule {
	#[serde(rename = "match")]
	pub pattern:  String,
	pub approval: String,
	#[serde(default)]
	pub env:      Vec<String>,
}

/// Bash pattern & env policy for one authority/session layer.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
pub struct BashPatternPolicyConfig {
	#[serde(default)]
	pub patterns:                Vec<BashPatternRule>,
	#[serde(default)]
	pub allowed_env_vars:        Vec<String>,
	#[serde(default)]
	pub allow_compound_commands: bool,
}

/// One `bashInterceptor.patterns` rule.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct BashInterceptorRuleConfig {
	pub pattern: String,
	#[serde(default)]
	pub flags:   String,
	pub tool:    String,
	pub message: String,
}

/// `bashInterceptor` config slice.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
pub struct BashInterceptorConfig {
	#[serde(default)]
	pub enabled: bool,
	#[serde(default)]
	pub rules:   Vec<BashInterceptorRuleConfig>,
}

/// `toolInterceptor` config slice (passed transparently to Rego).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ToolInterceptorConfig {
	#[serde(default)]
	pub enabled: bool,
	#[serde(default)]
	pub rules:   Vec<Value>,
}

/// Normalized restricted folder entry.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct RestrictedFolderEntry {
	pub key:   String,
	pub label: String,
}

/// In-memory Rego module registered programmatically via
/// `ExtensionAPI.registerPolicy`.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct InlinePolicyModule {
	pub id:     String,
	pub source: String,
	pub scope:  PolicyScope,
}

/// Trust scope of a plugin or extension policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PolicyScope {
	User,
	Project,
}
impl fmt::Display for PolicyScope {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.write_str(match self {
			Self::User => "user",
			Self::Project => "project",
		})
	}
}

/// Plugin policy file list with trust scope.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ScopedPluginPolicy {
	pub plugin_name: String,
	pub scope:       PolicyScope,
	#[serde(default)]
	pub plugin_root: Option<String>,
	pub paths:       Vec<String>,
}

/// Config snapshot for one trust layer (`authority` or merged `config`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LayerConfigData {
	#[serde(default = "default_approval_mode")]
	pub approval_mode:      String,
	#[serde(default)]
	pub tools_approval:     BTreeMap<String, String>,
	#[serde(default)]
	pub restricted_folders: Vec<RestrictedFolderEntry>,
	#[serde(default)]
	pub capabilities:       BTreeMap<String, Value>,
	#[serde(default)]
	pub bash:               BashPatternPolicyConfig,
	#[serde(default)]
	pub bash_interceptor:   BashInterceptorConfig,
	#[serde(default)]
	pub tool_interceptor:   ToolInterceptorConfig,
	#[serde(default)]
	pub plugins:            BTreeMap<String, Value>,
}

impl Default for LayerConfigData {
	fn default() -> Self {
		Self {
			approval_mode:      default_approval_mode(),
			tools_approval:     BTreeMap::new(),
			restricted_folders: Vec::new(),
			capabilities:       BTreeMap::new(),
			bash:               BashPatternPolicyConfig::default(),
			bash_interceptor:   BashInterceptorConfig::default(),
			tool_interceptor:   ToolInterceptorConfig::default(),
			plugins:            BTreeMap::new(),
		}
	}
}

fn default_approval_mode() -> String {
	"yolo".to_owned()
}

/// Full configuration & policy-source snapshot passed from TS on each
/// evaluate/explain call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PolicyConfigSnapshot {
	pub agent_dir:             String,
	pub cwd:                   String,
	#[serde(default)]
	pub home_dir:              String,
	#[serde(default)]
	pub operator_policy_paths: Vec<String>,
	#[serde(default)]
	pub plugin_policies:       Vec<ScopedPluginPolicy>,
	#[serde(default)]
	pub inline_modules:        Vec<InlinePolicyModule>,
	#[serde(default)]
	pub operator_plugin_error: Option<String>,
	#[serde(default)]
	pub project_plugin_error:  Option<String>,
	#[serde(default = "default_timeout_ms")]
	pub execution_timeout_ms:  u32,
	#[serde(default)]
	pub authority:             LayerConfigData,
	#[serde(default)]
	pub config:                LayerConfigData,
}

const fn default_timeout_ms() -> u32 {
	50
}
impl Default for PolicyConfigSnapshot {
	fn default() -> Self {
		Self {
			agent_dir:             String::new(),
			cwd:                   String::new(),
			home_dir:              String::new(),
			operator_policy_paths: Vec::new(),
			plugin_policies:       Vec::new(),
			inline_modules:        Vec::new(),
			operator_plugin_error: None,
			project_plugin_error:  None,
			execution_timeout_ms:  default_timeout_ms(),
			authority:             LayerConfigData::default(),
			config:                LayerConfigData::default(),
		}
	}
}

/// Request subject sent from TS into `PermissionRuntime::evaluate`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionSubjectRequest {
	pub kind:               String,
	pub name:               String,
	#[serde(default)]
	pub tier:               PermissionTier,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub legacy_policy_name: Option<String>,
	#[serde(default)]
	pub aliases:            Vec<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub tool_hint:          Option<ToolApprovalHint>,
	/// For `kind == "bash"`: raw shell command line.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub command:            Option<String>,
	/// For `kind == "bash"`: configured shell executable path (for dialect
	/// detection).
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub shell:              Option<String>,
	/// For `kind == "bash"`: service name when starting a background service.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub service_name:       Option<String>,
	/// For `kind == "bash"`: session tool command names (for
	/// `is_tool_command_line`).
	#[serde(default)]
	pub tool_commands:      Vec<String>,
	/// For `kind == "cfg"`: whether write persists across sessions (`.../save`).
	#[serde(default)]
	pub save:               bool,
	/// For `kind == "cfg"`: target setting key or namespace.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub cfg_key:            Option<String>,
	/// Optional base approval policy (`allow` | `deny` | `prompt`) for
	/// `toolInterceptor.whenPolicy`.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub base_policy:        Option<String>,
}

impl Default for PermissionSubjectRequest {
	fn default() -> Self {
		Self {
			kind:               "tool".to_owned(),
			name:               String::new(),
			tier:               PermissionTier::default(),
			legacy_policy_name: None,
			aliases:            Vec::new(),
			tool_hint:          None,
			command:            None,
			shell:              None,
			service_name:       None,
			tool_commands:      Vec::new(),
			save:               false,
			cfg_key:            None,
			base_policy:        None,
		}
	}
}

/// Evaluation request sent from TS into `PermissionRuntime::evaluate`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionRequest {
	pub session_id:             String,
	#[serde(default = "default_channel")]
	pub channel:                String,
	pub subject:                PermissionSubjectRequest,
	#[serde(default)]
	pub args:                   Value,
	#[serde(default)]
	pub targets:                Vec<PermissionTarget>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub covering_folder:        Option<CoveringFolder>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub target_label:           Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub target_always_label:    Option<String>,
	#[serde(default)]
	pub restriction_paths:      Vec<RestrictionPath>,
	/// Optional per-call dynamic capability IDs (or group IDs) permitted as
	/// `"approve"` for this evaluation without recompiling the policy bundle.
	#[serde(default)]
	pub permitted_capabilities: Vec<String>,
	#[serde(default)]
	pub available_tools:        Vec<String>,
	#[serde(default)]
	pub provider_safety_checks: Vec<Value>,
	#[serde(default)]
	pub has_ui:                 bool,
	#[serde(default)]
	pub auto_approve:           bool,
	#[serde(default)]
	pub acp_bypass:             bool,
	/// True when the operator explicitly configured `tools.approvalMode: yolo`
	/// on an ACP session (opts out of ACP's implicit-yolo downgrade to
	/// `always-ask` while still allowing stricter project modes to tighten).
	#[serde(default)]
	pub acp_explicit_yolo:      bool,
	/// When true (named-secret expansion), local policy evaluates the real args
	/// but cached/session grants are neither consulted nor offered.
	#[serde(default)]
	pub private_approval:       bool,
	/// Sanitized tool arguments substituted into `input.args` for the
	/// project layer when `private_approval` is `true`, preventing repo-local
	/// policies from inspecting raw deobfuscated secrets.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub project_args:           Option<Value>,
	/// Sanitized bash command substituted into `input.subject.command` for
	/// the project layer when `private_approval` is `true`.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub project_command:        Option<String>,
}

fn default_channel() -> String {
	"interactive".to_owned()
}

impl Default for PermissionRequest {
	fn default() -> Self {
		Self {
			session_id:             String::new(),
			channel:                default_channel(),
			subject:                PermissionSubjectRequest::default(),
			args:                   Value::Null,
			targets:                Vec::new(),
			covering_folder:        None,
			target_label:           None,
			target_always_label:    None,
			restriction_paths:      Vec::new(),
			permitted_capabilities: Vec::new(),
			available_tools:        Vec::new(),
			provider_safety_checks: Vec::new(),
			has_ui:                 false,
			auto_approve:           false,
			acp_bypass:             false,
			acp_explicit_yolo:      false,
			private_approval:       false,
			project_args:           None,
			project_command:        None,
		}
	}
}

/// One row returned by `evaluate_bash_segments` for compound approval prompt
/// formatting.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct BashSegmentStatus {
	pub text:    String,
	pub allowed: bool,
	pub reason:  String,
}

/// Diagnostic trace returned by `PermissionRuntime::explain`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PermissionExplainResult {
	pub decision:          PermissionDecision,
	pub operator_decision: PermissionDecision,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub project_decision:  Option<PermissionDecision>,
	pub operator_modules:  Vec<String>,
	pub project_modules:   Vec<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub project_error:     Option<String>,
	pub prints:            Vec<String>,
}

/// Severity level of a static [`PolicyDiagnostic`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DiagnosticSeverity {
	Error,
	Warning,
}

impl fmt::Display for DiagnosticSeverity {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.write_str(match self {
			Self::Error => "error",
			Self::Warning => "warning",
		})
	}
}

/// Static schema validation diagnostic for a Rego policy module.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct PolicyDiagnostic {
	pub severity: DiagnosticSeverity,
	pub code:     String,
	pub message:  String,
	pub line:     u32,
	pub col:      u32,
}
impl fmt::Display for PolicyDiagnostic {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		write!(f, "{}:{}: [{}] {}: {}", self.line, self.col, self.severity, self.code, self.message)
	}
}

/// Optional plugin manifest setting metadata for validating
/// `data.plugins.<name>.*` references in plugin policies.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
pub struct PluginSchemaContext {
	pub plugin_name:      String,
	#[serde(default)]
	pub allowed_settings: Vec<String>,
	#[serde(default)]
	pub secret_settings:  Vec<String>,
}

/// Error returned when parsing or validating a Rego policy module fails.
#[derive(Debug, Clone, PartialEq, Eq, Hash, thiserror::Error)]
#[error("{0}")]
pub struct PolicyError(String);

impl PolicyError {
	pub(crate) fn new(message: impl Into<String>) -> Self {
		Self(message.into())
	}
}
