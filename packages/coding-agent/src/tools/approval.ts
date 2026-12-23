/**
 * Tool approval resolution.
 *
 * Approval policy is declared by each tool. This module only knows how to:
 * - normalize user `tools.approval.<tool>: allow | deny | prompt` overrides,
 * - compare a tool capability tier against the active approval mode,
 * - format the generic approval prompt body.
 */
import {
	getAgentDir,
	isRecord,
	prompt,
	relativePathWithinNormalizedRoot,
	sanitizeText,
	structuredCloneJSON,
	toError,
} from "@oh-my-pi/pi-utils";
import { AbortError, untilAborted } from "@oh-my-pi/pi-utils/abortable";
import { replaceTabs } from "../utils/text-width";
import { shortenPath, toPathList } from "../utils/render-utils";
import approvalFolderTemplate from "../prompts/tools/approval-folder.md" with { type: "text" };
import type {
	AgentTool,
	AgentToolContext,
	ToolApprovalDecision,
	ToolApprovalQuery,
	ToolTier,
} from "@oh-my-pi/pi-agent-core";
import * as os from "node:os";
import * as path from "node:path";
import type { Settings } from "../config/settings";
import type {
	ExtensionApprovalAnswer,
	ExtensionApprovalGrant,
	ExtensionApprovalPrompt,
	ExtensionUIContext,
	SourceInfo,
	ToolApprovalRequestedEvent,
	ToolApprovalResolvedEvent,
} from "../extensibility/extensions/types";
import {
	type ApprovalRecordSink,
	recordToolApprovalRequested,
	recordToolApprovalResolved,
} from "../session/tool-approval-records";

import {
	type ApprovalGrantStore,
	type ApprovalGrants,
	approvalCacheKeyForPath,
	approvalGrantKey,
} from "./approval-cache";
import { cfgToolsApproval, cfgToolsApprovalMode, cfgToolsRestrictedFolders } from "./settings";
import {
	type ApprovalCall,
	type ApprovalReview,
	type ApprovalReviewer,
	approvalPromptText,
	type ReviewableApproval,
	reviewableApproval,
} from "./approval-review";
import {
	approvalFolderListing,
	type ApprovalFolderListing,
	approvalTargetNamesFile,
	approvalTreeSearchFolderKey,
	approvalUrlWritePlacement,
} from "./approval-targets";
import { extractUriScheme } from "../internal-urls/parse";
import { InternalUrlRouter } from "../internal-urls/router";
import { isReadableUrlPath } from "./details/read";
import type { FileTouchingTool } from "./earlier-calls";
import { expandTilde, normalizePathLikeInput, resolveToCwd } from "./path-utils";
import { approvalRootCandidates } from "./search-approval-targets";

export type { ToolApproval, ToolApprovalDecision, ToolTier } from "@oh-my-pi/pi-agent-core";

export type ApprovalPolicy = "allow" | "deny" | "prompt";

/** Every approval mode: the type below and `isApprovalMode` read from one list. */
const APPROVAL_MODES = ["always-ask", "always-ask-cached", "write", "guard", "yolo"] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];

/** The slice of `AgentToolContext` that approval resolution actually reads. */
export type ApprovalContextSource = {
	autoApprove?: boolean;
	settings?: Settings;
};

export interface ResolvedExecuteTimeApproval {
	approvalMode: ApprovalMode;
	userPolicies: Record<string, unknown>;
}

type ApprovalSubject = Pick<
	AgentTool,
	"name" | "approval" | "formatApprovalDetails" | "approvalCacheTargets" | "approvalRestrictionPaths"
> &
	Partial<FileTouchingTool> & {
		readonly sourceInfo?: Pick<SourceInfo, "source">;
		/** Only built-in read-tier calls with a known local destination may skip a guard review. */
		readonly isLocalRead?: true | ((args: unknown) => boolean);
		/** All files a write may modify, including containers named through selectors. */
		writeTargets?(args: unknown): readonly string[] | undefined;
		/**
		 * Previous public name of this tool, when a rename changed how it mints.
		 * MCP tools minted before digits were kept carry their digit-stripped name
		 * here so user `deny`/`prompt` policies written against it still apply
		 * (`allow` is deliberately not inherited — see resolveApproval).
		 */
		readonly legacyName?: string;
	};

/** Whether a runtime value names a supported approval mode. */
function isApprovalMode(value: unknown): value is ApprovalMode {
	return typeof value === "string" && APPROVAL_MODES.some(mode => mode === value);
}

