/**
 * Tool approval resolution.
 *
 * Approval policy is declared by each tool. This module only knows how to:
 * - normalize user `tools.approval.<tool>: allow | deny | prompt` overrides,
 * - compare a tool capability tier against the active approval mode,
 * - format the generic approval prompt body.
 */
import { isRecord, relativePathWithinNormalizedRoot, sanitizeText, toError } from "@oh-my-pi/pi-utils";
import { AbortError, untilAborted } from "@oh-my-pi/pi-utils/abortable";
import { shortenPath } from "../utils/render-utils";
import type {
	AgentTool,
	AgentToolContext,
	ToolApprovalDecision,
	ToolApprovalQuery,
	ToolTier,
} from "@oh-my-pi/pi-agent-core";
import * as path from "node:path";
import type { Settings } from "../config/settings";
import {
	type ExtensionApprovalAnswer,
	type ExtensionApprovalOption,
	type ExtensionApprovalPrompt,
	type ExtensionUIContext,
	isApprovedAnswer,
	type ToolApprovalRequestedEvent,
	type ToolApprovalResolvedEvent,
} from "../extensibility/extensions/types";
import {
	type ApprovalRecordSink,
	recordToolApprovalRequested,
	recordToolApprovalResolved,
} from "../session/tool-approval-records";

import {
	type ApprovalMode,
	type ApprovalPolicy,
	TIER_RANK,
	approvalAnswerForChoice,
	approvalCacheKeyForPath,
	approvalCacheTargets,
	approvalChoiceLabels,
	approvalFolderCandidate,
	approvalGrantKey,
	approvalTargetNamesFile,
	approvalTreeSearchFolderKey,
	buildToolApprovalPromptText,
	coveringFolderKey,
} from "../permissions";
import type { ApprovalGrantStore, ApprovalGrants } from "./approval-cache";
import { cfgToolsApproval, cfgToolsApprovalMode, cfgToolsRestrictedFolders } from "./settings";
import { expandTilde, resolveToCwd } from "./path-utils";

const APPROVAL_MODES = ["always-ask", "always-ask-cached", "write", "yolo"] as const;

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

const APPROVAL_MODE_MAX_TIER: Record<ApprovalMode, ToolTier> = {
	"always-ask": "read",
	"always-ask-cached": "read",
	write: "write",
	yolo: "exec",
};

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
): { path: string; recursive: boolean }[] {
	const targets = approvalCacheTargets(tool, args);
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

function approvalGrantChoices(
	tool: ApprovalSubject,
	args: unknown,
	folder: { key: string; label: string } | undefined,
): ExtensionApprovalOption[] {
	const options: ExtensionApprovalOption[] = [];
	if (folder) {
		options.push({
			id: "folder",
			label: `Approve Directory: ${folder.label}`,
			alwaysLabel: `Always Approve Directory: ${folder.label}`,
		});
	}
	const targets = approvalCacheTargets(tool, args);
	if (targets.some(target => target !== folder?.key)) {
		const files = targets.every(approvalTargetNamesFile);
		options.push({
			id: "target",
			label: files ? "Approve File" : "Approve",
			alwaysLabel: files ? "Always Approve File" : "Always Approve",
		});
	}
	return options;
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
	const folder = options.grants ? approvalFolderCandidate(tool, args) : undefined;
	const promptOptions: ExtensionApprovalOption[] = [
		...(options.grants ? approvalGrantChoices(tool, args, folder) : []),
		...(sessionSubject !== undefined ? [{ id: "session", label: `Approve ${sessionSubject} for this session` }] : []),
	];
	const { full, compact } = await buildToolApprovalPromptText(tool, args, { reason, appendix, folder });
	return {
		full: sanitizeText(full),
		compact: sanitizeText(compact),
		...(promptOptions.length > 0 ? { options: promptOptions } : {}),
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
	if (ui.approve) return acceptedApprovalAnswer(prompt, await ui.approve(prompt, dialogOptions)) ?? { kind: "deny" };
	return approvalAnswerForChoice(prompt, await ui.select(prompt.full, approvalChoiceLabels(prompt), dialogOptions));
}

/**
 * `answer` as `prompt` accepts it, or `undefined` when the prompt does not offer it.
 * Shared by the dialog and extension answers (also normalizes legacy `"once"`, `"deny"`,
 * `"session"`, and `{ grant, always }` extension answer shapes).
 */
export function acceptedApprovalAnswer(
	prompt: Pick<ExtensionApprovalPrompt, "options">,
	answer: unknown,
): ExtensionApprovalAnswer | undefined {
	if (answer === "once") return { kind: "once" };
	if (answer === "deny") return { kind: "deny" };
	if (answer === "session") {
		return prompt.options?.some(opt => opt.id === "session")
			? { kind: "option", id: "session", always: false }
			: undefined;
	}
	if (!isRecord(answer)) return undefined;
	if ("kind" in answer) {
		const { kind } = answer;
		if (kind === "once" || kind === "deny" || kind === "timeout") return { kind };
		if (kind === "option" && typeof answer.id === "string") {
			const matched = prompt.options?.find(opt => opt.id === answer.id);
			if (!matched) return undefined;
			return { kind: "option", id: answer.id, always: Boolean(matched.alwaysLabel) && answer.always === true };
		}
		return undefined;
	}
	if (typeof answer.grant === "string") {
		const matched = prompt.options?.find(opt => opt.id === answer.grant);
		if (!matched) return undefined;
		return { kind: "option", id: answer.grant, always: Boolean(matched.alwaysLabel) && answer.always === true };
	}
	return undefined;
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
				outcome = { answer: { kind: "deny" }, by: "local" };
			}
		} catch (error) {
			await reportResolved(false, "local", error instanceof Error ? error.message : "approval aborted");
			throw error;
		}
		const approved = isApprovedAnswer(outcome.answer);
		const deniedBy = !ui
			? "no interactive UI available"
			: outcome.answer.kind === "timeout"
				? "approval timed out"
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
			if (!ui) return finish({ answer: { kind: "deny" }, by: "local" });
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
		const answer = ui
			? await presentApproval(ui, await buildApprovalPrompt(tool, args, options), signal)
			: ({ kind: "deny" } as const);
		return { answer, by: "local" };
	}
	return broker.broker.request(ui, () => buildApprovalPrompt(tool, args, options), {
		subject: broker.subject,
		answerable: broker.answerable,
		...(signal ? { signal } : {}),
		...(sanitizeText ? { sanitizeText } : {}),
	});
}
