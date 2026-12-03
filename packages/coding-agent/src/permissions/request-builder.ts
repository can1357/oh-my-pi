import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext, ToolApprovalDecision, ToolApprovalQuery, ToolTier } from "@oh-my-pi/pi-agent-core";
import { isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import {
	cfgBashAllowCompoundCommands,
	cfgBashAllowedEnvVars,
	cfgBashInterceptorEnabled,
	cfgBashInterceptorPatterns,
	cfgBashPatterns,
} from "../exec/settings";
import type { ScopedPluginPolicies } from "../extensibility/plugins/loader";
import { InternalUrlRouter } from "../internal-urls/router";
import { expandTilde, resolveShellDirectory } from "../tools/path-utils";
import { extractLeadingCdTarget } from "../tools/shell-tokenize";
import {
	cfgToolInterceptorEnabled,
	cfgToolInterceptorRules,
	cfgToolsApproval,
	cfgToolsApprovalMode,
	cfgToolsRestrictedFolders,
} from "../tools/settings";
import { shortenPath } from "../utils/render-utils";
import {
	approvalCacheKeyForPath,
	approvalCacheTargets,
	approvalTargetNamesFile,
	approvalTreeSearchFolderKey,
	coveringFolderForTargets,
	coveringFolderKey,
	type PromptToolSubject,
} from "./prompt";
import {
	cfgPermissionsCapabilities,
	cfgPermissionsExecutionTimeoutMs,
	cfgPermissionsPolicies,
	normalizeCapabilitiesRecord,
} from "./settings";
import type {
	ApprovalPolicy,
	BashPatternRule,
	InlinePolicyModule,
	LayerConfigData,
	PermissionRequest,
	PermissionSubjectRequest,
	PermissionTarget,
	PolicyConfigSnapshot,
	RestrictionPath,
	ToolApprovalHint,
} from "./types";

const POLICY_VALUES: readonly ApprovalPolicy[] = ["allow", "deny", "prompt"];
const TIER_VALUES: readonly ToolTier[] = ["read", "write", "exec"];

function normalizeToolsApproval(value: unknown): Record<string, string> {
	if (!isRecord(value)) return {};
	const out: Record<string, string> = {};
	for (const [key, raw] of Object.entries(value)) {
		if (typeof raw !== "string") continue;
		const lowered = raw.trim().toLowerCase();
		if (POLICY_VALUES.includes(lowered as ApprovalPolicy)) {
			out[key] = lowered;
		}
	}
	return out;
}

function trimmedNonEmptyStrings(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((e): e is string => typeof e === "string" && e.trim().length > 0).map(e => e.trim())
		: [];
}

function normalizeBashPatterns(value: unknown): BashPatternRule[] {
	if (!Array.isArray(value)) return [];
	const out: BashPatternRule[] = [];
	for (const item of value) {
		if (!isRecord(item)) continue;
		if (typeof item.match !== "string" || typeof item.approval !== "string") continue;
		const match = item.match.trim().replace(/\s+/gu, " ");
		const approval = item.approval.trim().toLowerCase();
		if (match.length === 0 || !POLICY_VALUES.includes(approval as ApprovalPolicy)) continue;
		const env = trimmedNonEmptyStrings(item.env);
		out.push({ match, approval, ...(env.length > 0 ? { env } : {}) });
	}
	return out;
}

/** Normalize raw restricted-folder entries into canonical keys + display labels (shared by snapshot & cache fingerprint). */
export function normalizeRestrictedFolders(value: unknown, cwd: string): Array<{ key: string; label: string }> {
	if (!Array.isArray(value)) return [];
	const out: Array<{ key: string; label: string }> = [];
	for (const entry of value) {
		if (typeof entry !== "string" || entry.trim().length === 0) continue;
		const resolved = path.resolve(cwd, expandTilde(entry.trim()));
		out.push({
			key: approvalCacheKeyForPath(resolved),
			label: sanitizeText(shortenPath(resolved)),
		});
	}
	return out;
}

/**
 * Build canonical restriction paths for a bash/shell invocation, using the same
 * `resolveShellDirectory` and leading `cd <dir>` hoisting as `BashTool`.
 */
export function buildBashRestrictionPaths(
	workingDir: string,
	rawCommand?: string,
): Array<{ path: string; recursive: boolean }> {
	const paths: Array<{ path: string; recursive: boolean }> = [
		{ path: approvalCacheKeyForPath(workingDir), recursive: false },
	];
	const leadingCd = rawCommand ? extractLeadingCdTarget(rawCommand) : null;
	if (leadingCd && !InternalUrlRouter.instance().canHandle(leadingCd.path)) {
		try {
			const targetDir = resolveShellDirectory(leadingCd.path, workingDir);
			paths.push({ path: approvalCacheKeyForPath(targetDir), recursive: false });
		} catch {
			// Aliased internal URLs or unresolvable cd targets are not host filesystem paths.
		}
	}
	return paths;
}

function buildLayerConfigData(
	settings: Settings | undefined,
	cwd: string,
	pluginSettings: Record<string, unknown>,
): LayerConfigData {
	if (!settings) {
		return {
			approval_mode: "always-ask",
			tools_approval: {},
			restricted_folders: [],
			capabilities: {},
			bash: { patterns: [], allowed_env_vars: [], allow_compound_commands: false },
			bash_interceptor: { enabled: false, rules: [] },
			tool_interceptor: { enabled: false, rules: [] },
			plugins: pluginSettings,
		};
	}
	const rawBashInterceptor = cfgBashInterceptorPatterns.get(settings);
	const bashInterceptorRules = Array.isArray(rawBashInterceptor)
		? rawBashInterceptor.map(r => ({
				pattern: r.pattern,
				flags: r.flags ?? "",
				tool: r.tool,
				message: r.message,
			}))
		: [];

	const rawToolInterceptor = cfgToolInterceptorRules.get(settings);
	const allowedEnvVars = trimmedNonEmptyStrings(cfgBashAllowedEnvVars.get(settings));

	return {
		approval_mode: cfgToolsApprovalMode.get(settings),
		tools_approval: normalizeToolsApproval(cfgToolsApproval.get(settings)),
		restricted_folders: normalizeRestrictedFolders(cfgToolsRestrictedFolders.get(settings), cwd),
		capabilities: normalizeCapabilitiesRecord(cfgPermissionsCapabilities.get(settings)) ?? {},
		bash: {
			patterns: normalizeBashPatterns(cfgBashPatterns.get(settings)),
			allowed_env_vars: allowedEnvVars,
			allow_compound_commands: cfgBashAllowCompoundCommands.get(settings) === true,
		},
		bash_interceptor: {
			enabled: cfgBashInterceptorEnabled.get(settings) === true,
			rules: bashInterceptorRules,
		},
		tool_interceptor: {
			enabled: cfgToolInterceptorEnabled.get(settings) === true,
			rules: Array.isArray(rawToolInterceptor) ? [...rawToolInterceptor] : [],
		},
		plugins: pluginSettings,
	};
}

/** `layer` without its automatic approvals: always-ask, and no `tools.approval` allow or capability approve. */
function withoutAutomaticApprovals(layer: LayerConfigData): LayerConfigData {
	return {
		...layer,
		approval_mode: "always-ask",
		bash: {
			...layer.bash,
			patterns: layer.bash.patterns.filter(rule => rule.approval !== "allow"),
		},
		tools_approval: Object.fromEntries(
			Object.entries(layer.tools_approval).filter(([, policy]) => policy !== "allow"),
		),
		capabilities: Object.fromEntries(
			Object.entries(layer.capabilities).filter(
				([, value]) => (isRecord(value) ? value.action : value) !== "approve",
			),
		),
	};
}

/** Build the Rust `PolicyConfigSnapshot` from session settings, operator authority, plugins, and inline modules. */
export function buildPolicyConfigSnapshot(options: {
	settings: Settings | undefined;
	agentDir: string;
	cwd: string | undefined;
	pluginPolicies?: readonly ScopedPluginPolicies[];
	inlineModules?: readonly InlinePolicyModule[];
	operatorPluginError?: string;
	projectPluginError?: string;
	/** Keep restrictions and denies but drop the settings' automatic approvals from both layers. */
	withoutAutomaticApprovals?: boolean;
}): PolicyConfigSnapshot {
	const { settings, agentDir, pluginPolicies = [], inlineModules = [] } = options;
	const cwd = options.cwd || process.cwd();
	const authoritySettings = settings?.grantAuthority?.() ?? settings;

	const authorityPlugins: Record<string, unknown> = {};
	const configPlugins: Record<string, unknown> = {};
	for (const p of pluginPolicies) {
		if (p.scope === "user") {
			authorityPlugins[p.pluginName] = p.authoritySettings;
		}
		configPlugins[p.pluginName] = p.configSettings;
	}

	const authorityLayer = buildLayerConfigData(authoritySettings, cwd, authorityPlugins);
	const configLayer =
		authoritySettings === settings
			? { ...authorityLayer, plugins: configPlugins }
			: buildLayerConfigData(settings, cwd, configPlugins);
	const authority = options.withoutAutomaticApprovals ? withoutAutomaticApprovals(authorityLayer) : authorityLayer;
	const config = options.withoutAutomaticApprovals ? withoutAutomaticApprovals(configLayer) : configLayer;

	const rawPolicies = authoritySettings ? cfgPermissionsPolicies.get(authoritySettings) : [];
	const operatorPolicyPaths: string[] = [];
	let invalidPolicyEntries = 0;
	if (Array.isArray(rawPolicies)) {
		for (const entry of rawPolicies) {
			if (typeof entry === "string") {
				const trimmed = entry.trim();
				if (trimmed.length > 0) operatorPolicyPaths.push(trimmed);
			} else {
				invalidPolicyEntries += 1;
			}
		}
	} else {
		invalidPolicyEntries += 1;
	}
	const policyPathError =
		invalidPolicyEntries > 0
			? `Invalid permissions.policies configuration: ${invalidPolicyEntries} non-string ${invalidPolicyEntries === 1 ? "entry" : "entries"}`
			: undefined;
	const operatorPluginError = [options.operatorPluginError, policyPathError].filter(Boolean).join("; ") || undefined;
	const rawTimeout = authoritySettings ? cfgPermissionsExecutionTimeoutMs.get(authoritySettings) : 50;
	const executionTimeoutMs =
		typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
			? Math.min(5000, Math.max(5, Math.round(rawTimeout)))
			: 50;

	return {
		agent_dir: agentDir,
		cwd,
		home_dir: os.homedir(),
		operator_policy_paths: operatorPolicyPaths,
		plugin_policies: pluginPolicies.map(p => ({
			plugin_name: p.pluginName,
			scope: p.scope,
			...(p.pluginRoot ? { plugin_root: p.pluginRoot } : {}),
			paths: [...p.paths],
		})),
		inline_modules: [...inlineModules],
		...(operatorPluginError ? { operator_plugin_error: operatorPluginError } : {}),
		...(options.projectPluginError ? { project_plugin_error: options.projectPluginError } : {}),
		execution_timeout_ms: executionTimeoutMs,
		authority,
		config,
	};
}

/** Resolve a tool's declared tier and optional `tool_hint` (supporting string, object, or function `tool.approval`). */
export function resolveToolApprovalHint(
	tool: Pick<PromptToolSubject, "approval">,
	args: unknown,
	context?: AgentToolContext,
	query: ToolApprovalQuery = { prompts: true },
): { tier: ToolTier; hint?: ToolApprovalHint } {
	const approval = tool.approval;
	const raw: ToolApprovalDecision | undefined =
		typeof approval === "function" ? approval(args, context, query) : approval;
	if (typeof raw === "string" && TIER_VALUES.includes(raw as ToolTier)) {
		return { tier: raw as ToolTier };
	}
	if (isRecord(raw)) {
		const tier: ToolTier =
			typeof raw.tier === "string" && TIER_VALUES.includes(raw.tier as ToolTier) ? (raw.tier as ToolTier) : "exec";
		const policy =
			typeof raw.policy === "string" && POLICY_VALUES.includes(raw.policy.trim().toLowerCase() as ApprovalPolicy)
				? (raw.policy.trim().toLowerCase() as ApprovalPolicy)
				: undefined;
		const reason = typeof raw.reason === "string" && raw.reason.length > 0 ? raw.reason : undefined;
		const override = raw.override === true ? true : undefined;
		const hint: ToolApprovalHint | undefined =
			policy || reason || override
				? { ...(policy ? { policy } : {}), ...(reason ? { reason } : {}), ...(override ? { override } : {}) }
				: undefined;
		return { tier, hint };
	}
	return { tier: "exec" };
}

/** Evaluate a tool's own approval declaration against `args` and return its capability tier (default `"exec"`). */
export function resolveToolTier(
	tool: Pick<PromptToolSubject, "approval">,
	args: unknown,
	context?: AgentToolContext,
): ToolTier {
	return resolveToolApprovalHint(tool, args, context, { prompts: false }).tier;
}

/** Build `targets`, `covering_folder`, target labels, and `restriction_paths` for a tool call. */
export function buildToolTargetsAndRestrictions(
	tool: PromptToolSubject,
	args: unknown,
	cwd: string | undefined,
): {
	targets: PermissionTarget[];
	coveringFolder?: { key: string; label: string };
	targetLabel?: string;
	targetAlwaysLabel?: string;
	restrictionPaths: RestrictionPath[];
} {
	const rawTargets = approvalCacheTargets(tool, args);
	const coveringFolder = coveringFolderForTargets(rawTargets);
	const targets: PermissionTarget[] = [];
	const restrictionPaths: RestrictionPath[] = [];
	for (const key of rawTargets) {
		const treeFolder = approvalTreeSearchFolderKey(key);
		const rawPath = treeFolder ?? key;
		const canonicalPath = path.isAbsolute(rawPath) ? approvalCacheKeyForPath(rawPath) : "";
		const folderKey = coveringFolderKey(key) ?? "";
		targets.push({
			key,
			path: canonicalPath,
			folder_key: folderKey !== key ? folderKey : "",
			is_tree: treeFolder !== undefined,
			tree_folder: treeFolder ?? "",
		});
		if (canonicalPath) {
			restrictionPaths.push({
				path: canonicalPath,
				recursive: treeFolder !== undefined,
			});
		}
	}

	let targetLabel: string | undefined;
	let targetAlwaysLabel: string | undefined;
	if (rawTargets.some(target => target !== coveringFolder?.key)) {
		const allFiles = rawTargets.every(approvalTargetNamesFile);
		targetLabel = allFiles ? "Approve File" : "Approve";
		targetAlwaysLabel = allFiles ? "Always Approve File" : "Always Approve";
	}

	if (rawTargets.length === 0) {
		for (const rp of tool.approvalRestrictionPaths?.(args) ?? []) {
			if (path.isAbsolute(rp)) {
				restrictionPaths.push({ path: approvalCacheKeyForPath(rp), recursive: false });
			}
		}
		if (cwd !== undefined) {
			let workingDir = cwd;
			const requested = isRecord(args) ? args.cwd : undefined;
			if (typeof requested === "string" && requested.trim().length > 0) {
				if (!InternalUrlRouter.instance().canHandle(requested)) {
					try {
						workingDir = resolveShellDirectory(requested, cwd);
					} catch {
						// Aliased internal URLs fall back to session cwd.
					}
				}
			}
			const rawCommand = isRecord(args) && typeof args.command === "string" ? args.command : undefined;
			restrictionPaths.push(...buildBashRestrictionPaths(workingDir, rawCommand));
		}
	}

	return { targets, coveringFolder, targetLabel, targetAlwaysLabel, restrictionPaths };
}

export interface BuildToolRequestOptions {
	sessionId: string;
	channel?: string;
	tool: PromptToolSubject;
	args: unknown;
	cwd: string;
	availableTools?: readonly string[];
	providerSafetyChecks?: readonly unknown[];
	hasUI?: boolean;
	autoApprove?: boolean;
	acpBypass?: boolean;
	acpExplicitYolo?: boolean;
	basePolicy?: ApprovalPolicy;
	privateApproval?: boolean;
	projectArgs?: unknown;
	projectCommand?: string;
	context?: AgentToolContext;
	aliases?: readonly string[];
	legacyPolicyName?: string;
	shell?: string;
	toolCommands?: readonly string[];
	extraRestrictionPaths?: readonly string[];
	kind?: PermissionSubjectRequest["kind"];
	tierOverride?: ToolTier;
	toolHintOverride?: ToolApprovalHint;
}

/** Build a complete `PermissionRequest` for a tool, bash command, or prelude invocation. */
export function buildToolPermissionRequest(options: BuildToolRequestOptions): PermissionRequest {
	const { tool, args, cwd } = options;
	const isBash = options.kind === "bash" || (options.kind === undefined && tool.name === "bash");
	const delegatedBash = isBash && tool.approvalDelegatedToPermissions === true;
	const ctxSettings = options.context?.settings;
	const ctxAuthority = ctxSettings?.grantAuthority?.() ?? ctxSettings;
	const promptsActive =
		options.autoApprove !== true &&
		!(
			ctxSettings &&
			ctxAuthority &&
			cfgToolsApprovalMode.get(ctxAuthority) === "yolo" &&
			cfgToolsApprovalMode.get(ctxSettings) === "yolo"
		);
	const { tier: declaredTier, hint: declaredHint } = delegatedBash
		? { tier: "exec" as ToolTier, hint: undefined }
		: resolveToolApprovalHint(tool, args, options.context, { prompts: promptsActive });

	const { targets, coveringFolder, targetLabel, targetAlwaysLabel, restrictionPaths } =
		buildToolTargetsAndRestrictions(tool, args, cwd);
	if (options.extraRestrictionPaths && options.extraRestrictionPaths.length > 0) {
		const seen = new Set(restrictionPaths.map(rp => rp.path));
		for (const rp of options.extraRestrictionPaths) {
			if (rp && !seen.has(rp)) {
				seen.add(rp);
				restrictionPaths.push({ path: rp, recursive: false });
			}
		}
	}
	const toolCommands = options.toolCommands ?? (isBash ? tool.approvalToolCommands?.() : undefined);
	const rawCommand = isBash && isRecord(args) && typeof args.command === "string" ? args.command : undefined;
	const serviceName =
		isBash && isRecord(args) && typeof args.name === "string" && args.name.trim().length > 0
			? args.name.trim()
			: undefined;

	const subject: PermissionSubjectRequest = {
		kind: options.kind ?? (isBash ? "bash" : "tool"),
		name: tool.name,
		tier: options.tierOverride ?? declaredTier,
		...((options.legacyPolicyName ?? tool.legacyName)
			? { legacy_policy_name: options.legacyPolicyName ?? tool.legacyName }
			: {}),
		...(options.aliases?.length ? { aliases: [...options.aliases] } : {}),
		...((options.toolHintOverride ?? declaredHint) ? { tool_hint: options.toolHintOverride ?? declaredHint } : {}),
		...(rawCommand !== undefined ? { command: rawCommand } : {}),
		...(options.shell ? { shell: options.shell } : {}),
		...(serviceName ? { service_name: serviceName } : {}),
		...(toolCommands?.length ? { tool_commands: [...toolCommands] } : {}),
		...(options.basePolicy ? { base_policy: options.basePolicy } : {}),
	};

	return {
		session_id: options.sessionId || "__anonymous__",
		channel: options.channel ?? "interactive",
		subject,
		args: args ?? {},
		targets,
		...(coveringFolder ? { covering_folder: coveringFolder } : {}),
		...(targetLabel ? { target_label: targetLabel } : {}),
		...(targetAlwaysLabel ? { target_always_label: targetAlwaysLabel } : {}),
		restriction_paths: restrictionPaths,
		available_tools: options.availableTools ? [...options.availableTools] : [],
		provider_safety_checks: options.providerSafetyChecks ? [...options.providerSafetyChecks] : [],
		has_ui: options.hasUI ?? false,
		auto_approve: options.autoApprove ?? false,
		acp_bypass: options.privateApproval ? false : (options.acpBypass ?? false),
		...(options.acpExplicitYolo ? { acp_explicit_yolo: true } : {}),
		...(options.privateApproval ? { private_approval: true } : {}),
		...(options.projectArgs !== undefined ? { project_args: options.projectArgs } : {}),
		...(options.projectCommand !== undefined ? { project_command: options.projectCommand } : {}),
	};
}
