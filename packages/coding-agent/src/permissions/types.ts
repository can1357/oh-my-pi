import type { ToolTier } from "@oh-my-pi/pi-agent-core";

export type PermissionAction = "approve" | "prompt" | "nudge" | "deny";
export type GrantScope = "session" | "persistent";
export type PolicyScope = "user" | "project";
export type ApprovalPolicy = "allow" | "deny" | "prompt";
export type ApprovalMode = "always-ask" | "always-ask-cached" | "write" | "yolo";

export interface PermissionGrantSpec {
	scope: GrantScope;
	key: string;
	fact: Record<string, unknown>;
	issuer?: PolicyScope;
	workspace_cwd?: string;
}

export interface PermissionPromptOption {
	id: string;
	label: string;
	always_label?: string;
	grants?: PermissionGrantSpec[];
	always_grants?: PermissionGrantSpec[];
}

export interface PermissionPromptSpec {
	cacheable?: boolean;
	title?: string;
	details?: string[];
	once_label?: string;
	options?: PermissionPromptOption[];
	timeout_ms?: number;
	/** Built-in mode-default prompt every contributor marked reusable: ACP may remember it tool-wide. */
	tool_wide_reusable?: boolean;
}

export interface PermissionJudgeOutcome {
	action: PermissionAction;
	reason?: string;
	directions?: string;
	suggested_tool?: string;
	nudge_key?: string;
	prompt?: PermissionPromptSpec;
}

export interface PermissionJudgeCheck {
	id: string;
	question: string;
	threshold?: number;
	layer?: PolicyScope;
	on_match: PermissionJudgeOutcome;
}

export interface PermissionJudgeVerdict {
	id: string;
	matched: boolean;
	score?: number;
}

export interface PermissionDecision {
	action: PermissionAction;
	source?: string;
	rule_id?: string;
	issuer?: PolicyScope;
	tier?: ToolTier;
	priority?: number;
	override?: boolean;
	policy_key?: string;
	reason?: string;
	directions?: string;
	suggested_tool?: string;
	nudge_key?: string;
	prompt?: PermissionPromptSpec;
	judge_checks?: PermissionJudgeCheck[];
	prints?: string[];
}

export interface ToolApprovalHint {
	policy?: ApprovalPolicy;
	reason?: string;
	override?: boolean;
}

export interface PermissionTarget {
	key: string;
	path: string;
	folder_key: string;
	is_tree: boolean;
	tree_folder: string;
}

export interface CoveringFolder {
	key: string;
	label: string;
}

export interface RestrictionPath {
	path: string;
	recursive: boolean;
}

export interface BashPatternRule {
	match: string;
	approval: string;
	env?: string[];
}

export interface BashPatternPolicyConfig {
	patterns: BashPatternRule[];
	allowed_env_vars: string[];
	allow_compound_commands: boolean;
}

export interface BashInterceptorRuleConfig {
	pattern: string;
	flags?: string;
	tool: string;
	message: string;
}

export interface BashInterceptorConfig {
	enabled: boolean;
	rules: BashInterceptorRuleConfig[];
}

export interface ToolInterceptorConfig {
	enabled: boolean;
	rules: unknown[];
}

export interface RestrictedFolderEntry {
	key: string;
	label: string;
}

export interface InlinePolicyModule {
	id: string;
	source: string;
	scope: PolicyScope;
}

export interface ScopedPluginPolicyRef {
	plugin_name: string;
	scope: PolicyScope;
	plugin_root?: string;
	paths: string[];
}

export interface LayerConfigData {
	approval_mode: string;
	tools_approval: Record<string, string>;
	restricted_folders: RestrictedFolderEntry[];
	capabilities: Record<string, unknown>;
	bash: BashPatternPolicyConfig;
	bash_interceptor: BashInterceptorConfig;
	tool_interceptor: ToolInterceptorConfig;
	plugins: Record<string, unknown>;
}

export interface PolicyConfigSnapshot {
	agent_dir: string;
	cwd: string;
	home_dir: string;
	operator_policy_paths: string[];
	plugin_policies: ScopedPluginPolicyRef[];
	inline_modules: InlinePolicyModule[];
	operator_plugin_error?: string;
	project_plugin_error?: string;
	execution_timeout_ms: number;
	authority: LayerConfigData;
	config: LayerConfigData;
}