function asPolicyMap(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

/** A repository may neither opt into guard mode nor switch the operator out of it. */
export function approvalModeSettings(settings: Settings): Settings {
	const source = settings.getProvenance?.(cfgToolsApprovalMode);
	if (source === "project" || source === "default") {
		const operator = settings.grantAuthority();
		if (cfgToolsApprovalMode.get(settings) === "guard" || cfgToolsApprovalMode.get(operator) === "guard") {
			return operator;
		}
	}
	return settings;
}

export function configuredApprovalMode(settings: Settings): ApprovalMode {
	const value = cfgToolsApprovalMode.get(approvalModeSettings(settings));
	return isApprovalMode(value) ? value : "yolo";
}

/** In guard mode project policies can tighten, but never grant, permission. */
function reviewPolicies(settings: Settings, merged: Record<string, unknown>): Record<string, unknown> {
	const operator = asPolicyMap(cfgToolsApproval.get(settings.grantAuthority()));
	if (operator === merged) return operator;
	const policies = { ...operator };
	for (const [name, value] of Object.entries(merged)) {
		const policy = normalizePolicy(value);
		if (policy === "deny" || (policy === "prompt" && normalizePolicy(operator[name]) !== "deny")) {
			policies[name] = policy;
		}
	}
	return policies;
}

/**
 * Resolve approval mode and per-tool user policies from the execute-time
 * `AgentToolContext`.
 *
 * Missing context (or context with no settings and no `--auto-approve`) is
 * fail-closed: `always-ask` with an empty policy map — no user grant. When
 * settings are present, the configured `tools.approvalMode` is used (schema
 * default remains `yolo`). `--auto-approve` still forces `yolo`.
 *
 * Shared by `ExtensionToolWrapper.execute`, `refuseByWritePolicy`,
 * `mcpApprovalPreflight`, and eval prelude host calls so those sites cannot
 * drift. `ExtensionToolWrapper.execute` still inherits the runner's session
 * settings when the caller omits context, so a live session keeps its
 * configured (schema-default `yolo`) grant.
 */
export function resolveApprovalFromContext(context?: ApprovalContextSource | null): ResolvedExecuteTimeApproval {
	if (context?.autoApprove === true) {
		return {
			approvalMode: "yolo",
			userPolicies: context.settings ? asPolicyMap(cfgToolsApproval.get(context.settings)) : {},
		};
	}
	const settings = context?.settings;
	if (!settings) {
		return { approvalMode: "always-ask", userPolicies: {} };
	}
	const approvalMode = configuredApprovalMode(settings);
	const policies = asPolicyMap(cfgToolsApproval.get(settings));
	return {
		approvalMode,
		userPolicies: approvalMode === "guard" ? reviewPolicies(settings, policies) : policies,
	};
}

/**
 * Whether a tool-level `allow` decision can change the outcome from `prompt` to `allow`
 * for `toolName` at `tier` under the configured approval mode and user policies.
 */
export function canToolAllowAvoidPrompt(
	toolName: string,
	tier: ToolTier,
	context?: ApprovalContextSource | null,
): boolean {
	const { approvalMode, userPolicies } = resolveApprovalFromContext(context);
	const unmatched = resolvePolicy(
		{ name: toolName, approval: () => ({ tier }) },
		undefined,
		approvalMode,
		userPolicies,
		undefined,
	);
	if (unmatched.policy !== "prompt") return false;
	const matched = resolvePolicy(
		{ name: toolName, approval: () => ({ tier, policy: "allow" }) },
		undefined,
		approvalMode,
		userPolicies,
		undefined,
	);
	return matched.policy === "allow";
}

export interface ResolvedApproval {
	policy: ApprovalPolicy;
	tier: ToolTier;
	reason?: string;
	override: boolean;
	source?: "tool" | "user" | "mode" | "restriction";
	/**
	 * `tools.approval` key whose user policy decided the call: the tool's name, or its legacy name
	 * when a renamed tool inherits that policy. Kept when a restricted folder turns it into a prompt.
	 */
	policyKey?: string;
}

/**
 * Whether an extension may answer a prompt through `ctx.resolveToolApproval`: only one the user can see, and
 * never one only the host may answer, with provider safety checks or raised by a restricted folder (which no
 * approval mode bypasses either).
 */
export function extensionAnswerable(
	resolved: Pick<ResolvedApproval, "source">,
	call: { hasUI: boolean; safetyChecks: boolean },
): boolean {
	return call.hasUI && !call.safetyChecks && resolved.source !== "restriction";
}

const POLICY_VALUES: ReadonlySet<ApprovalPolicy> = new Set(["allow", "deny", "prompt"]);
const TIER_VALUES: ReadonlySet<ToolTier> = new Set(["read", "write", "exec"]);

/** Ordering of capability tiers, least to most privileged. */
export const TIER_RANK: Readonly<Record<ToolTier, number>> = {
	read: 0,
	write: 1,
	exec: 2,
};

/**
 * Fold the per-target decisions of a multi-target write tool (`edit`, `ast_edit`): the first
 * `policy: "deny"` decision wins with its reason (a read-only URL target); otherwise the highest
 * tier, starting from "read".
 */
export function strictestApproval(decisions: Iterable<ToolApprovalDecision>): ToolApprovalDecision {
	let tier: ToolTier = "read";
	for (const decision of decisions) {
		if (typeof decision !== "string" && decision.policy === "deny") return decision;
		const decisionTier = typeof decision === "string" ? decision : decision.tier;
		if (TIER_RANK[decisionTier] > TIER_RANK[tier]) tier = decisionTier;
	}
	return tier;
}

const APPROVAL_MODE_MAX_TIER: Record<ApprovalMode, ToolTier> = {
	"always-ask": "read",
	"always-ask-cached": "read",
	write: "write",
	guard: "read",
	yolo: "exec",
};

/** Cache targets a tool reports for this call, blanks dropped; empty when the tool declares none. */
function approvalCacheTargets(tool: ApprovalSubject, args: unknown): string[] {
	return (tool.approvalCacheTargets?.(args) ?? []).filter(target => typeof target === "string" && target.length > 0);
}

/**
 * The folder key whose one-level grant covers `target`: a directory key is its own folder, an
 * absolute file key its parent's. `undefined` for anything else (internal or web URLs, tree keys).
 */
function coveringFolderKey(target: string): string | undefined {
	if (!path.isAbsolute(target)) return undefined;
	if (target.endsWith("/") || target.endsWith("\\")) return target;
	const parent = path.dirname(target);
	return parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
}

/**
 * Grant keys any one of which covers `target` for a call at `capability`: grants at that tier or a
 * more privileged one, on the target itself or — for a file key — on the folder holding it. Folder
 * grants cover their own entries only, so a directory or tree key never inherits its parent's.
 */
function coveringGrantKeys(target: string, capability: ToolTier): string[] {
	const folder = coveringFolderKey(target);
	const subjects = folder === undefined || folder === target ? [target] : [target, folder];
	const tiers = (["read", "write", "exec"] as const).filter(tier => TIER_RANK[tier] >= TIER_RANK[capability]);
	return tiers.flatMap(tier => subjects.map(subject => approvalGrantKey(tier, subject)));
}

/**
 * Mode step for `always-ask-cached`, reached only when no tool or user policy decided. A call
 * whose cache targets are all granted runs; a read-tier call with no targets runs as in
 * `always-ask`; everything else prompts. Without `grants` nothing counts as remembered.
 */
function resolveCachedModeApproval(
	tool: ApprovalSubject,
	args: unknown,
	decision: Omit<ResolvedApproval, "policy">,
	grants: ApprovalGrantStore | undefined,
): ResolvedApproval {
	const base = {
		tier: decision.tier,
		override: false,
		source: "mode" as const,
	};
	const targets = approvalCacheTargets(tool, args);
	if (targets.length === 0) {
		if (decision.tier === "read") return { ...base, policy: "allow" };
		return { ...base, policy: "prompt", ...(decision.reason ? { reason: decision.reason } : {}) };
	}
	const candidates = targets.map(target => coveringGrantKeys(target, decision.tier));
	const present = grants?.present(candidates.flat());
	if (present && candidates.every(keys => keys.some(key => present.has(key)))) return { ...base, policy: "allow" };
	return { ...base, policy: "prompt", reason: decision.reason ?? "target not yet approved" };
}

/**
 * Names guard mode never writes unreviewed, at any depth below the session directory or the temp
 * directory: git's own directory (hooks, config), agent configuration directories, direnv and husky hooks,
 * and the instruction files a session loads as trusted project instructions. A write to one could switch
 * the reviewer off, put words in the user's mouth, or run code on the next routine command. Lower case;
 * compared case-insensitively.
 */
const GUARD_PROTECTED_NAMES: ReadonlySet<string> = new Set([
	".git",
	".omp",
	".pi",
	".claude",
	".codex",
	".cursor",
	".agents",
	".agent",
	".mcp.json",
	"mcp.json",
	".husky",
	".envrc",
	"agents.md",
	"claude.md",
	"gemini.md",
]);

/**
 * The files a write-tier call writes, keyed like grants, as guard mode and its reviewer place them: what the
 * tool says it touches when it can name the file behind a URL (`conflict://3` rewrites a real file), else
 * its cache targets. Empty when they are unknown.
 */
export function approvalWrittenTargets(tool: ApprovalSubject, args: unknown): readonly string[] {
	if (tool.writeTargets) return tool.writeTargets(args) ?? [];
	if (!tool.touchedFiles) return approvalCacheTargets(tool, args);
	return (tool.touchedFiles(args) ?? []).filter(target => typeof target === "string" && target.length > 0);
}

function isLocalRead(tool: ApprovalSubject, args: unknown): boolean {
	if (tool.sourceInfo && tool.sourceInfo.source !== "builtin") return false;
	const local = tool.isLocalRead;
	return local === true || (typeof local === "function" && local(args) === true);
}

/** A search without a path starts in the session directory. */
export function isLocalSearch(args: unknown): boolean {
	return isRecord(args) && isLocalReadPath(args.path ?? args.paths ?? ".");
}

export function isLocalReadPath(raw: unknown): boolean {
	if (typeof raw !== "string" && !Array.isArray(raw)) return false;
	// Cached approval deliberately omits public web targets. Inspect the paths before that filtering.
	const router = InternalUrlRouter.instance();
	for (const entry of toPathList(raw)) {
		if (typeof entry !== "string") return false;
		for (const candidate of approvalRootCandidates(entry)) {
			const target = normalizePathLikeInput(candidate);
			if (isReadableUrlPath(target)) return false;
			const scheme = extractUriScheme(router.normalize(target));
			if (scheme && scheme !== "file" && (!router.isBuiltin(scheme) || router.spec(scheme)?.backing === "remote")) {
				return false;
			}
		}
	}
	return true;
}

/**
 * Mode step for `guard`, reached only when no tool or user policy decided. A local read runs; so does a
 * write whose every target ({@link approvalWrittenTargets}) lies inside the session directory or the
 * OS temp directory, or is a URL of a sandbox-scoped scheme (`local://`), and is no protected path: one
 * that names an entry of {@link GUARD_PROTECTED_NAMES} below that directory, or lies in the agent's
 * own configuration directory. Everything else prompts, sourced `mode`: the prompt the
 * reviewer answers before a human is asked. Without `cwd` nothing counts as inside.
 */
function resolveGuardApproval(
	tool: ApprovalSubject,
	args: unknown,
	decision: Omit<ResolvedApproval, "policy">,
	restrictions: ApprovalRestrictions | undefined,
): ResolvedApproval {
	const cwd = restrictions?.cwd;
	const base = { tier: decision.tier, override: false, source: "mode" as const };
	if (decision.tier === "read" && isLocalRead(tool, args)) return { ...base, policy: "allow" };
	let reason = decision.reason;
	if (decision.tier === "write" && cwd !== undefined) {
		const targets = approvalWrittenTargets(tool, args);
		// macOS keeps `os.tmpdir()` under /var/folders, apart from the /tmp scripts write to.
		const roots = [cwd, os.tmpdir(), ...(path.sep === "/" ? ["/tmp"] : [])].map(approvalCacheKeyForPath);
		const agentDir = approvalCacheKeyForPath(restrictions?.agentDir ?? getAgentDir());
		const instructions = restrictions?.instructionFiles?.map(approvalCacheKeyForPath);
		let inside = targets.length > 0;
		for (const target of targets) {
			const placement = approvalUrlWritePlacement(target);
			if (placement === "sandbox") continue;
			const subject = approvalTreeSearchFolderKey(target) ?? target;
			if (placement === "elsewhere" || !path.isAbsolute(subject)) {
				inside = false;
				continue;
			}
			const key = approvalCacheKeyForPath(subject);
			// Names count below the root only: a checkout under `~/.cursor/worktrees/` is an ordinary workspace.
			const below = roots
				.map(root => relativePathWithinNormalizedRoot(root, key))
				.find((found): found is string => found !== null);
			if (below === undefined) {
				inside = false;
			} else if (
				isWithinFolder(agentDir, key) ||
				instructions?.includes(key) ||
				below.split(/[\\/]/).some(segment => GUARD_PROTECTED_NAMES.has(segment.toLowerCase()))
			) {
				inside = false;
				reason ??= `Protected path (agent configuration, instructions or hooks): ${sanitizeText(shortenPath(key))}`;
			}
		}
		if (inside) return { ...base, policy: "allow" };
	}
	return { ...base, policy: "prompt", ...(reason ? { reason } : {}) };
}

/**
 * The folder a directory answer would grant: the one folder whose grant covers every target.
 * `undefined` when the targets span folders or include one no folder grant covers.
 */
export function approvalFolderCandidate(
	tool: ApprovalSubject,
	args: unknown,
): { key: string; label: string } | undefined {
	let key: string | undefined;
	for (const target of approvalCacheTargets(tool, args)) {
		const folder = coveringFolderKey(target);
		if (folder === undefined || (key !== undefined && folder !== key)) return undefined;
		key = folder;
	}
	if (key === undefined) return undefined;
	// A filesystem root keeps its separator: stripping it would leave POSIX "" or drive-relative "C:".
	const label = shortenPath(path.parse(key).root === key ? key : key.replace(/[\\/]+$/, ""));
	return { key, label: sanitizeText(label) };
}

/**
 * Record the grant an approved `always-ask-cached` prompt answered, keyed by the capability the
 * call resolved to: the folder for a directory answer, else every exact target. A tree target (a
 * recursive search) also records the folder grant it includes.
 */
export function recordApprovalGrant(
	tool: ApprovalSubject,
	args: unknown,
	grants: ApprovalGrants,
	capability: ToolTier,
	answer: { grant: "folder" | "target"; always: boolean },
): void {
	const tier = answer.always ? "global" : "session";
	const folder = answer.grant === "folder" ? approvalFolderCandidate(tool, args) : undefined;
	if (folder) {
		grants.record(approvalGrantKey(capability, folder.key), tool.name, tier);
		return;
	}
	for (const target of approvalCacheTargets(tool, args)) {
		grants.record(approvalGrantKey(capability, target), tool.name, tier);
		const folderKey = approvalTreeSearchFolderKey(target);
		if (folderKey !== undefined) grants.record(approvalGrantKey(capability, folderKey), tool.name, tier);
	}
}

const DEFAULT_PROMPT_TRUNCATE_CHARS = 2000;

/** Best-effort conversion of an arbitrary user-supplied value to a policy. */
function normalizePolicy(value: unknown): ApprovalPolicy | undefined {
	if (typeof value !== "string") return undefined;
	const lowered = value.trim().toLowerCase();
	return POLICY_VALUES.has(lowered as ApprovalPolicy) ? (lowered as ApprovalPolicy) : undefined;
}

function isToolTier(value: unknown): value is ToolTier {
	return typeof value === "string" && TIER_VALUES.has(value as ToolTier);
}

function normalizeDecision(value: unknown): Omit<ResolvedApproval, "policy"> & { policy?: ApprovalPolicy } {
	if (isToolTier(value)) {
		return { tier: value, override: false };
	}

	if (value && typeof value === "object" && !Array.isArray(value)) {
		const record = value as Record<string, unknown>;
		const tier = isToolTier(record.tier) ? record.tier : "exec";
		const reason = typeof record.reason === "string" && record.reason.length > 0 ? record.reason : undefined;
		const policy = normalizePolicy(record.policy);
		return {
			tier,
			override: record.override === true,
			...(policy ? { policy } : {}),
			...(reason ? { reason } : {}),
		};
	}

	return { tier: "exec", override: false };
}

const PROMPTING_QUERY: ToolApprovalQuery = { prompts: true };
const NON_PROMPTING_QUERY: ToolApprovalQuery = { prompts: false };

function getToolDecision(
	tool: ApprovalSubject,
	args: unknown,
	query: ToolApprovalQuery,
	context?: AgentToolContext,
): Omit<ResolvedApproval, "policy"> & { policy?: ApprovalPolicy } {
	const approval = tool.approval;
	const decision: ToolApprovalDecision | undefined =
		typeof approval === "function" ? approval(args, context, query) : approval;
	return normalizeDecision(decision);
}

/**
 * Evaluate a tool's own approval declaration against `args` and return the
 * resulting capability tier, defaulting to `exec` when the tool omits an
 * approval. Unlike reading `tool.approval` directly, this runs function-valued
 * approvals — the tool-command dispatch uses it to take a mounted tool's
 * argument-dependent tier instead of falling back to `exec`.
 */
export function resolveToolTier(tool: ApprovalSubject, args: unknown, context?: AgentToolContext): ToolTier {
	return getToolDecision(tool, args, NON_PROMPTING_QUERY, context).tier;
}

function modeApprovesTier(mode: ApprovalMode, tier: ToolTier): boolean {
	return TIER_RANK[tier] <= TIER_RANK[APPROVAL_MODE_MAX_TIER[mode]];
}

/** `tools.restrictedFolders` and the session directory as one call sees them. */
export interface ApprovalRestrictions {
	/** Folders where every action needs an explicit approval, whatever the mode, policy, or grant. */
	restrictedFolders: readonly string[];
	/**
	 * Directory the call runs in: a tool that names no path is matched by it (or by its own `cwd`
	 * argument, resolved against it), relative configured folders resolve against it, and `guard`
	 * mode approves writes inside it.
	 */
	cwd?: string;
	agentDir?: string;
	instructionFiles?: readonly string[];
}

/** The restrictions `settings` configure for calls running in `cwd`; `undefined` when there is neither. */
export function approvalRestrictions(
	settings: Settings | undefined,
	cwd: string | undefined,
): ApprovalRestrictions | undefined {
	if (!settings) return undefined;
	const restrictedFolders = cfgToolsRestrictedFolders.get(settings);
	if (configuredApprovalMode(settings) === "guard") {
		const operator = cfgToolsRestrictedFolders.get(settings.grantAuthority());
		return {
			cwd,
			agentDir: settings.getAgentDir(),
			restrictedFolders: operator.length ? [...new Set([...operator, ...restrictedFolders])] : restrictedFolders,
		};
	}
	if (restrictedFolders.length === 0) return undefined;
	return cwd === undefined ? { restrictedFolders } : { restrictedFolders, cwd };
}

/**
 * Resolve approval policy for a tool call.
 *
 * Resolution order:
 *  1. Tool `approval(args)` decision, defaulting to tier "exec" when omitted.
 *  2. User per-tool override, if set and valid.
 *  3. Active mode tier comparison. In `always-ask-cached`, a call whose
 *     `approvalCacheTargets` are all granted in `grants` is allowed instead
 *     (see {@link resolveCachedModeApproval}). In `guard`, a write inside the
 *     session directory is allowed too (see {@link resolveGuardApproval}).
 *  4. A call touching a folder in `restrictions` turns any non-deny result into
 *     a per-call prompt sourced `restriction` (see {@link restrictedFolderReason}).
 *
 * In yolo mode, override-based tool prompts are ignored, and in guard mode its
 * reviewer answers them; user `tools.approval` settings remain authoritative.
 */
export function resolveApproval(
	tool: ApprovalSubject,
	args: unknown,
	mode: ApprovalMode,
	userConfig: Record<string, unknown> = {},
	grants?: ApprovalGrantStore,
	restrictions?: ApprovalRestrictions,
	context?: AgentToolContext,
): ResolvedApproval {
	const resolved = resolvePolicy(tool, args, mode, userConfig, grants, context, restrictions);
	if (resolved.policy === "deny") return resolved;
	const reason = restrictedFolderReason(tool, args, restrictions);
	if (reason === undefined) return resolved;
	// A restricted folder outranks every mode, policy, and grant. `override` keeps nested tool-command
	// dispatches asking, and a source other than `mode` makes the prompt neither session-grantable
	// nor rememberable, so every call asks again.
	return {
		policy: "prompt",
		tier: resolved.tier,
		override: true,
		source: "restriction",
		reason,
		...(resolved.policyKey ? { policyKey: resolved.policyKey } : {}),
	};
}

function resolvePolicy(
	tool: ApprovalSubject,
	args: unknown,
	mode: ApprovalMode,
	userConfig: Record<string, unknown>,
	grants: ApprovalGrantStore | undefined,
	context?: AgentToolContext,
	restrictions?: ApprovalRestrictions,
): ResolvedApproval {
	// Yolo honours only a decision's explicit `policy`; every other mode may prompt on it.
	const decision = getToolDecision(tool, args, mode === "yolo" ? NON_PROMPTING_QUERY : PROMPTING_QUERY, context);
	const userPolicy = Object.hasOwn(userConfig, tool.name) ? normalizePolicy(userConfig[tool.name]) : undefined;

	// Legacy-name fallback for renamed tools (e.g. MCP mints that gained digits).
	// Fail-closed: only `deny`/`prompt` carry over from the old key, so a
	// forgotten restrictive policy keeps protecting the renamed tool, while a
	// stale `allow` cannot mask a `deny` another user sets under the new name.
	const legacyPolicy =
		userPolicy === undefined &&
		typeof tool.legacyName === "string" &&
		tool.legacyName !== tool.name &&
		Object.hasOwn(userConfig, tool.legacyName)
			? normalizePolicy(userConfig[tool.legacyName])
			: undefined;
	const inheritedPolicy = legacyPolicy === "deny" || legacyPolicy === "prompt" ? legacyPolicy : undefined;
	const inheritedPolicyKey = inheritedPolicy !== undefined ? tool.legacyName : undefined;
	const combinedUserPolicy = userPolicy ?? inheritedPolicy;
	const combinedUserPolicyKey = userPolicy !== undefined ? tool.name : inheritedPolicyKey;

	if (decision.policy === "deny") {
		return {
			policy: "deny",
			tier: decision.tier,
			override: decision.override,
			source: "tool",
			...(decision.reason ? { reason: decision.reason } : {}),
		};
	}
	if (
		combinedUserPolicy === "deny" ||
		(mode === "guard" && combinedUserPolicy === "prompt" && decision.policy === "allow")
	) {
		return {
			policy: combinedUserPolicy,
			tier: decision.tier,
			override: decision.override,
			source: "user",
			...(combinedUserPolicyKey ? { policyKey: combinedUserPolicyKey } : {}),
		};
	}

	if (mode === "yolo") {
		if (decision.policy) {
			return {
				policy: decision.policy,
				tier: decision.tier,
				override: false,
				source: "tool",
				...(decision.reason ? { reason: decision.reason } : {}),
			};
		}
		return {
			policy: combinedUserPolicy ?? "allow",
			tier: decision.tier,
			override: false,
			source: combinedUserPolicy ? "user" : "mode",
			...(combinedUserPolicyKey ? { policyKey: combinedUserPolicyKey } : {}),
		};
	}

	if (decision.override) {
		// Guard's reviewer judges a call that a built-in safety check matched. Only an explicit policy asks a person.
		const reviewed = mode === "guard" && !decision.policy && combinedUserPolicy !== "prompt";
		return {
			policy: decision.policy === "allow" ? "allow" : "prompt",
			tier: decision.tier,
			override: !reviewed,
			source: reviewed ? "mode" : "tool",
			...(decision.reason ? { reason: decision.reason } : {}),
		};
	}

	if (decision.policy === "allow" || decision.policy === "prompt") {
		return {
			policy: decision.policy,
			tier: decision.tier,
			override: false,
			source: "tool",
			...(decision.reason ? { reason: decision.reason } : {}),
		};
	}

	if (combinedUserPolicy) {
		return {
			policy: combinedUserPolicy,
			tier: decision.tier,
			override: false,
			source: "user",
			...(combinedUserPolicyKey ? { policyKey: combinedUserPolicyKey } : {}),
		};
	}

	if (mode === "always-ask-cached") {
		return resolveCachedModeApproval(tool, args, decision, grants);
	}

	if (mode === "guard") {
		return resolveGuardApproval(tool, args, decision, restrictions);
	}

	if (modeApprovesTier(mode, decision.tier)) {
		return { policy: "allow", tier: decision.tier, override: false, source: "mode" };
	}

	return {
		policy: "prompt",
		tier: decision.tier,
		override: false,
		source: "mode",
		...(decision.reason ? { reason: decision.reason } : {}),
	};
}

/** Whether `candidate` is `root` or lies below it; both are cache keys, so equally normalized. */
function isWithinFolder(root: string, candidate: string): boolean {
	return relativePathWithinNormalizedRoot(root, candidate) !== null;
}

/**
 * Absolute filesystem paths a call touches, keyed like grants (symlinks resolved, case-folded on
 * Windows); `recursive` marks a search that reads the whole tree below its path. A call whose tool
 * reports no targets is matched by the directory it runs in — its own `cwd` argument when it names
 * one, else the session's — plus any `approvalRestrictionPaths`. Non-filesystem targets (internal
 * and web URLs) touch no folder.
 */
function restrictionSubjects(
	tool: ApprovalSubject,
	args: unknown,
	cwd: string | undefined,
): { path: string; recursive: boolean }[] {
	const targets = tool.writeTargets?.(args) ?? approvalCacheTargets(tool, args);
	if (targets.length > 0) {
		const subjects: { path: string; recursive: boolean }[] = [];
		for (const target of targets) {
			const treeFolder = approvalTreeSearchFolderKey(target);
			const subject = treeFolder ?? target;
			// Re-keyed: the path resolves symlinks and drops a directory key's trailing separator.
			if (path.isAbsolute(subject)) {
				subjects.push({ path: approvalCacheKeyForPath(subject), recursive: treeFolder !== undefined });
			}
		}
		return subjects;
	}
	const subjects = (tool.approvalRestrictionPaths?.(args) ?? [])
		.filter(target => path.isAbsolute(target))
		.map(target => ({ path: approvalCacheKeyForPath(target), recursive: false }));
	if (cwd === undefined) return subjects;
	let workingDirectory = cwd;
	const requested = isRecord(args) ? args.cwd : undefined;
	if (typeof requested === "string" && requested.trim().length > 0) {
		try {
			workingDirectory = resolveToCwd(requested, cwd);
		} catch {
			// An internal-URL working directory is no local folder; the session's still applies.
		}
	}
	subjects.push({ path: approvalCacheKeyForPath(workingDirectory), recursive: false });
	return subjects;
}

/**
 * The prompt reason for a call that touches a restricted folder, or `undefined` when it touches
 * none. A restricted folder covers itself and everything below it; a recursive search rooted above
 * one reads into it, so it is covered too. Configured folders expand `~` and resolve relative to the
 * call's working directory; they are compared like grant keys, so a symlink or a differently cased
 * Windows path names the same folder and `/a/foo` never covers `/a/foobar`.
 */
export function restrictedFolderReason(
	tool: ApprovalSubject,
	args: unknown,
	restrictions: ApprovalRestrictions | undefined,
): string | undefined {
	if (!restrictions || restrictions.restrictedFolders.length === 0) return undefined;
	const base = restrictions.cwd ?? process.cwd();
	// Compared by key, shown as configured: a Windows key is case-folded.
	const folders: { key: string; label: string }[] = [];
	for (const entry of restrictions.restrictedFolders) {
		if (typeof entry !== "string" || entry.trim().length === 0) continue;
		const label = path.resolve(base, expandTilde(entry.trim()));
		folders.push({ key: approvalCacheKeyForPath(label), label });
	}
	if (folders.length === 0) return undefined;
	for (const subject of restrictionSubjects(tool, args, restrictions.cwd)) {
		for (const { key, label } of folders) {
			if (isWithinFolder(key, subject.path) || (subject.recursive && isWithinFolder(subject.path, key))) {
				return `Restricted folder: ${sanitizeText(shortenPath(label))}`;
			}
		}
	}
	return undefined;
}

/**
 * What an "approve for this session" answer may cover for a `resolved` prompt: the subject the
 * prompt names (the tool) and a grant key that also pins the tier, so
 * approving a write never covers an exec call of the same tool. Undefined when the prompt must
 * stay per-call: only a prompt the approval mode raised is grantable, never a critical override
 * or an explicit `prompt` policy (the user's or the tool's own).
 */
export function sessionApprovalScope(
	resolved: ResolvedApproval,
	toolName: string,
): { subject: string; key: string } | undefined {
	if (resolved.policy !== "prompt" || resolved.source !== "mode") return undefined;
	return { subject: toolName, key: `${toolName}\0${resolved.tier}` };
}

/**
 * Error for a resolved deny. Distinguishes tool-owned policy from user config.
 */
export function denyError(resolved: ResolvedApproval, toolName: string): Error {
	const { source, reason, policyKey } = resolved;
	if (source === "tool") {
		return new Error(`Tool "${toolName}" is blocked by tool policy.${reason ? `\nReason: ${reason}` : ""}`);
	}
	return new Error(
		`Tool "${policyKey ?? toolName}" is blocked by user policy.\n` +
			`To allow: remove "tools.approval.${policyKey ?? toolName}: deny" from config.`,
	);
}

/**
 * Check if a tool call requires user approval.
 *
 * @throws Error if policy is 'deny'
 * @returns Object with required flag and optional reason for the prompt
 */
export function requiresApproval(
	tool: ApprovalSubject,
	args: unknown,
	mode: ApprovalMode,
	userConfig: Record<string, unknown> = {},
	context?: AgentToolContext,
): { required: boolean; reason?: string } {
	const resolved = resolveApproval(tool, args, mode, userConfig, undefined, undefined, context);
	const { policy, reason } = resolved;

	if (policy === "deny") {
		throw denyError(resolved, tool.name);
	}

	if (policy === "prompt") return { required: true, reason };
	return { required: false };
}

export function truncateForPrompt(value: string, maxChars = DEFAULT_PROMPT_TRUNCATE_CHARS): string {
	if (value.length <= maxChars) return value;
	const omitted = value.length - maxChars;
	return `${value.slice(0, maxChars)}[…${omitted}ch elided…]`;
}

function formatPayloadValue(value: unknown, indent: number): string {
	if (value === null) return "null";
	if (typeof value === "boolean" || typeof value === "number") return String(value);
	if (typeof value === "string") {
		// Display only: every line break, a lone CR included, becomes a row.
		const normalized = replaceTabs(value.replace(/\r\n?/g, "\n"));
		if (normalized.includes("\n")) {
			const padding = " ".repeat(indent);
			// Keep delimiters and commas outside the body, including in arrays.
			// JSON-escape each row so terminal controls remain visible text.
			const lines = normalized
				.split("\n")
				.map(line => `${padding}  ${sanitizeText(JSON.stringify(line).slice(1, -1))}`);
			return `"\n${lines.join("\n")}\n${padding}"`;
		}
		return sanitizeText(JSON.stringify(normalized));
	}
	if (Array.isArray(value)) {
		if (value.length === 0) return "[]";
		const items = value.map((item, index) => {
			const isLast = index === value.length - 1;
			const nextIndent = indent + 2;
			const formatted = formatPayloadValue(item, nextIndent);
			return " ".repeat(nextIndent) + formatted + (isLast ? "" : ",");
		});
		return "[\n" + items.join("\n") + "\n" + " ".repeat(indent) + "]";
	}
	if (isRecord(value)) {
		const entries = Object.entries(value);
		if (entries.length === 0) return "{}";
		const lines: string[] = ["{"];
		for (let i = 0; i < entries.length; i++) {
			const [key, entryValue] = entries[i]!;
			const isLast = i === entries.length - 1;
			const keyStr = sanitizeText(JSON.stringify(key));
			const keyIndent = " ".repeat(indent + 2);
			const formatted = formatPayloadValue(entryValue, indent + 2);
			lines.push(`${keyIndent}${keyStr}: ${formatted}${isLast ? "" : ","}`);
		}
		lines.push(" ".repeat(indent) + "}");
		return lines.join("\n");
	}
	return replaceTabs(sanitizeText(String(value)));
}

/**
 * Layout a decoded tool argument payload (MCP calls, tools without their own approval details):
 * - standard JSON layout with 2-space indentation
 * - multiline strings (manifests, scripts, policy documents) expanded into quoted blocks
 * - tabs sanitized to spaces
 */
export function formatApprovalArguments(args: unknown, options?: { showEmpty?: boolean }): string[] {
	if (args === undefined) {
		return [];
	}
	if (!options?.showEmpty && (args === null || (typeof args === "object" && Object.keys(args).length === 0))) {
		return [];
	}
	const formatted = formatPayloadValue(args, 0);
	return [`Arguments:\n${truncateForPrompt(formatted)}`];
}

/** The prompt's header rows: tool name, MCP origin, and the reason it asks. */
function approvalHeader(tool: ApprovalSubject, reason?: string): string[] {
	const lines = [`Allow tool: ${tool.name}`];

	if (tool.name.startsWith("mcp__") && tool.approval === undefined) {
		lines.push("Origin: MCP server tool");
	}

	if (reason) {
		lines.push(`Reason: ${reason}`);
	}
	return lines;
}

/**
 * The tool's own detail rows for `args` (command, path, content), blanks dropped. A tool without its
 * own formatter shows its arguments, so no prompt asks for approval without naming what it allows.
 */
function approvalDetails(tool: ApprovalSubject, args: unknown): string[] {
	const details = tool.formatApprovalDetails?.(args);
	if (details === undefined) return formatApprovalArguments(args);
	return (typeof details === "string" ? [details] : details).filter(detail => detail.length > 0);
}

/** Format the approval prompt body shown to the user: the header, then the tool's own details. */
export function formatApprovalPrompt(tool: ApprovalSubject, args: unknown, reason?: string): string {
	return [...approvalHeader(tool, reason), ...approvalDetails(tool, args)].join("\n");
}

const COMPOUND_COMMAND_COMPACT_MAX_SEGMENTS = 6;

function summarizeCompoundCommandDetails(details: readonly string[]): string {
	const segments = details.slice(1);
	if (segments.length <= COMPOUND_COMMAND_COMPACT_MAX_SEGMENTS) {
		return details.join("\n");
	}
	const firstPromptIndex = segments.findIndex(line => line.trimStart().startsWith("? "));
	const elidedLeading = firstPromptIndex >= 5 ? firstPromptIndex - 3 : 0;
	const rows: string[] = ["Command:"];
	if (elidedLeading > 0) {
		rows.push(`  ✓ … (${elidedLeading} allowed ${elidedLeading === 1 ? "segment" : "segments"})`);
	}
	const remaining = segments.slice(elidedLeading);
	const slots = COMPOUND_COMMAND_COMPACT_MAX_SEGMENTS - (elidedLeading > 0 ? 1 : 0);
	if (remaining.length <= slots) {
		rows.push(...remaining);
	} else {
		const kept = Math.max(1, slots - 1);
		const hidden = remaining.length - kept;
		rows.push(...remaining.slice(0, kept), `  … (${hidden} more ${hidden === 1 ? "segment" : "segments"})`);
	}
	return rows.join("\n");
}

/** Characters of a collapsed argument payload the compact prompt keeps before it ends in `…`. */
const APPROVAL_SUMMARY_PAYLOAD_CHARS = 160;

/**
 * The details as one row for a prompt that must stay small: each detail's first line, joined
 * by ` · `, ending in `…` when any detail has more lines. A label alone (`Code:`, its body on
 * the following lines) takes the body's first line after it; an argument payload
 * ({@link formatApprovalArguments}) is collapsed onto that row instead, so the compact prompt
 * still shows its values. Compound bash `Command:` segment rows stay on their own lines (with
 * excess leading allowed rows elided so the first prompted segment is visible on mount).
 */
function approvalSummary(details: readonly string[]): string | undefined {
	if (details.length === 0) return undefined;
	if (details[0] === "Command:" && details.length > 1) {
		return summarizeCompoundCommandDetails(details);
	}
	let omitted = false;
	const heads = details.map(detail => {
		const lines = detail.split("\n", 3);
		const head = lines[0]!.trimEnd();
		const labelOnly = head.endsWith(":") && lines.length > 1;
		const body = labelOnly ? lines[1]!.trim() : undefined;
		if (body === "{" || body === "[") {
			const payload = detail
				.slice(lines[0]!.length + 1)
				.split("\n")
				.map(line => line.trim())
				.join(" ");
			if (payload.length <= APPROVAL_SUMMARY_PAYLOAD_CHARS) return `${head} ${payload}`;
			omitted = true;
			return `${head} ${payload.slice(0, APPROVAL_SUMMARY_PAYLOAD_CHARS).trimEnd()}`;
		}
		if (lines.length > (labelOnly ? 2 : 1)) omitted = true;
		return labelOnly ? `${head} ${body}` : head;
	});
	const row = heads.join(" · ");
	return omitted ? `${row} …` : row;
}

/** Entries the full prompt lists for the folder a grant would cover; the rest are counted, not named. */
const APPROVAL_FOLDER_FULL_LISTING = 24;
/** Entries the compact prompt lists before the count takes over. */
const APPROVAL_FOLDER_COMPACT_LISTING = 4;
/** Counts one entry, one folder, one file — "1 folder", "3 files". */
const count = (n: number, singular: string, plural: string): string => `${n} ${n === 1 ? singular : plural}`;

/**
 * The prompt section naming the folder a grant would cover and listing its own entries — the whole
 * reach of a folder grant — so the prompt shows what it is about to allow before the user approves
 * it. Names come from the filesystem, so they are sanitized; a folder nothing occupies yet still
 * gets its name, with no counts. `undefined` without a folder answer.
 */
function approvalFolderPromptBlock(
	folder: string | undefined,
	listing: ApprovalFolderListing | undefined,
	limit: number,
): string | undefined {
	if (folder === undefined) return undefined;
	const entries = listing === undefined ? [] : listing.entries.slice(0, limit).map(entry => sanitizeText(entry));
	const hidden = listing === undefined ? 0 : listing.total - entries.length;
	const summary =
		listing === undefined
			? undefined
			: listing.truncated
				? `${listing.total}+ entries`
				: `${count(listing.total, "entry", "entries")} (${count(listing.folders, "folder", "folders")}, ${count(listing.files, "file", "files")})`;
	const block = prompt.render(approvalFolderTemplate, {
		folder: sanitizeText(folder),
		summary,
		entries,
		more: hidden > 0 ? count(hidden, "more", "more") : undefined,
	});
	return block.trimEnd() || undefined;
}

/**
 * The grants an `always-ask-cached` prompt offers for this call, in display order: the directory
 * around it, when it names a filesystem path, then its exact targets — unless the only target is
 * that directory itself, which the directory answer already covers.
 */
function approvalGrantChoices(
	tool: ApprovalSubject,
	args: unknown,
	folder: { key: string; label: string } | undefined,
): ExtensionApprovalGrant[] {
	const grants: ExtensionApprovalGrant[] = [];
	if (folder) {
		grants.push({
			scope: "folder",
			label: `Approve Directory: ${folder.label}`,
			alwaysLabel: `Always Approve Directory: ${folder.label}`,
		});
	}
	const targets = approvalCacheTargets(tool, args);
	if (targets.some(target => target !== folder?.key)) {
		const files = targets.every(approvalTargetNamesFile);
		grants.push({
			scope: "target",
			label: files ? "Approve File" : "Approve",
			alwaysLabel: files ? "Always Approve File" : "Always Approve",
		});
	}
	return grants;
}

/**
 * The approval prompt for a call, in both renderings: `full` for a dialog or select, and `compact`
 * with the details summarized to a row, so the composer beneath a dialog keeps its room. `appendix`
 * lines follow the prompt on both. With a `sessionSubject` it offers to approve that subject for the
 * rest of the session; with `grants`, the `always-ask-cached` grants the call can record, and the
 * prompt lists the folder a directory grant would cover. `sanitizeText` redacts both renderings
 * (named secrets), before the prompt reaches a dialog, an extension or a listing.
 */
export async function buildApprovalPrompt(
	tool: ApprovalSubject,
	args: unknown,
	options: {
		reason?: string;
		appendix?: readonly string[];
		sessionSubject?: string;
		grants?: boolean;
		sanitizeText?: (text: string) => string;
	} = {},
): Promise<ExtensionApprovalPrompt> {
	const { reason, appendix = [], sessionSubject, sanitizeText = (text: string) => text } = options;
	const header = approvalHeader(tool, reason);
	const details = approvalDetails(tool, args);
	const session = sessionSubject === undefined ? undefined : `Approve ${sessionSubject} for this session`;
	const folder = options.grants ? approvalFolderCandidate(tool, args) : undefined;
	const grants = options.grants ? approvalGrantChoices(tool, args, folder) : [];
	// A directory answer names what it covers: the folder's own entries, listed in the prompt.
	const listing = folder ? await approvalFolderListing(folder.key, APPROVAL_FOLDER_FULL_LISTING) : undefined;
	const folderBlock = approvalFolderPromptBlock(folder?.label, listing, APPROVAL_FOLDER_FULL_LISTING);
	const full = [...header, ...details, ...(folderBlock ? [folderBlock] : []), ...appendix].join("\n");
	const summary = approvalSummary(details);
	const compactBlock = approvalFolderPromptBlock(folder?.label, listing, APPROVAL_FOLDER_COMPACT_LISTING);
	const compact = [
		...header,
		...(summary ? [summary] : []),
		...(compactBlock ? [compactBlock] : []),
		...appendix,
	].join("\n");
	// A shell call's command whole, so a host can draw it as the transcript draws the call.
	const command = tool.name === "bash" && isRecord(args) ? args.command : undefined;
	return {
		full: sanitizeText(full),
		compact: sanitizeText(compact),
		...(typeof command === "string" && command !== "" ? { shellCommand: sanitizeText(command) } : {}),
		...(session ? { session } : {}),
		...(grants.length > 0 ? { grants } : {}),
	};
}

/**
 * Show `prompt` to the user: the host's approval dialog when it has one, else a select with the full
 * prompt (RPC, ACP, extension hosts). `signal` closes the prompt; `call` names the gated tool call for
 * hosts that show the prompt on it. Anything but an explicit approval the prompt offers is `deny`.
 */
export async function presentApproval(
	ui: Pick<ExtensionUIContext, "select" | "approve">,
	prompt: ExtensionApprovalPrompt,
	signal?: AbortSignal,
	call?: Pick<ApprovalRequestSubject, "toolCallId" | "parentToolCallId">,
): Promise<ExtensionApprovalAnswer> {
	const dialogOptions = {
		...(signal && { signal }),
		...(call && { toolCallId: call.toolCallId }),
		...(call?.parentToolCallId !== undefined && { parentToolCallId: call.parentToolCallId }),
	};
	if (ui.approve) return acceptedApprovalAnswer(prompt, await ui.approve(prompt, dialogOptions)) ?? "deny";
	return approvalAnswerForChoice(
		prompt,
		await ui.select(approvalPromptText(prompt), approvalChoiceLabels(prompt), { ...dialogOptions, approval: true }),
	);
}

/**
 * `answer` as `prompt` accepts it, or `undefined` when the prompt does not offer it: `session` needs the
 * prompt's session label and a grant one of its grant scopes. Shared by the dialog and extension answers.
 */
export function acceptedApprovalAnswer(
	prompt: Pick<ExtensionApprovalPrompt, "session" | "grants">,
	answer: unknown,
): ExtensionApprovalAnswer | undefined {
	if (answer === "once" || answer === "deny") return answer;
	if (answer === "session") return prompt.session ? answer : undefined;
	if (typeof answer !== "object" || answer === null || !("grant" in answer)) return undefined;
	const grant = prompt.grants?.find(candidate => candidate.scope === answer.grant);
	return grant ? { grant: grant.scope, always: "always" in answer && answer.always === true } : undefined;
}

/** Who settled an approval: `reviewer` for the session's reviewer; `extension` through `ctx.resolveToolApproval`; `local` for the host's dialog, an abort or a refusal. */
export type ApprovalAnswerer = "local" | "extension" | "reviewer";

/** The UI an approval opens on; `notify` (when present) tells the user an extension answered for them. */
export type ApprovalUI = Pick<ExtensionUIContext, "select" | "approve"> & Partial<Pick<ExtensionUIContext, "notify">>;

/** What a request reports about its call; the broker adds the `prompt`, `answerable` and the live `signal`. */
export type ApprovalRequestSubject = Omit<
	ToolApprovalRequestedEvent,
	"type" | "prompt" | "answerable" | "signal" | "source" | "tier" | "call"
> & {
	/** Eval or kernel-defined tool invocation that dispatched the call, for the journal; absent for direct calls. */
	parentToolCallId?: string;
};

export interface ApprovalRequestOptions {
	subject: ApprovalRequestSubject;
	/** Whether extensions may answer it ({@link extensionAnswerable}); otherwise it is neither listed nor answerable. */
	answerable: boolean;
	/** The call's abort signal: aborting rejects the request, closes the dialog and turns later answers away. */
	signal?: AbortSignal;
	/** Redacts named secrets in review and resolution reasons before they are shown or recorded. */
	sanitizeText?: (text: string) => string;
	/** Runs right before the host's dialog opens; not when an extension or the reviewer answered first. */
	onDialog?: () => void;
	resolved: ResolvedApproval;
	call?: ApprovalCall;
}

export type ApprovalOutcome =
	| {
			answer: ExtensionApprovalAnswer;
			by: "local" | "extension";
			review?: ApprovalReview & { decision: "ask" };
	  }
	| { answer: "once" | "deny"; by: "reviewer"; review: ApprovalReview };

/** Where a broker reports its approvals: the runner's event handlers and the session journal. */
export interface ApprovalBrokerReporting {
	hasHandlers(type: "tool_approval_requested" | "tool_approval_resolved"): boolean;
	emit(event: ToolApprovalRequestedEvent | ToolApprovalResolvedEvent): Promise<unknown>;
	/** The session journal the records go to; read per request, as the runner's session can change. */
	records(): ApprovalRecordSink;
	reviewer?(): ApprovalReviewer | undefined;
}

interface PendingReview {
	reviewer: ApprovalReviewer;
	request: ReviewableApproval;
	recordRequested(): Promise<void>;
	escalation?: ApprovalReview & { decision: "ask" };
}

interface OpenApproval {
	subject: ApprovalRequestSubject;
	prompt: ExtensionApprovalPrompt;
	resolved: ResolvedApproval;
	call?: ApprovalCall;
	signal?: AbortSignal;
	/** Settles the request with an extension's answer. */
	settle(outcome: ApprovalOutcome): void;
}

/**
 * The approvals open in one session (one per extension runner), answered by the host's dialog, an extension
 * or the session's reviewer. Every request, whoever asks, is reported the same way: `tool_approval_requested` and
 * `tool_approval_resolved` to handlers, and both records to the session journal. Each settles once, in one
 * place: the first answer wins, closes the dialog when it is not the dialog's, and turns every later answer away.
 */
export class ApprovalBroker {
	readonly #open = new Map<string, OpenApproval>();

	constructor(private readonly reporting: ApprovalBrokerReporting) {}

	/**
	 * Ask for the prompt `buildPrompt` renders. It is rendered only for a reader: the dialog on `ui`, approval
	 * handlers or the reviewer. `tool_approval_requested` handlers run first (one may answer at once), then the
	 * reviewer answers a request it may ({@link reviewableApproval}), and the dialog opens unless something
	 * answered; `tool_approval_resolved` follows only a request that was announced. Without `ui` nobody can
	 * answer the dialog: an unanswered request settles `deny`.
	 *
	 * The journal's requested record marks a call waiting on a person. It is written first, except for a
	 * request the reviewer answers, which records it once the review ends. Either way every request gets
	 * exactly one requested and one resolved record, also when the prompt throws or the call aborts.
	 *
	 * Rejects when the call is aborted, also when an answer lands in the same tick as the abort or while
	 * `tool_approval_resolved` handlers run; in that last case the answer is already recorded.
	 */
	async request(
		ui: ApprovalUI | undefined,
		buildPrompt: () => Promise<ExtensionApprovalPrompt>,
		options: ApprovalRequestOptions,
	): Promise<ApprovalOutcome> {
		const { subject, signal } = options;
		const { reporting } = this;
		const requestedHandlers = reporting.hasHandlers("tool_approval_requested");
		const resolvedHandlers = reporting.hasHandlers("tool_approval_resolved");
		if (signal?.aborted) throw new AbortError(signal);
		const reviewer = reporting.reviewer?.();
		const reviewable = reviewableApproval(options, reviewer);
		let requested: Promise<void> | undefined;
		const recordRequested = (): Promise<void> => {
			requested ??= recordToolApprovalRequested(reporting.records(), {
				approvalId: subject.approvalId,
				toolCallId: subject.toolCallId,
				...(subject.parentToolCallId !== undefined && { parentToolCallId: subject.parentToolCallId }),
				toolName: subject.toolName,
				approvalMode: subject.approvalMode,
				...(subject.reason ? { reason: subject.reason } : {}),
			});
			return requested;
		};
		if (!reviewable) await recordRequested();
		let announced = false;
		const reportResolved = async (
			approved: boolean,
			by: ApprovalAnswerer,
			rawReason?: string,
			review?: ApprovalReview,
		): Promise<void> => {
			const reason = rawReason === undefined ? undefined : (options.sanitizeText?.(rawReason) ?? rawReason);
			await recordRequested();
			await recordToolApprovalResolved(reporting.records(), {
				approvalId: subject.approvalId,
				toolCallId: subject.toolCallId,
				toolName: subject.toolName,
				approved,
				...(reason ? { reason } : {}),
				by,
				...(review ? { review } : {}),
			});
			// Handlers hear the resolution only of a request that was announced to them.
			if (!resolvedHandlers || !announced) return;
			// Handlers are awaited, but an aborted call does not wait on them: they finish in the background
			// while the call takes its abort path.
			await untilAborted(
				signal,
				reporting.emit({
					type: "tool_approval_resolved",
					sessionId: subject.sessionId,
					approvalId: subject.approvalId,
					toolCallId: subject.toolCallId,
					toolName: subject.toolName,
					approved,
					...(reason ? { reason } : {}),
					by,
					...(review ? { review: { ...review } } : {}),
				}),
			).catch(error => {
				if (!signal?.aborted) throw error;
			});
		};
		const review: PendingReview | undefined = reviewer &&
			reviewable && { reviewer, request: reviewable, recordRequested };
		let outcome: ApprovalOutcome;
		try {
			const prompt =
				ui || requestedHandlers || resolvedHandlers || reviewable
					? await untilAborted(signal, buildPrompt)
					: undefined;
			if (prompt) {
				// An abort can land between the render and here. Past this check `#settle` emits
				// `tool_approval_requested` without awaiting first, so `announced` matches what handlers saw.
				if (signal?.aborted) throw new AbortError(signal);
				announced = true;
				outcome = await this.#settle(ui, prompt, options, requestedHandlers, review);
			} else {
				// No prompt means nobody could read it: no UI and no approval handlers, so the call is refused.
				outcome = { answer: "deny", by: "local" };
			}
		} catch (error) {
			await reportResolved(
				false,
				"local",
				error instanceof Error ? error.message : "approval aborted",
				review?.escalation,
			);
			throw error;
		}
		const approved = outcome.answer !== "deny";
		// Without `ui` nobody can ever lift the limit, so it costs one call instead of the rest of the turn.
		// A session switch retires the reviewer whose limit this answers.
		if ((approved || !ui) && outcome.review?.via === "limit" && reporting.reviewer?.() === reviewer)
			reviewer?.limitLifted?.();
		const deniedBy =
			ui || outcome.by === "reviewer"
				? `denied by ${outcome.by === "local" ? "user" : outcome.by}`
				: "no interactive UI available";
		await reportResolved(approved, outcome.by, approved ? undefined : deniedBy, outcome.review);
		if (signal?.aborted) throw new AbortError(signal);
		return outcome;
	}

	async #settle(
		ui: ApprovalUI | undefined,
		prompt: ExtensionApprovalPrompt,
		options: ApprovalRequestOptions,
		requestedHandlers: boolean,
		review: PendingReview | undefined,
	): Promise<ApprovalOutcome> {
		const { subject, signal, resolved } = options;
		const answerable = options.answerable && ui !== undefined;
		const call = review?.request.call;
		const { promise, resolve, reject } = Promise.withResolvers<ApprovalOutcome>();
		const dialog = new AbortController();
		let settled = false;
		// The one settle point. An approval leaves the open set as it settles, so nothing can answer it twice.
		const finish = (outcome: ApprovalOutcome | Error): void => {
			if (settled) return;
			settled = true;
			this.#open.delete(subject.approvalId);
			signal?.removeEventListener("abort", onAbort);
			dialog.abort();
			if (outcome instanceof Error) reject(outcome);
			else
				resolve(
					review?.escalation && outcome.by !== "reviewer" ? { ...outcome, review: review.escalation } : outcome,
				);
		};
		const onAbort = () => finish(new AbortError(signal!));
		signal?.addEventListener("abort", onAbort, { once: true });
		if (answerable) {
			this.#open.set(subject.approvalId, {
				subject: { ...subject },
				prompt,
				resolved,
				call,
				signal,
				settle: outcome => {
					finish(outcome);
					ui.notify?.(`Approval for ${subject.toolName} answered by extension`, "info");
				},
			});
		}
		void (async () => {
			// `tool_approval_requested` releases on the call's signal: a handler awaiting remote work never holds
			// an aborted call. Handlers get their own copy of the prompt: editing it (to redact, say) changes
			// neither what the host shows nor which answers it accepts.
			if (requestedHandlers) {
				await this.reporting.emit(openEvent({ subject, prompt, signal, resolved, call }, answerable));
			}
			if (settled) return;
			let shown = prompt;
			if (review) {
				const { reviewer, request } = review;
				// A session switch can retire the reviewer while handlers run or while it prepares its answer.
				const commit =
					this.reporting.reviewer?.() === reviewer
						? await reviewer.prepare(structuredCloneJSON(request), structuredClone(prompt), dialog.signal)
						: undefined;
				if (settled) return;
				if (commit && this.reporting.reviewer?.() === reviewer) {
					const result = commit();
					const reason = sanitizeText(options.sanitizeText?.(result.reason) ?? result.reason)
						.replace(/\s+/g, " ")
						.trim();
					const report = { ...result, reason };
					if (report.decision !== "ask") {
						return finish({
							answer: report.decision === "allow" ? "once" : "deny",
							by: "reviewer",
							review: report,
						});
					}
					review.escalation = report;
					shown = { ...prompt, review: report.reason };
					const open = this.#open.get(subject.approvalId);
					if (open) open.prompt = shown;
				}
				await review.recordRequested();
				if (settled) return;
			}
			if (!ui) return finish({ answer: "deny", by: "local" });
			options.onDialog?.();
			// After another answer or an abort the dialog closes and returns too; that settles nothing.
			finish({ answer: await presentApproval(ui, shown, dialog.signal, subject), by: "local" });
		})().catch(error => finish(toError(error)));
		const outcome = await promise;
		if (signal?.aborted) throw new AbortError(signal);
		return outcome;
	}

	/** Answer an open approval as its dialog would ({@link acceptedApprovalAnswer}); false when it is not open or the prompt does not offer `answer`. */
	resolve(approvalId: string, answer: unknown): boolean {
		const open = this.#open.get(approvalId);
		if (!open) return false;
		const accepted = acceptedApprovalAnswer(open.prompt, answer);
		if (accepted === undefined) return false;
		open.settle({ answer: accepted, by: "extension" });
		return true;
	}

	/** The approvals extensions may still answer, oldest first, each with its live `signal`. */
	list(): ToolApprovalRequestedEvent[] {
		return Array.from(this.#open.values(), open => openEvent(open, true));
	}
}

