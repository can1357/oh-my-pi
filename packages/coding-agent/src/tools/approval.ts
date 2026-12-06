/**
 * Tool approval resolution.
 *
 * Approval policy is declared by each tool. This module only knows how to:
 * - normalize user `tools.approval.<tool>: allow | deny | prompt` overrides,
 * - compare a tool capability tier against the active approval mode,
 * - format the generic approval prompt body.
 */
import {
	isRecord,
	prompt,
	relativePathWithinNormalizedRoot,
	sanitizeText,
	toError,
	isUnresolvableEquivalentPath,
	unresolvableCauseOf,
	type UnresolvableEquivalentPath,
} from "@oh-my-pi/pi-utils";
import { AbortError, untilAborted } from "@oh-my-pi/pi-utils/abortable";
import { replaceTabs } from "../utils/text-width";
import { shortenPath } from "../utils/render-utils";
import approvalFolderTemplate from "../prompts/tools/approval-folder.md" with { type: "text" };
import type {
	AgentTool,
	AgentToolContext,
	ToolApprovalDecision,
	ToolApprovalQuery,
	ToolTier,
} from "@oh-my-pi/pi-agent-core";
import * as path from "node:path";
import type { Settings } from "../config/settings";
import type {
	ExtensionApprovalAnswer,
	ExtensionApprovalGrant,
	ExtensionApprovalPrompt,
	ExtensionUIContext,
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
	isRememberableApprovalPath,
} from "./approval-cache";
import { cfgToolsApproval, cfgToolsApprovalMode, cfgToolsRestrictedFolders } from "./settings";
import {
	approvalFolderListing,
	type ApprovalFolderListing,
	approvalTargetNamesFile,
	approvalTreeSearchFolderKey,
} from "./approval-targets";
import { expandTilde, resolveToCwd } from "./path-utils";

export type { ToolApproval, ToolApprovalDecision, ToolTier } from "@oh-my-pi/pi-agent-core";

export type ApprovalPolicy = "allow" | "deny" | "prompt";