export interface PermissionSubjectRequest {
	kind: "tool" | "bash" | "cfg" | "capability" | "prelude";
	name: string;
	tier: ToolTier;
	legacy_policy_name?: string;
	aliases?: string[];
	tool_hint?: ToolApprovalHint;
	command?: string;
	shell?: string;
	service_name?: string;
	tool_commands?: string[];
	save?: boolean;
	cfg_key?: string;
	base_policy?: ApprovalPolicy;
}

export interface PermissionRequest {
	session_id: string;
	channel: string;
	subject: PermissionSubjectRequest;
	args: unknown;
	targets: PermissionTarget[];
	covering_folder?: CoveringFolder;
	target_label?: string;
	target_always_label?: string;
	restriction_paths: RestrictionPath[];
	available_tools: string[];
	provider_safety_checks: unknown[];
	has_ui: boolean;
	auto_approve: boolean;
	acp_bypass: boolean;
	acp_explicit_yolo?: boolean;
	private_approval?: boolean;
	project_args?: unknown;
	project_command?: string;
}

export interface BashSegmentStatus {
	text: string;
	allowed: boolean;
	reason: string;
}

export interface PermissionExplainResult {
	decision: PermissionDecision;
	operator_decision: PermissionDecision;
	project_decision?: PermissionDecision;
	operator_modules: string[];
	project_modules: string[];
	project_error?: string;
	prints: string[];
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mentionsTool(texts: readonly string[], tool: string): boolean {
	const re = new RegExp(`\\b${escapeRegExp(tool)}\\b`, "i");
	return texts.some(t => re.test(t));
}

/** The model-facing message for a `deny` decision on `toolName`. */
export function formatDenyMessage(decision: PermissionDecision, toolName: string): string {
	const parts: string[] = [];
	if (decision.rule_id === "builtin.tools_approval_deny") {
		const key = decision.policy_key ?? toolName;
		return (
			`Tool "${key}" is blocked by user policy.\n` + `To allow: remove "tools.approval.${key}: deny" from config.`
		);
	}
	if (decision.rule_id === "builtin.bash_interceptor") {
		return `Blocked: ${decision.reason ?? decision.directions ?? "Command blocked"}`;
	}
	if (decision.rule_id === "builtin.tool_interceptor") {
		const base = decision.reason ?? decision.directions ?? `Tool "${toolName}" was blocked.`;
		if (decision.suggested_tool && !mentionsTool([base], decision.suggested_tool)) {
			return `${base} (Suggested tool: \`${decision.suggested_tool}\`)`;
		}
		return base;
	}
	if (decision.source === "tool") {
		const header = `Tool "${toolName}" is blocked by tool policy.`;
		parts.push(decision.reason ? `${header}\nReason: ${decision.reason}` : header);
	} else {
		parts.push(decision.reason || `Tool "${toolName}" is blocked by permission policy.`);
	}
	if (decision.directions && decision.directions !== decision.reason) {
		parts.push(`Directions: ${decision.directions}`);
	}
	if (decision.suggested_tool && !mentionsTool(parts, decision.suggested_tool)) {
		parts.push(`(Suggested tool: \`${decision.suggested_tool}\`)`);
	}
	return parts.join("\n");
}

export class PermissionDeniedError extends Error {
	readonly decision: PermissionDecision;
	readonly toolName: string;

	constructor(decision: PermissionDecision, toolName: string) {
		super(formatDenyMessage(decision, toolName));
		this.name = "PermissionDeniedError";
		this.decision = decision;
		this.toolName = toolName;
	}
}

/** The model-facing message for a `nudge` decision. */
export function formatNudgeMessage(decision: PermissionDecision, options?: { includeRepeatHint?: boolean }): string {
	const reason = decision.reason?.trim() || "Please review this action.";
	const lines: string[] = [`[Permission nudge] ${reason}`];
	const directions = decision.directions?.trim();
	if (directions && directions !== reason) {
		lines.push(`Alternative approach: ${directions}`);
	}
	if (decision.suggested_tool && !mentionsTool(lines, decision.suggested_tool)) {
		lines.push(`Suggested tool: \`${decision.suggested_tool}\``);
	}
	if (options?.includeRepeatHint !== false) {
		lines.push("If this call is still necessary, repeat it to request user approval.");
	}
	return lines.join("\n");
}

export class PermissionNudgeError extends Error {
	readonly decision: PermissionDecision;
	readonly nudgeKey: string;

	constructor(decision: PermissionDecision, nudgeKey: string) {
		super(formatNudgeMessage(decision));
		this.name = "PermissionNudgeError";
		this.decision = decision;
		this.nudgeKey = nudgeKey;
	}
}