function openEvent(open: Omit<OpenApproval, "settle">, answerable: boolean): ToolApprovalRequestedEvent {
	const {
		subject: { parentToolCallId: _parent, ...subject },
		prompt,
		signal,
		resolved,
		call,
	} = open;
	return {
		type: "tool_approval_requested",
		...subject,
		...(resolved.source && { source: resolved.source }),
		tier: resolved.tier,
		...(call && { call: structuredCloneJSON(call) }),
		prompt: structuredClone(prompt),
		answerable,
		...(signal ? { signal } : {}),
	};
}

/**
 * Ask the user to approve a call: {@link buildApprovalPrompt} shown on `ui`. With a `broker` the approval is
 * reported to extensions and the journal and may be answered by an extension or the session's reviewer;
 * `broker: null` opts out explicitly and shows the dialog alone (`deny` without `ui`).
 */
export async function requestApproval(
	ui: ApprovalUI | undefined,
	tool: ApprovalSubject,
	args: unknown,
	options: {
		reason?: string;
		appendix?: readonly string[];
		sessionSubject?: string;
		grants?: boolean;
		sanitizeText?: (text: string) => string;
		signal?: AbortSignal;
		broker:
			| ({ broker: ApprovalBroker } & Pick<ApprovalRequestOptions, "subject" | "answerable" | "resolved" | "call">)
			| null;
	},
): Promise<ApprovalOutcome> {
	const { broker, signal, sanitizeText } = options;
	if (!broker) {
		const answer = ui ? await presentApproval(ui, await buildApprovalPrompt(tool, args, options), signal) : "deny";
		return { answer, by: "local" };
	}
	return broker.broker.request(ui, () => buildApprovalPrompt(tool, args, options), {
		subject: broker.subject,
		answerable: broker.answerable,
		resolved: broker.resolved,
		...(broker.call ? { call: broker.call } : {}),
		...(signal ? { signal } : {}),
		...(sanitizeText ? { sanitizeText } : {}),
	});
}