/** Every approval mode: the type below and `isApprovalMode` read from one list. */
const APPROVAL_MODES = ["always-ask", "always-ask-cached", "write", "yolo"] as const;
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
> & {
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
	const configured: unknown = cfgToolsApprovalMode.get(settings);
	return {
		approvalMode: isApprovalMode(configured) ? configured : "yolo",
		userPolicies: asPolicyMap(cfgToolsApproval.get(settings)),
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
	yolo: "exec",
};

/** A reported cache target: a grant key, or a path whose destination cannot be judged. */
type ReportedApprovalTarget = string | UnresolvableEquivalentPath;

/**
 * Cache targets a tool reports for this call, blanks dropped; empty when the tool declares none.
 *
 * `rememberable` drops targets with no physical destination. Those stay eligible for a per-call
 * prompt (see {@link restrictionSubjects}) but must not be offered, looked up, or recorded as a
 * grant: two different symlink cycles would otherwise approve each other through one shared key.
 * An unresolved target is kept as its object. Its text contains `..` and is never used as a key.
 */
function reportedApprovalTargets(tool: ApprovalSubject, args: unknown): ReportedApprovalTarget[] {
	const targets: ReportedApprovalTarget[] = [];
	for (const target of tool.approvalCacheTargets?.(args) ?? []) {
		if (typeof target === "string") {
			if (target.length > 0) targets.push(target);
			continue;
		}
		if (isUnresolvableEquivalentPath(target)) targets.push(target);
	}
	return targets;
}

/** Grant keys among the reported targets. Unresolved paths are excluded. */
function approvalCacheTargets(tool: ApprovalSubject, args: unknown): string[] {
	return reportedApprovalTargets(tool, args).filter(isRememberableApprovalPath);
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
	const reported = reportedApprovalTargets(tool, args);
	const targets = reported.filter(isRememberableApprovalPath);
	// An unresolved target is never covered by a remembered grant, including one recorded for a
	// different unresolved target of the same capability. It prompts on its own every time.
	if (targets.length !== reported.length) {
		return { ...base, policy: "prompt", reason: decision.reason ?? "target path cannot be resolved" };
	}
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
 * The folder a directory answer would grant: the one folder whose grant covers every target.
 * `undefined` when the targets span folders or include one no folder grant covers.
 */
export function approvalFolderCandidate(
	tool: ApprovalSubject,
	args: unknown,
): { key: string; label: string } | undefined {
	const reported = reportedApprovalTargets(tool, args);
	// A call that touches an unresolved path has no folder a directory answer could grant.
	if (reported.some(target => !isRememberableApprovalPath(target))) return undefined;
	let key: string | undefined;
	for (const target of reported) {
		if (!isRememberableApprovalPath(target)) return undefined;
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
	// Unresolved targets are left out: recording one would let a later unresolved target of the same
	// capability reuse it, including after the call that was approved fails before it writes anything.
	for (const target of approvalCacheTargets(tool, args)) {
		grants.record(approvalGrantKey(capability, target), tool.name, tier);
		const folderKey = approvalTreeSearchFolderKey(target);
		if (folderKey !== undefined && isRememberableApprovalPath(folderKey)) {
			grants.record(approvalGrantKey(capability, folderKey), tool.name, tier);
		}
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

/** `tools.restrictedFolders` as one call sees it. */
export interface ApprovalRestrictions {
	/** Folders where every action needs an explicit approval, whatever the mode, policy, or grant. */
	restrictedFolders: readonly string[];
	/**
	 * Directory the call runs in: a tool that names no path is matched by it (or by its own `cwd`
	 * argument, resolved against it), and relative configured folders resolve against it.
	 */
	cwd?: string;
}

/** The restrictions `settings` configure for calls running in `cwd`; `undefined` when none are. */
export function approvalRestrictions(
	settings: Settings | undefined,
	cwd: string | undefined,
): ApprovalRestrictions | undefined {
	if (!settings) return undefined;
	const restrictedFolders = cfgToolsRestrictedFolders.get(settings);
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
 *     (see {@link resolveCachedModeApproval}).
 *  4. A call touching a folder in `restrictions` turns any non-deny result into
 *     a per-call prompt sourced `restriction` (see {@link restrictedFolderReason}).
 *
 * In yolo mode, override-based tool prompts are ignored; user `tools.approval`
 * settings remain authoritative.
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
	const resolved = resolvePolicy(tool, args, mode, userConfig, grants, context);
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
	if (combinedUserPolicy === "deny") {
		return {
			policy: "deny",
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
		return {
			policy: decision.policy === "allow" ? "allow" : "prompt",
			tier: decision.tier,
			override: true,
			source: "tool",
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
): { path: string | UnresolvableEquivalentPath; recursive: boolean }[] {
	const targets = reportedApprovalTargets(tool, args);
	if (targets.length > 0) {
		const subjects: { path: string | UnresolvableEquivalentPath; recursive: boolean }[] = [];
		for (const target of targets) {
			if (!isRememberableApprovalPath(target)) {
				subjects.push({ path: target, recursive: false });
				continue;
			}
			const treeFolder = approvalTreeSearchFolderKey(target);
			const subject = treeFolder ?? target;
			// Re-keyed: the path resolves symlinks and drops a directory key's trailing separator. A target
			// that could not be resolved is already its own value; resolving it again would read the sentinel's
			// leading `..` as a real path and turn it into something that matches no folder.
			if (isUnresolvableEquivalentPath(subject)) {
				subjects.push({ path: subject, recursive: false });
			} else if (path.isAbsolute(subject)) {
				const keyed = approvalCacheKeyForPath(subject);
				subjects.push({ path: keyed, recursive: treeFolder !== undefined && isRememberableApprovalPath(keyed) });
			}
		}
		return subjects;
	}
	const subjects: { path: string | UnresolvableEquivalentPath; recursive: boolean }[] = (
		tool.approvalRestrictionPaths?.(args) ?? []
	)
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

/** Prompt text for a target whose destination cannot be judged. Only a detected cycle is called one. */
function unresolvableRestrictionReason(value: UnresolvableEquivalentPath | string): string {
	// A sentinel can be its text rather than the object, and the text has no `cause` field. The cause
	// comes from the marker, so a stringified cycle is still described as one and nothing else is.
	const cause = unresolvableCauseOf(value);
	if (cause === "cycle") return "Restricted folder: the target path cannot be resolved (symlink cycle)";
	return "Restricted folder: the target path cannot be resolved";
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
		const key = approvalCacheKeyForPath(label);
		// A restricted folder that itself cannot be resolved still prompts: skipping it would read as
		// "outside every restricted folder".
		if (!isRememberableApprovalPath(key)) return unresolvableRestrictionReason(key);
		folders.push({ key, label });
	}
	if (folders.length === 0) return undefined;
	for (const subject of restrictionSubjects(tool, args, restrictions.cwd)) {
		// A path with no physical destination cannot be judged against the folders. Matching nothing
		// would otherwise read as "outside all of them" and let yolo allow the call, so it prompts.
		// Only a cycle the resolver actually established is described as one.
		if (isUnresolvableEquivalentPath(subject.path)) return unresolvableRestrictionReason(subject.path);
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
 * Layout a decoded tool-command or MCP argument payload:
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

/** The tool's own detail rows for `args` (command, path, content), blanks dropped. */
function approvalDetails(tool: ApprovalSubject, args: unknown): string[] {
	const details = tool.formatApprovalDetails?.(args);
	if (details !== undefined) {
		return (typeof details === "string" ? [details] : details).filter(detail => detail.length > 0);
	}
	if (tool.name.startsWith("mcp__")) {
		return formatApprovalArguments(args);
	}
	return [];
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

/**
 * The details as one row for a prompt that must stay small: each detail's first line, joined
 * by ` · `, ending in `…` when any detail has more lines. A label alone (`Code:`, its body on
 * the following lines) takes the body's first line after it. Compound bash `Command:` segment
 * rows stay on their own lines (with excess leading allowed rows elided so the first prompted
 * segment is visible on mount).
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
		if (lines.length > (labelOnly ? 2 : 1)) omitted = true;
		return labelOnly ? `${head} ${lines[1]!.trim()}` : head;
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
	return {
		full: sanitizeText(full),
		compact: sanitizeText(compact),
		...(session ? { session } : {}),
		...(grants.length > 0 ? { grants } : {}),
	};
}

/**
 * Show `prompt` to the user: the host's approval dialog when it has one, else a select with the full
 * prompt (RPC, ACP, extension hosts). `signal` closes the prompt. Anything but an explicit approval
 * the prompt offers is `deny`.
 */
export async function presentApproval(
	ui: Pick<ExtensionUIContext, "select" | "approve">,
	prompt: ExtensionApprovalPrompt,
	signal?: AbortSignal,
): Promise<ExtensionApprovalAnswer> {
	const dialogOptions = signal ? { signal } : undefined;
	if (ui.approve) return acceptedApprovalAnswer(prompt, await ui.approve(prompt, dialogOptions)) ?? "deny";
	return approvalAnswerForChoice(prompt, await ui.select(prompt.full, approvalChoiceLabels(prompt), dialogOptions));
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

/** Who settled an approval: `extension` through `ctx.resolveToolApproval`; `local` for the host's dialog, an abort or a refusal. */
export type ApprovalAnswerer = "local" | "extension";

/** The UI an approval opens on; `notify` (when present) tells the user an extension answered for them. */
export type ApprovalUI = Pick<ExtensionUIContext, "select" | "approve"> & Partial<Pick<ExtensionUIContext, "notify">>;

/** What a request reports about its call; the broker adds the `prompt`, `answerable` and the live `signal`. */
export type ApprovalRequestSubject = Omit<ToolApprovalRequestedEvent, "type" | "prompt" | "answerable" | "signal"> & {
	/** Eval or kernel-defined tool invocation that dispatched the call, for the journal; absent for direct calls. */
	parentToolCallId?: string;
};

export interface ApprovalRequestOptions {
	subject: ApprovalRequestSubject;
	/** Whether extensions may answer it ({@link extensionAnswerable}); otherwise it is neither listed nor answerable. */
	answerable: boolean;
	/** The call's abort signal: aborting rejects the request, closes the dialog and turns later answers away. */
	signal?: AbortSignal;
	/** Redacts a resolution reason (an error message can quote a named secret) before it is reported. */
	sanitizeText?: (text: string) => string;
	/** Runs right before the host's dialog opens; not when an extension answered first. */
	onDialog?: () => void;
}

export interface ApprovalOutcome {
	answer: ExtensionApprovalAnswer;
	by: ApprovalAnswerer;
}

/** Where a broker reports its approvals: the runner's event handlers and the session journal. */
export interface ApprovalBrokerReporting {
	hasHandlers(type: "tool_approval_requested" | "tool_approval_resolved"): boolean;
	emit(event: ToolApprovalRequestedEvent | ToolApprovalResolvedEvent): Promise<unknown>;
	/** The session journal the records go to; read per request, as the runner's session can change. */
	records(): ApprovalRecordSink;
}

interface OpenApproval {
	subject: ApprovalRequestSubject;
	prompt: ExtensionApprovalPrompt;
	signal?: AbortSignal;
	/** Settles the request with an extension's answer. */
	settle(outcome: ApprovalOutcome): void;
}

/**
 * The approvals open in one session (one per extension runner), answered by the host's dialog or by an
 * extension. Every request, whoever asks, is reported the same way: `tool_approval_requested` and
 * `tool_approval_resolved` to handlers, and both records to the session journal. Each settles once, in one
 * place: the first answer wins, closes the dialog when it is not the dialog's, and turns every later answer away.
 */
export class ApprovalBroker {
	readonly #open = new Map<string, OpenApproval>();

	constructor(private readonly reporting: ApprovalBrokerReporting) {}

	/**
	 * Ask for the prompt `buildPrompt` renders. It is rendered only for a reader, the dialog on `ui` or approval
	 * handlers. The journal's requested record is written first, so every request gets exactly one resolved
	 * record, also when the prompt throws or the call aborts while it renders. Then `tool_approval_requested`
	 * handlers run (one may answer at once), and the dialog opens unless something answered; `tool_approval_resolved`
	 * follows only a request that was announced. Without `ui` nobody but an extension could answer, and none may:
	 * the request settles `deny`. Rejects when the call is aborted, also when an answer lands in the same tick as
	 * the abort or while `tool_approval_resolved` handlers run; in that last case the answer is already recorded.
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
		await recordToolApprovalRequested(reporting.records(), {
			toolCallId: subject.toolCallId,
			...(subject.parentToolCallId !== undefined && { parentToolCallId: subject.parentToolCallId }),
			toolName: subject.toolName,
			approvalMode: subject.approvalMode,
			...(subject.reason ? { reason: subject.reason } : {}),
		});
		let announced = false;
		const reportResolved = async (approved: boolean, by: ApprovalAnswerer, rawReason?: string): Promise<void> => {
			const reason = rawReason === undefined ? undefined : (options.sanitizeText?.(rawReason) ?? rawReason);
			await recordToolApprovalResolved(reporting.records(), {
				toolCallId: subject.toolCallId,
				toolName: subject.toolName,
				approved,
				...(reason ? { reason } : {}),
				by,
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
				}),
			).catch(error => {
				if (!signal?.aborted) throw error;
			});
		};
		let outcome: ApprovalOutcome;
		try {
			const prompt =
				ui || requestedHandlers || resolvedHandlers ? await untilAborted(signal, buildPrompt) : undefined;
			if (prompt) {
				// An abort can land between the render and here. Past this check `#settle` emits
				// `tool_approval_requested` without awaiting first, so `announced` matches what handlers saw.
				if (signal?.aborted) throw new AbortError(signal);
				announced = true;
				outcome = await this.#settle(ui, prompt, options, requestedHandlers);
			} else {
				// No prompt means nobody could read it: no UI and no approval handlers, so the call is refused.
				outcome = { answer: "deny", by: "local" };
			}
		} catch (error) {
			await reportResolved(false, "local", error instanceof Error ? error.message : "approval aborted");
			throw error;
		}
		const approved = outcome.answer !== "deny";
		const deniedBy = !ui
			? "no interactive UI available"
			: `denied by ${outcome.by === "extension" ? "extension" : "user"}`;
		await reportResolved(approved, outcome.by, approved ? undefined : deniedBy);
		if (signal?.aborted) throw new AbortError(signal);
		return outcome;
	}

	async #settle(
		ui: ApprovalUI | undefined,
		prompt: ExtensionApprovalPrompt,
		options: ApprovalRequestOptions,
		requestedHandlers: boolean,
	): Promise<ApprovalOutcome> {
		const { subject, signal } = options;
		const answerable = options.answerable && ui !== undefined;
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
			else resolve(outcome);
		};
		const onAbort = () => finish(new AbortError(signal!));
		signal?.addEventListener("abort", onAbort, { once: true });
		if (answerable) {
			this.#open.set(subject.approvalId, {
				subject: { ...subject },
				prompt,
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
			if (requestedHandlers) await this.reporting.emit(openEvent(subject, prompt, answerable, signal));
			if (settled) return;
			if (!ui) return finish({ answer: "deny", by: "local" });
			options.onDialog?.();
			// After an extension's answer or an abort the dialog closes and returns too; that settles nothing.
			finish({ answer: await presentApproval(ui, prompt, dialog.signal), by: "local" });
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
		return Array.from(this.#open.values(), open => openEvent(open.subject, open.prompt, true, open.signal));
	}
}

function openEvent(
	{ parentToolCallId: _parent, ...subject }: ApprovalRequestSubject,
	prompt: ExtensionApprovalPrompt,
	answerable: boolean,
	signal: AbortSignal | undefined,
): ToolApprovalRequestedEvent {
	return {
		type: "tool_approval_requested",
		...subject,
		prompt: structuredClone(prompt),
		answerable,
		...(signal ? { signal } : {}),
	};
}

/**
 * Ask the user to approve a call: {@link buildApprovalPrompt} shown on `ui`. With a `broker` the approval is
 * reported to extensions and the journal and may be answered by an extension; `broker: null` opts out
 * explicitly and shows the dialog alone (`deny` without `ui`).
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
		broker: ({ broker: ApprovalBroker } & Pick<ApprovalRequestOptions, "subject" | "answerable">) | null;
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
