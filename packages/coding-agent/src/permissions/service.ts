import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolTier } from "@oh-my-pi/pi-agent-core";
import { NativePermissionRuntime, validateRegoPolicy } from "@oh-my-pi/pi-natives";
import { getAgentDir, logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { registerPluginCacheInvalidator } from "../discovery/helpers";
import { cfgBashAllowCompoundCommands } from "../exec/settings";
import {
	clearPluginPoliciesCache,
	discoverPluginPolicies,
	getCachedPluginPolicies,
	type PluginPolicyDiscoveryResult,
	type ScopedPluginPolicies,
} from "../extensibility/plugins/loader";
import { cfgToolsApproval, cfgToolsApprovalMode } from "../tools/settings";
import { executeJudgeChecks, type PermissionJudge } from "./judge";
import { clearLegacyApprovalCacheDb, migrateLegacyApprovalCacheIfNeeded } from "./legacy-migration";
import { approvalCacheKeyForPath } from "./prompt";
import { buildPolicyConfigSnapshot } from "./request-builder";
import { cfgPermissionsPolicies } from "./settings";
import type {
	ApprovalMode,
	BashSegmentStatus,
	GrantScope,
	InlinePolicyModule,
	PermissionDecision,
	PermissionExplainResult,
	PermissionGrantSpec,
	PermissionRequest,
	PolicyConfigSnapshot,
	PolicyScope,
} from "./types";

export interface EvaluateOptions {
	settings: Settings | undefined;
	cwd: string;
	agentDir?: string;
	judge?: PermissionJudge;
	signal?: AbortSignal;
	sanitizeText?: (text: string) => string;
	pluginPolicies?: readonly ScopedPluginPolicies[];
	pluginDiscovery?: PluginPolicyDiscoveryResult;
	approvalModeOverride?: ApprovalMode;
	/** Evaluate `settings` without their automatic approvals (see {@link executeTimeApprovalSettings}). */
	withoutAutomaticApprovals?: boolean;
}

/**
 * Settings an execute-time gate evaluates against. An omitted context inherits the session's settings whole; an
 * explicit context without settings keeps the session's restrictions and denies but none of its automatic
 * approvals: it asks in always-ask mode, with no `tools.approval` allow or capability approve.
 */
export function executeTimeApprovalSettings(
	context: { settings?: Settings } | undefined,
	sessionSettings: Settings | undefined,
): Pick<EvaluateOptions, "settings" | "withoutAutomaticApprovals"> {
	if (context?.settings) return { settings: context.settings };
	return { settings: sessionSettings, withoutAutomaticApprovals: context !== undefined };
}

/**
 * Thin TypeScript host wrapper around Rust's `NativePermissionRuntime`
 * (`crates/permissions` — `regorus` + `omp-shell` + `redb`).
 */
interface RegisteredInlinePolicy {
	token: symbol;
	module: InlinePolicyModule;
	workspaceCwd?: string;
	ownerSessionId?: string;
}

export class PermissionService {
	#runtimes = new Map<string, NativePermissionRuntime>();
	#inlineModules = new Map<symbol, RegisteredInlinePolicy>();
	#clearAllGeneration = 0;
	#authorizedBashCalls = new Map<
		string,
		{ command: string; settings: Settings | undefined; serviceName: string | undefined; tier: ToolTier }
	>();
	constructor() {
		registerPluginCacheInvalidator(() => {
			this.invalidateCache();
		});
	}

	/** Get or create the Rust `NativePermissionRuntime` for `agentDir`, running one-shot legacy migration. */
	runtimeFor(agentDir: string): NativePermissionRuntime {
		const resolved = path.resolve(agentDir);
		let rt = this.#runtimes.get(resolved);
		if (!rt) {
			rt = new NativePermissionRuntime(resolved);
			migrateLegacyApprovalCacheIfNeeded(resolved, rt);
			this.#runtimes.set(resolved, rt);
		}
		return rt;
	}

	/** Resolve the `agentDir` for an evaluation call. */
	resolveAgentDir(settings: Settings | undefined, explicitAgentDir?: string): string {
		if (explicitAgentDir) return explicitAgentDir;
		return settings?.getAgentDir?.() ?? getAgentDir();
	}

	/**
	 * Register a programmatic `.rego` policy module from an extension (`ExtensionAPI.registerPolicy`).
	 * Returns the parsed Rego package name; pass a unique `token` for owner-isolated disposal.
	 */
	registerInlinePolicy(spec: {
		id: string;
		source: string;
		scope: PolicyScope;
		workspaceCwd?: string;
		ownerSessionId?: string;
		token?: symbol;
	}): string {
		const pkg = validateRegoPolicy(spec.id, spec.source);
		const workspaceCwd =
			spec.scope === "project" && spec.workspaceCwd
				? approvalCacheKeyForPath(path.resolve(spec.workspaceCwd))
				: undefined;
		const token = spec.token ?? Symbol(spec.id);
		// Replace any prior registration with the same (scope, id, workspaceCwd, ownerSessionId) when no distinct token owns it.
		if (!spec.token) {
			for (const [existingToken, entry] of this.#inlineModules) {
				if (
					entry.module.scope === spec.scope &&
					entry.module.id === spec.id &&
					entry.workspaceCwd === workspaceCwd &&
					entry.ownerSessionId === spec.ownerSessionId
				) {
					this.#inlineModules.delete(existingToken);
				}
			}
		}
		this.#inlineModules.set(token, {
			token,
			module: { id: spec.id, source: spec.source, scope: spec.scope },
			workspaceCwd,
			ownerSessionId: spec.ownerSessionId,
		});
		this.#invalidateRuntimeSnapshots();
		return pkg;
	}

	/** Bind or update the owning logical session ID for an extension-registered inline policy token. */
	setInlinePolicyOwner(token: symbol, ownerSessionId: string | undefined): void {
		const entry = this.#inlineModules.get(token);
		if (!entry || entry.ownerSessionId === ownerSessionId) return;
		entry.ownerSessionId = ownerSessionId;
	}

	/** Remove a previously registered programmatic policy module (by token when supplied, else by id/scope). */
	unregisterInlinePolicy(id: string, scope?: PolicyScope, token?: symbol): void {
		let removed = false;
		if (token) {
			removed = this.#inlineModules.delete(token);
		} else {
			for (const [key, entry] of this.#inlineModules) {
				if (entry.module.id === id && (!scope || entry.module.scope === scope)) {
					this.#inlineModules.delete(key);
					removed = true;
				}
			}
		}
		if (removed) {
			this.#invalidateRuntimeSnapshots();
		}
	}

	/** Clear all programmatic inline policies (primarily for test isolation). */
	clearInlinePolicies(): void {
		this.#inlineModules.clear();
		this.#invalidateRuntimeSnapshots();
	}

	/** Monotonic counter incremented by `clearAllGrants()` so session-local caches (e.g. ACP) stay in sync without leaks. */
	get clearAllGeneration(): number {
		return this.#clearAllGeneration;
	}

	/**
	 * Record a `BashTool.execute` call `ExtensionToolWrapper` authorized at `tier`; `settings` are the ones its
	 * decision covered (interception, patterns, denies and prompts), so BashTool need not evaluate them again.
	 */
	markBashAuthorization(
		toolCallId: string,
		command: string,
		settings: Settings | undefined,
		serviceName: string | undefined,
		tier: ToolTier,
	): () => void {
		this.#authorizedBashCalls.set(toolCallId, { command, settings, serviceName, tier });
		return () => {
			this.#authorizedBashCalls.delete(toolCallId);
		};
	}

	/**
	 * Return the tier `ExtensionToolWrapper` authorized for this exact call; `sessionChecked` is false when its
	 * decision did not cover `settings`, so the caller must apply their own decision under that tier.
	 */
	getBashAuthorization(
		toolCallId: string,
		command: string,
		settings: Settings | undefined,
		serviceName: string | undefined,
	): { tier: ToolTier; sessionChecked: boolean } | undefined {
		const entry = this.#authorizedBashCalls.get(toolCallId);
		if (!entry || entry.command !== command || entry.serviceName !== serviceName) return undefined;
		return { tier: entry.tier, sessionChecked: entry.settings === settings };
	}

	#invalidateRuntimeSnapshots(): void {
		for (const rt of this.#runtimes.values()) {
			rt.invalidateCache();
		}
	}

	/** Invalidate cached plugin policy discovery and compiled Rust engines. */
	invalidateCache(): void {
		clearPluginPoliciesCache();
		this.#invalidateRuntimeSnapshots();
	}

	#inlineModulesForContext(cwd: string, sessionId?: string): InlinePolicyModule[] {
		if (this.#inlineModules.size === 0) return [];
		const canonCwd = approvalCacheKeyForPath(path.resolve(cwd));
		const out: InlinePolicyModule[] = [];
		for (const entry of this.#inlineModules.values()) {
			if (entry.ownerSessionId !== undefined && entry.ownerSessionId !== sessionId) {
				continue;
			}
			if (entry.module.scope === "project" && entry.workspaceCwd && entry.workspaceCwd !== canonCwd) {
				continue;
			}
			out.push(entry.module);
		}
		return out;
	}

	/** Build the `PolicyConfigSnapshot` for `options`, using their pinned or cached plugin policies. */
	#buildSnapshot(options: EvaluateOptions, cwd: string, agentDir: string, sessionId?: string): PolicyConfigSnapshot {
		const { pluginPolicies, pluginDiscovery } = options;
		const cached = pluginPolicies === undefined ? (pluginDiscovery ?? getCachedPluginPolicies(cwd)) : undefined;
		const snapshot = buildPolicyConfigSnapshot({
			settings: options.settings,
			agentDir,
			cwd,
			pluginPolicies: pluginPolicies ?? cached?.policies ?? [],
			inlineModules: this.#inlineModulesForContext(cwd, sessionId),
			operatorPluginError: cached?.operatorError,
			projectPluginError: cached?.projectError,
			withoutAutomaticApprovals: options.withoutAutomaticApprovals,
		});
		if (options.approvalModeOverride) {
			snapshot.authority.approval_mode = options.approvalModeOverride;
			snapshot.config.approval_mode = options.approvalModeOverride;
		}
		return snapshot;
	}

	/** The serialized snapshot every evaluation of `options` (sync, async and explain alike) runs against. */
	#getSerializedSnapshot(options: EvaluateOptions, agentDir: string, sessionId?: string): string {
		const cwd = options.cwd || process.cwd();
		return JSON.stringify(this.#buildSnapshot(options, cwd, agentDir, sessionId));
	}

	/** Return a fresh cached plugin discovery result synchronously, or `{ policies: [] }` when no plugin tree exists. */
	getCachedPluginDiscovery(cwd: string | undefined): PluginPolicyDiscoveryResult | undefined {
		return getCachedPluginPolicies(cwd || process.cwd());
	}

	/**
	 * Whether arbitrary custom Rego policies (configured paths, inline extension policies,
	 * policy-bearing plugins, or user/project `policies/` dirs) may govern calls in `cwd`.
	 * Speculative prefix launches disable themselves when custom policies are present because
	 * a rule inspecting the full batch cannot be safely decided on a partial prefix.
	 */
	hasCustomPolicies(settings: Settings | undefined, cwd: string | undefined, sessionId?: string): boolean {
		const resolvedCwd = cwd || process.cwd();
		const authority = settings?.grantAuthority?.() ?? settings;
		if (authority && cfgPermissionsPolicies.get(authority).length > 0) return true;
		if (this.#inlineModulesForContext(resolvedCwd, sessionId).length > 0) return true;
		const cached = getCachedPluginPolicies(resolvedCwd);
		if (!cached || cached.policies.length > 0 || cached.operatorError || cached.projectError) return true;
		const agentDir = this.resolveAgentDir(settings);
		if (directoryHasRegoFiles(path.join(agentDir, "policies"))) return true;
		if (directoryHasRegoFiles(path.join(resolvedCwd, ".omp", "policies"))) return true;
		return false;
	}

	/** Preload enabled plugin policies for `cwd`, returning the exact discovery snapshot (including any errors). */
	async loadPluginPoliciesWithStatus(cwd: string | undefined): Promise<PluginPolicyDiscoveryResult> {
		const resolvedCwd = cwd || process.cwd();
		try {
			return await discoverPluginPolicies(resolvedCwd);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			logger.warn("permissions: failed to discover plugin policies", { cwd: resolvedCwd, err: message });
			return { policies: [], operatorError: message };
		}
	}

	/** Synchronous single-crossing evaluation (for pre-emit deny short-circuits & speculation gates). */
	evaluateSync(request: PermissionRequest, options: EvaluateOptions): PermissionDecision {
		const { rt, snapshotJson } = this.#prepare(request, options);
		return JSON.parse(rt.evaluate(JSON.stringify(request), snapshotJson)) as PermissionDecision;
	}

	#prepare(
		request: PermissionRequest,
		options: EvaluateOptions,
	): { rt: NativePermissionRuntime; snapshotJson: string } {
		const agentDir = this.resolveAgentDir(options.settings, options.agentDir);
		return {
			rt: this.runtimeFor(agentDir),
			snapshotJson: this.#getSerializedSnapshot(options, agentDir, request.session_id),
		};
	}

	/** `options` pinned to the plugin discovery they evaluate against, loading it unless supplied. */
	async #withPluginDiscovery(options: EvaluateOptions): Promise<EvaluateOptions> {
		if (options.pluginPolicies || options.pluginDiscovery) return options;
		return { ...options, pluginDiscovery: await this.loadPluginPoliciesWithStatus(options.cwd) };
	}

	/** Run async LLM `judge_checks` returned by a synchronous evaluation and merge verdicts in Rust. */
	async applyJudgeChecks(
		base: PermissionDecision,
		request: PermissionRequest,
		options: EvaluateOptions,
	): Promise<PermissionDecision> {
		if (!base.judge_checks || base.judge_checks.length === 0 || base.action === "deny") {
			return base;
		}
		const verdicts = await executeJudgeChecks(base.judge_checks, options.judge, {
			signal: options.signal,
			sanitizeText: options.sanitizeText,
		});
		if (verdicts.length === 0) {
			return { ...base, judge_checks: undefined };
		}
		const agentDir = this.resolveAgentDir(options.settings, options.agentDir);
		const rt = this.runtimeFor(agentDir);
		const mergedJson = rt.applyJudgeResults(
			JSON.stringify(base),
			JSON.stringify(verdicts),
			request.provider_safety_checks.length > 0,
			request.session_id,
			request.subject.name,
			JSON.stringify(request.args ?? {}),
			request.private_approval === true,
		);
		return JSON.parse(mergedJson) as PermissionDecision;
	}

	/** Full async evaluation: loads plugin policies, evaluates in Rust, runs any `judge_checks`, and merges in Rust. */
	async evaluate(request: PermissionRequest, options: EvaluateOptions): Promise<PermissionDecision> {
		const base = this.evaluateSync(request, await this.#withPluginDiscovery(options));
		return this.applyJudgeChecks(base, request, options);
	}

	/** Explain evaluation with operator/project trace diagnostics, against the snapshot `evaluate` would use. */
	async explain(request: PermissionRequest, options: EvaluateOptions): Promise<PermissionExplainResult> {
		const { rt, snapshotJson } = this.#prepare(request, await this.#withPluginDiscovery(options));
		return JSON.parse(rt.explain(JSON.stringify(request), snapshotJson)) as PermissionExplainResult;
	}

	/** Evaluate per-clause status for compound `&&` bash approval prompt formatting. */
	evaluateBashSegments(
		command: string,
		shell: string | undefined,
		options: { settings: Settings | undefined; cwd: string; agentDir?: string },
	): BashSegmentStatus[] | null {
		const settings = options.settings;
		if (
			settings &&
			(!cfgBashAllowCompoundCommands.get(settings) || !cfgBashAllowCompoundCommands.get(settings.grantAuthority()))
		) {
			return null;
		}
		const agentDir = this.resolveAgentDir(settings, options.agentDir);
		const rt = this.runtimeFor(agentDir);
		const snapshotJson = this.#getSerializedSnapshot({ settings, cwd: options.cwd }, agentDir);
		const raw = rt.evaluateBashSegments(command, shell ?? null, snapshotJson);
		if (raw === null) return null;
		return JSON.parse(raw) as BashSegmentStatus[];
	}

	/**
	 * Whether a tool-level `allow` decision (e.g. `bash.patterns` allow) can avoid prompting
	 * for `toolName` at `tier` under the active mode and `tools.approval` settings.
	 */
	canToolAllowAvoidPrompt(
		toolName: string,
		tier: ToolTier,
		options: { settings?: Settings; autoApprove?: boolean },
	): boolean {
		if (options.autoApprove) return false;
		const settings = options.settings;
		const mode = settings ? cfgToolsApprovalMode.get(settings) : "always-ask";
		const overrides: Record<string, unknown> | undefined = settings ? cfgToolsApproval.get(settings) : undefined;
		const rawPolicy = overrides?.[toolName];
		const toolPolicy = typeof rawPolicy === "string" ? rawPolicy.trim().toLowerCase() : undefined;
		if (toolPolicy === "allow" || toolPolicy === "deny") return false;
		if (toolPolicy === "prompt") return true;
		if (mode === "yolo") return false;
		if (mode === "write") return tier === "exec";
		return tier !== "read";
	}

	/** Record one or more session or persistent (`redb`) grants. */
	recordGrants(
		sessionId: string,
		grants: readonly PermissionGrantSpec[],
		settings?: Settings,
		explicitAgentDir?: string,
	): void {
		if (grants.length === 0) return;
		const agentDir = this.resolveAgentDir(settings, explicitAgentDir);
		const rt = this.runtimeFor(agentDir);
		for (const grant of grants) {
			try {
				rt.recordGrant(sessionId, JSON.stringify(grant));
			} catch (err) {
				logger.warn("permissions: failed to record grant", {
					sessionId,
					key: grant.key,
					err: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}

	/** List active grants for `sessionId`. */
	listGrants(sessionId: string, settings?: Settings, explicitAgentDir?: string): PermissionGrantSpec[] {
		const agentDir = this.resolveAgentDir(settings, explicitAgentDir);
		const rt = this.runtimeFor(agentDir);
		return JSON.parse(rt.listGrants(sessionId)) as PermissionGrantSpec[];
	}

	/** Record a nudge key as shown in `sessionId`, scoped to operator (`"user"`) or `"project"`. */
	recordNudge(
		sessionId: string,
		nudgeKey: string,
		settings?: Settings,
		explicitAgentDir?: string,
		scope: PolicyScope = "user",
	): void {
		const agentDir = this.resolveAgentDir(settings, explicitAgentDir);
		this.runtimeFor(agentDir).recordNudge(sessionId, nudgeKey, scope);
	}

	/** Record the nudge for a Rust-evaluated decision using its trusted `issuer` layer. Returns the recorded key. */
	recordDecisionNudge(
		sessionId: string,
		decision: PermissionDecision,
		fallbackName: string,
		settings?: Settings,
		explicitAgentDir?: string,
	): string {
		const nudgeKey = decision.nudge_key ?? decision.rule_id ?? fallbackName;
		const scope: PolicyScope = decision.issuer ?? (decision.source === "project" ? "project" : "user");
		this.recordNudge(sessionId, nudgeKey, settings, explicitAgentDir, scope);
		return nudgeKey;
	}
	#forTargetRuntimes(
		settings: Settings | undefined,
		explicitAgentDir: string | undefined,
		fn: (runtime: NativePermissionRuntime) => void,
	): void {
		if (explicitAgentDir || settings) {
			fn(this.runtimeFor(this.resolveAgentDir(settings, explicitAgentDir)));
			return;
		}
		for (const rt of this.#runtimes.values()) fn(rt);
	}

	/** Reset session nudges on compaction. */
	resetNudgesOnCompaction(sessionId: string, settings?: Settings, explicitAgentDir?: string): void {
		this.#forTargetRuntimes(settings, explicitAgentDir, rt => rt.resetNudgesOnCompaction(sessionId));
	}

	/** Clear session-scoped grants and nudges for `sessionId`. */
	clearSession(sessionId: string, settings?: Settings, explicitAgentDir?: string): void {
		this.#forTargetRuntimes(settings, explicitAgentDir, rt => rt.clearSession(sessionId));
	}

	/** Revoke a single grant by `scope` and `key`, returning `true` if a grant was removed. */
	revokeGrant(
		sessionId: string,
		scope: GrantScope,
		key: string,
		settings?: Settings,
		explicitAgentDir?: string,
	): boolean {
		let removed = false;
		this.#forTargetRuntimes(settings, explicitAgentDir, rt => {
			if (rt.revokeGrant(sessionId, scope, key)) removed = true;
		});
		return removed;
	}

	/** Clear only session-scoped grants whose `key` starts with `prefix` (e.g. `"cfg:"`). */
	clearSessionGrantsByPrefix(sessionId: string, prefix: string, settings?: Settings, explicitAgentDir?: string): void {
		this.#forTargetRuntimes(settings, explicitAgentDir, rt => rt.clearSessionGrantsByPrefix(sessionId, prefix));
	}

	/** Clear all persistent (`redb`), legacy (`approval-cache.db`), and session grants (`/forget-approvals`). */
	clearAllGrants(agentDir?: string): void {
		const resolved = path.resolve(agentDir ?? getAgentDir());
		this.runtimeFor(resolved).clearAllGrants();
		clearLegacyApprovalCacheDb(resolved);
		this.#clearAllGeneration += 1;
	}
}

/** Shared singleton permissions service. */
export const permissionService = new PermissionService();

function directoryHasRegoFiles(dir: string, depth = 0): boolean {
	if (depth > 8) return true;
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT" || (err as NodeJS.ErrnoException)?.code === "ENOTDIR") {
			return false;
		}
		return true;
	}
	for (const entry of entries) {
		if (entry.isFile() && entry.name.endsWith(".rego")) return true;
		if (entry.isDirectory() && directoryHasRegoFiles(path.join(dir, entry.name), depth + 1)) return true;
		if (entry.isSymbolicLink()) return true;
	}
	return false;
}