/** The approve-this-call-only label: "Approve", or "Approve Once" beside grants that remember more. */
export function approvalOnceLabel(prompt: Pick<ExtensionApprovalPrompt, "grants">): string {
	return prompt.grants?.length ? "Approve Once" : "Approve";
}

/**
 * An approval prompt's choices as select-menu labels, for hosts without an approval dialog (RPC,
 * ACP, collab guests): each grant for this session, each grant across sessions, this call only,
 * the session answer when offered, and Deny.
 */
export function approvalChoiceLabels(prompt: Pick<ExtensionApprovalPrompt, "session" | "grants">): string[] {
	const grants = prompt.grants ?? [];
	return [
		...grants.map(grant => grant.label),
		...grants.map(grant => grant.alwaysLabel),
		approvalOnceLabel(prompt),
		...(prompt.session ? [prompt.session] : []),
		"Deny",
	];
}

/** The answer a label from {@link approvalChoiceLabels} stands for; anything else denies. */
export function approvalAnswerForChoice(
	prompt: Pick<ExtensionApprovalPrompt, "session" | "grants">,
	choice: string | undefined,
): ExtensionApprovalAnswer {
	if (choice === undefined) return "deny";
	if (choice === approvalOnceLabel(prompt)) return "once";
	if (prompt.session && choice === prompt.session) return "session";
	for (const grant of prompt.grants ?? []) {
		if (choice === grant.label) return { grant: grant.scope, always: false };
		if (choice === grant.alwaysLabel) return { grant: grant.scope, always: true };
	}
	return "deny";
}
