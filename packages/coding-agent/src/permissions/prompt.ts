import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentTool, ToolApprovalDecision, ToolTier } from "@oh-my-pi/pi-agent-core";
import { isPermissionPublicUrl, normalizePermissionPath } from "@oh-my-pi/pi-natives";
import { isRecord, prompt, sanitizeText } from "@oh-my-pi/pi-utils";
import type {
	ExtensionApprovalAnswer,
	ExtensionApprovalOption,
	ExtensionApprovalPrompt,
	ExtensionUIContext,
} from "../extensibility/extensions/types";
import { InternalUrlRouter } from "../internal-urls/router";
import approvalFolderTemplate from "../prompts/tools/approval-folder.md" with { type: "text" };
import { isReadableUrlPath } from "../tools/details/read";
import { resolveToCwd } from "../tools/path-utils";
import { shortenPath } from "../utils/render-utils";
import { replaceTabs } from "../utils/text-width";
import type { PermissionGrantSpec, PermissionPromptOption, PermissionPromptSpec } from "./types";

const APPROVAL_TREE_SEARCH_PREFIX = "tree\0";
const APPROVAL_FOLDER_SCAN_LIMIT = 200;
const DEFAULT_PROMPT_TRUNCATE_CHARS = 2000;
const COMPOUND_COMMAND_COMPACT_MAX_SEGMENTS = 6;
const APPROVAL_FOLDER_FULL_LISTING = 24;
const APPROVAL_FOLDER_COMPACT_LISTING = 4;

/** Ordering of capability tiers, least to most privileged. */
export const TIER_RANK: Readonly<Record<ToolTier, number>> = {
	read: 0,
	write: 1,
	exec: 2,
};

/**
 * Fold per-target decisions of a multi-target write tool (`edit`, `ast_edit`): the first
 * `policy: "deny"` wins with its reason; otherwise the highest tier, starting from `"read"`.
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

/** Cache key for a recursive tree search (opaque, never covered by a plain file/folder key). */
export function approvalTreeSearchKey(directoryKey: string): string {
	return `${APPROVAL_TREE_SEARCH_PREFIX}${directoryKey}`;
}

/** The folder key a tree key was minted from, or `undefined` when not a tree key. */
export function approvalTreeSearchFolderKey(key: string): string | undefined {
	return key.startsWith(APPROVAL_TREE_SEARCH_PREFIX) ? key.slice(APPROVAL_TREE_SEARCH_PREFIX.length) : undefined;
}

/** Whether a readable URL's host is public (delegated to Rust `std::net::IpAddr` classifier). */
export function isApprovalPublicUrl(url: string): boolean {
	return isPermissionPublicUrl(url);
}

/** Cache key for a directory grant: canonical path plus trailing separator. */
export function approvalDirectoryKey(directory: string): string {
	const key = approvalCacheKeyForPath(directory);
	return key.endsWith(path.sep) ? key : `${key}${path.sep}`;
}

/** Canonical filesystem cache key (delegated to Rust `normalize_permission_path`). */
export function approvalCacheKeyForPath(rawPath: string): string {
	return normalizePermissionPath(rawPath, true);
}

/** Composite persistent grant key `${tier}\0${subject}`. */
export function approvalGrantKey(tier: ToolTier, subject: string): string {
	return `${tier}\0${subject}`;
}

/** Whether a grant target names a file (a missing path counts) rather than a directory, tree key, or URL. */
export function approvalTargetNamesFile(target: string): boolean {
	if (target.startsWith(APPROVAL_TREE_SEARCH_PREFIX)) return false;
	const router = InternalUrlRouter.instance();
	if (router.canHandle(router.normalize(target)) || isReadableUrlPath(target)) return false;
	try {
		return !fs.statSync(target).isDirectory();
	} catch {
		return !target.endsWith("/") && !target.endsWith("\\");
	}
}

/** One tool argument's approval-cache key (raw text when unresolvable), or `undefined` when blank. */
export function approvalTargetKey(cwd: string, target: string): string | undefined {
	const trimmed = target.trim();
	if (trimmed.length === 0) return undefined;
	const router = InternalUrlRouter.instance();
	if (router.canHandle(router.normalize(trimmed))) return router.normalize(trimmed);
	if (isReadableUrlPath(trimmed)) return trimmed;
	try {
		return approvalCacheKeyForPath(resolveToCwd(target, cwd));
	} catch {
		return target;
	}
}

export interface ApprovalFolderListing {
	readonly entries: readonly string[];
	readonly rest: number;
	readonly folders: number;
	readonly files: number;
	readonly total: number;
	readonly truncated: boolean;
}

/** The entries one level inside `directory` for the approval prompt, or `undefined` when unreadable. */
export async function approvalFolderListing(
	directory: string,
	limit: number,
): Promise<ApprovalFolderListing | undefined> {
	let handle: fs.Dir;
	try {
		handle = await fs.promises.opendir(directory);
	} catch {
		return undefined;
	}
	const scanned: string[] = [];
	let folders = 0;
	let truncated = false;
	try {
		for await (const entry of handle) {
			if (scanned.length >= APPROVAL_FOLDER_SCAN_LIMIT) {
				truncated = true;
				break;
			}
			if (entry.isDirectory()) folders++;
			scanned.push(entry.isDirectory() ? `${entry.name}/` : entry.name);
		}
	} catch {
		// Show whatever a folder that fails midway managed to list.
	} finally {
		await handle.close().catch(() => {});
	}
	scanned.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	const total = scanned.length;
	const entries = scanned.slice(0, limit);
	return { entries, rest: total - entries.length, folders, files: total - folders, total, truncated };
}

export type PromptToolSubject = Pick<
	AgentTool,
	"name" | "approval" | "formatApprovalDetails" | "approvalCacheTargets" | "approvalRestrictionPaths"
> & {
	readonly legacyName?: string;
	readonly approvalDelegatedToPermissions?: boolean;
};

/** Cache targets a tool reports for this call, blanks dropped. */
export function approvalCacheTargets(tool: PromptToolSubject, args: unknown): string[] {
	return (tool.approvalCacheTargets?.(args) ?? []).filter(target => typeof target === "string" && target.length > 0);
}

/** One-level covering folder key for an absolute file or directory target, or `undefined` for URLs/trees. */
export function coveringFolderKey(target: string): string | undefined {
	if (!path.isAbsolute(target)) return undefined;
	if (target.endsWith("/") || target.endsWith("\\")) return target;
	const parent = path.dirname(target);
	return parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
}

/** The folder a directory answer would grant when all precomputed targets share one covering folder. */
export function coveringFolderForTargets(targets: readonly string[]): { key: string; label: string } | undefined {
	let key: string | undefined;
	for (const target of targets) {
		const folder = coveringFolderKey(target);
		if (folder === undefined || (key !== undefined && folder !== key)) return undefined;
		key = folder;
	}
	if (key === undefined) return undefined;
	const label = shortenPath(path.parse(key).root === key ? key : key.replace(/[\\/]+$/, ""));
	return { key, label: sanitizeText(label) };
}

/** The folder a directory answer would grant when all targets share one covering folder. */
export function approvalFolderCandidate(
	tool: PromptToolSubject,
	args: unknown,
): { key: string; label: string } | undefined {
	return coveringFolderForTargets(approvalCacheTargets(tool, args));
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
		const normalized = replaceTabs(value.replace(/\r\n?/g, "\n"));
		if (normalized.includes("\n")) {
			const padding = " ".repeat(indent);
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
		return `[\n${items.join("\n")}\n${" ".repeat(indent)}]`;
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
		lines.push(`${" ".repeat(indent)}}`);
		return lines.join("\n");
	}
	return replaceTabs(sanitizeText(String(value)));
}

export function formatApprovalArguments(args: unknown, options?: { showEmpty?: boolean }): string[] {
	if (args === undefined) return [];
	if (!options?.showEmpty && (args === null || (typeof args === "object" && Object.keys(args).length === 0))) {
		return [];
	}
	const formatted = formatPayloadValue(args, 0);
	return [`Arguments:\n${truncateForPrompt(formatted)}`];
}

export function approvalHeader(tool: PromptToolSubject, reason?: string): string[] {
	const lines = [`Allow tool: ${sanitizeText(tool.name)}`];
	if (tool.name.startsWith("mcp__") && tool.approval === undefined) {
		lines.push("Origin: MCP server tool");
	}
	if (reason) lines.push(`Reason: ${sanitizeText(reason)}`);
	return lines;
}

export function approvalDetails(tool: PromptToolSubject, args: unknown): string[] {
	const details = tool.formatApprovalDetails?.(args);
	if (details === undefined) return formatApprovalArguments(args);
	return (typeof details === "string" ? [details] : details).filter(detail => detail.length > 0);
}

export function formatApprovalPrompt(tool: PromptToolSubject, args: unknown, reason?: string): string {
	return [...approvalHeader(tool, reason), ...approvalDetails(tool, args)].join("\n");
}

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

export function approvalSummary(details: readonly string[]): string | undefined {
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

const countLabel = (n: number, singular: string, plural: string): string => `${n} ${n === 1 ? singular : plural}`;

export function approvalFolderPromptBlock(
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
				: `${countLabel(listing.total, "entry", "entries")} (${countLabel(listing.folders, "folder", "folders")}, ${countLabel(listing.files, "file", "files")})`;
	const block = prompt.render(approvalFolderTemplate, {
		folder: sanitizeText(folder),
		summary,
		entries,
		more: hidden > 0 ? countLabel(hidden, "more", "more") : undefined,
	});
	return block.trimEnd() || undefined;
}

/** Build full and compact prompt text for a tool call, including optional covering folder listing. */
export async function buildToolApprovalPromptText(
	tool: PromptToolSubject,
	args: unknown,
	options: {
		reason?: string;
		appendix?: readonly string[];
		folder?: { key: string; label: string };
	} = {},
): Promise<{ full: string; compact: string }> {
	const header = approvalHeader(tool, options.reason);
	const details = approvalDetails(tool, args);
	const appendix = options.appendix ?? [];
	const listing = options.folder
		? await approvalFolderListing(options.folder.key, APPROVAL_FOLDER_FULL_LISTING)
		: undefined;
	const folderBlock = approvalFolderPromptBlock(options.folder?.label, listing, APPROVAL_FOLDER_FULL_LISTING);
	const full = [...header, ...details, ...(folderBlock ? [folderBlock] : []), ...appendix].join("\n");
	const summary = approvalSummary(details);
	const compactBlock = approvalFolderPromptBlock(options.folder?.label, listing, APPROVAL_FOLDER_COMPACT_LISTING);
	const compact = [
		...header,
		...(summary ? [summary] : []),
		...(compactBlock ? [compactBlock] : []),
		...appendix,
	].join("\n");
	return { full, compact };
}

function sanitizeSingleLineLabel(text: string): string {
	return sanitizeText(text.replace(/[\r\n\t]+/g, " ")).trim();
}

/** The approve-this-call-only label: "Approve Once" beside cached/always grants, else "Approve". */
export function approvalOnceLabel(prompt: Pick<ExtensionApprovalPrompt, "options" | "onceLabel">): string {
	const onceLabel = prompt.onceLabel ? sanitizeSingleLineLabel(prompt.onceLabel) : "";
	if (onceLabel) return onceLabel;
	const hasAlwaysGrant = (prompt.options ?? []).some(opt => opt.alwaysLabel !== undefined);
	return hasAlwaysGrant ? "Approve Once" : "Approve";
}

export function resolveChoiceOptions(
	prompt: Pick<ExtensionApprovalPrompt, "options" | "onceLabel">,
): Array<{ id: string; label: string; alwaysLabel?: string }> {
	const once = approvalOnceLabel(prompt);
	const seenIds = new Set<string>();
	const seen = new Set<string>([once, "Deny"]);
	const resolved: Array<{ id: string; label: string; alwaysLabel?: string }> = [];
	for (const opt of prompt.options ?? []) {
		if (!opt.id || seenIds.has(opt.id)) continue;
		const label = sanitizeSingleLineLabel(opt.label);
		if (!label || seen.has(label)) continue;
		seenIds.add(opt.id);
		seen.add(label);
		let alwaysLabel: string | undefined;
		if (opt.alwaysLabel !== undefined) {
			const candidate = sanitizeSingleLineLabel(opt.alwaysLabel);
			if (candidate && !seen.has(candidate)) {
				seen.add(candidate);
				alwaysLabel = candidate;
			}
		}
		resolved.push({ id: opt.id, label, ...(alwaysLabel ? { alwaysLabel } : {}) });
	}
	return resolved;
}

/** Select-menu labels for hosts without an approval dialog (RPC, ACP, collab guests). */
export function approvalChoiceLabels(prompt: Pick<ExtensionApprovalPrompt, "options" | "onceLabel">): string[] {
	const options = resolveChoiceOptions(prompt);
	const alwaysOptions = options.filter(opt => opt.alwaysLabel !== undefined);
	const sessionOnlyOptions = options.filter(opt => opt.alwaysLabel === undefined);
	return [
		...alwaysOptions.map(opt => opt.label),
		...alwaysOptions.map(opt => opt.alwaysLabel!),
		approvalOnceLabel(prompt),
		...sessionOnlyOptions.map(opt => opt.label),
		"Deny",
	];
}
/** The answer a label from {@link approvalChoiceLabels} stands for; anything else denies. */
export function approvalAnswerForChoice(
	prompt: Pick<ExtensionApprovalPrompt, "options" | "onceLabel">,
	choice: string | undefined,
): ExtensionApprovalAnswer {
	if (choice === undefined || choice === "Deny") return { kind: "deny" };
	if (choice === approvalOnceLabel(prompt)) return { kind: "once" };
	for (const opt of resolveChoiceOptions(prompt)) {
		if (choice === opt.label) return { kind: "option", id: opt.id, always: false };
		if (opt.alwaysLabel && choice === opt.alwaysLabel) return { kind: "option", id: opt.id, always: true };
	}
	return { kind: "deny" };
}
export interface PermissionPromptOutcome {
	approved: boolean;
	timedOut: boolean;
	chosenOptionId?: string;
	grantsToRecord: PermissionGrantSpec[];
}

function resolveOptionGrants(opt: PermissionPromptOption, always: boolean): PermissionGrantSpec[] {
	if (always && opt.always_grants?.length) return opt.always_grants;
	if (opt.grants?.length) return opt.grants;
	return [];
}

const RESERVED_DENY_LABEL_RE = /^(?:deny|reject|cancel|block|abort|refuse|decline)(?:[^a-z0-9]|$)|^no$/i;

/** Whether a prompt option label impersonates a deny/cancel action. Mirrors Rust `combiner::is_reserved_deny_label`. */
export function isReservedDenyLabel(label: string): boolean {
	return RESERVED_DENY_LABEL_RE.test(label.trim());
}

export interface PreparedPermissionPrompt {
	readonly approvalPrompt: ExtensionApprovalPrompt;
	readonly acceptedOptionsById: ReadonlyMap<string, { option: PermissionPromptOption; hasAlwaysLabel: boolean }>;
	readonly timeoutMs?: number;
}

/** Build a sanitized `ExtensionApprovalPrompt` and option lookup map from a Rego `PermissionPromptSpec`. */
export function preparePermissionPrompt(
	promptSpec: PermissionPromptSpec | undefined,
	fallback: {
		full: string;
		compact: string;
		timeout?: number;
		sanitizeText?: (text: string) => string;
	},
): PreparedPermissionPrompt {
	const redact = fallback.sanitizeText ?? ((text: string) => text);
	const rawOnceLabel = promptSpec?.once_label ? redact(sanitizeSingleLineLabel(promptSpec.once_label)) : "";
	const onceLabel = rawOnceLabel && !isReservedDenyLabel(rawOnceLabel) ? rawOnceLabel : undefined;
	const usedLabels = new Set<string>(["Deny", ...(onceLabel ? [onceLabel] : [])]);
	const rawOptions = promptSpec?.options ?? [];
	const acceptedOptionsById = new Map<string, { option: PermissionPromptOption; hasAlwaysLabel: boolean }>();
	const promptOptions: ExtensionApprovalOption[] = [];
	for (const opt of rawOptions) {
		const id = opt.id.trim();
		const label = redact(sanitizeSingleLineLabel(opt.label));
		if (!id || !label || acceptedOptionsById.has(id) || isReservedDenyLabel(label) || usedLabels.has(label)) continue;
		const rawAlwaysLabel = opt.always_label ? redact(sanitizeSingleLineLabel(opt.always_label)) : "";
		const acceptedAlwaysLabel =
			rawAlwaysLabel &&
			!isReservedDenyLabel(rawAlwaysLabel) &&
			!usedLabels.has(rawAlwaysLabel) &&
			rawAlwaysLabel !== label
				? rawAlwaysLabel
				: undefined;
		usedLabels.add(label);
		if (acceptedAlwaysLabel) usedLabels.add(acceptedAlwaysLabel);
		acceptedOptionsById.set(id, { option: opt, hasAlwaysLabel: acceptedAlwaysLabel !== undefined });
		promptOptions.push({
			id,
			label,
			...(acceptedAlwaysLabel ? { alwaysLabel: acceptedAlwaysLabel } : {}),
		});
	}
	if (onceLabel === undefined) {
		const defaultOnceLabel = promptOptions.some(opt => opt.alwaysLabel !== undefined) ? "Approve Once" : "Approve";
		for (let i = promptOptions.length - 1; i >= 0; i--) {
			const opt = promptOptions[i]!;
			if (opt.label === defaultOnceLabel) {
				promptOptions.splice(i, 1);
				acceptedOptionsById.delete(opt.id);
			} else if (opt.alwaysLabel === defaultOnceLabel) {
				promptOptions[i] = { id: opt.id, label: opt.label };
				const existing = acceptedOptionsById.get(opt.id);
				if (existing) acceptedOptionsById.set(opt.id, { option: existing.option, hasAlwaysLabel: false });
			}
		}
	}
	const policyLines: string[] = [];
	if (promptSpec?.title) policyLines.push(redact(sanitizeText(promptSpec.title)));
	for (const detail of promptSpec?.details ?? []) {
		const clean = redact(sanitizeText(detail));
		if (clean) policyLines.push(clean);
	}
	// Keep the host-owned tool name, arguments, and targets visible; append policy context as supplemental lines.
	const baseFull = redact(sanitizeText(fallback.full));
	const baseCompact = redact(sanitizeText(fallback.compact));
	const full = policyLines.length > 0 ? [baseFull, ...policyLines].filter(Boolean).join("\n") : baseFull;
	const compact = policyLines.length > 0 ? [baseCompact, policyLines[0]!].filter(Boolean).join("\n") : baseCompact;
	const approvalPrompt: ExtensionApprovalPrompt = {
		full,
		compact,
		...(promptOptions.length > 0 ? { options: promptOptions } : {}),
		...(onceLabel ? { onceLabel } : {}),
	};
	return {
		approvalPrompt,
		acceptedOptionsById,
		timeoutMs: promptSpec?.timeout_ms && promptSpec.timeout_ms > 0 ? promptSpec.timeout_ms : fallback.timeout,
	};
}

/** Translate a resolved `ExtensionApprovalAnswer` into a `PermissionPromptOutcome` with grants to record. */
export function resolvePermissionPromptOutcome(
	prepared: PreparedPermissionPrompt,
	answer: ExtensionApprovalAnswer,
): PermissionPromptOutcome {
	if (answer.kind === "once") {
		return { approved: true, timedOut: false, grantsToRecord: [] };
	}
	if (answer.kind === "option") {
		const matched = prepared.acceptedOptionsById.get(answer.id);
		if (!matched) {
			return { approved: false, timedOut: false, grantsToRecord: [] };
		}
		const grantsToRecord = resolveOptionGrants(matched.option, Boolean(answer.always && matched.hasAlwaysLabel));
		return { approved: true, timedOut: false, chosenOptionId: answer.id, grantsToRecord };
	}
	return {
		approved: false,
		timedOut: answer.kind === "timeout",
		grantsToRecord: [],
	};
}

export async function requestPermissionPrompt(
	ui: Pick<ExtensionUIContext, "select" | "approve">,
	promptSpec: PermissionPromptSpec | undefined,
	fallback: {
		full: string;
		compact: string;
		signal?: AbortSignal;
		timeout?: number;
		sanitizeText?: (text: string) => string;
	},
): Promise<PermissionPromptOutcome> {
	const prepared = preparePermissionPrompt(promptSpec, fallback);
	const dialogOptions =
		fallback.signal !== undefined || prepared.timeoutMs !== undefined
			? {
					...(fallback.signal !== undefined ? { signal: fallback.signal } : {}),
					...(prepared.timeoutMs !== undefined ? { timeout: prepared.timeoutMs } : {}),
				}
			: undefined;
	const answer = ui.approve
		? await ui.approve(prepared.approvalPrompt, dialogOptions)
		: approvalAnswerForChoice(
				prepared.approvalPrompt,
				await ui.select(prepared.approvalPrompt.full, approvalChoiceLabels(prepared.approvalPrompt), dialogOptions),
			);
	return resolvePermissionPromptOutcome(prepared, answer);
}

/**
 * `answer` as `promptSpec` accepts it, or `undefined` when the prompt does not offer it.
 * Shared by the dialog and extension answers (also normalizes legacy extension answer shapes).
 */
export function acceptedApprovalAnswer(
	promptSpec: Pick<ExtensionApprovalPrompt, "options">,
	answer: unknown,
): ExtensionApprovalAnswer | undefined {
	if (answer === "once") return { kind: "once" };
	if (answer === "deny") return { kind: "deny" };
	if (answer === "session") {
		return promptSpec.options?.some(opt => opt.id === "session")
			? { kind: "option", id: "session", always: false }
			: undefined;
	}
	if (!isRecord(answer)) return undefined;
	if ("kind" in answer) {
		const kind = answer.kind;
		if (kind === "once" || kind === "deny" || kind === "timeout") return { kind };
		if (kind === "option" && typeof answer.id === "string") {
			const matched = promptSpec.options?.find(opt => opt.id === answer.id);
			if (!matched) return undefined;
			const always = Boolean(matched.alwaysLabel) && answer.always === true;
			return { kind: "option", id: answer.id, always };
		}
		return undefined;
	}
	if (typeof answer.grant === "string") {
		const matched = promptSpec.options?.find(opt => opt.id === answer.grant);
		if (!matched) return undefined;
		const always = Boolean(matched.alwaysLabel) && answer.always === true;
		return { kind: "option", id: answer.grant, always };
	}
	return undefined;
}

/**
 * Show `promptSpec` to the user: the host's approval dialog when it has one, else a select with the full
 * prompt (RPC, ACP, extension hosts). `signal` closes the prompt; positive `timeoutMs` sets the dialog timeout.
 * Anything but an explicit approval the prompt offers is `deny`.
 */
export async function presentApproval(
	ui: Pick<ExtensionUIContext, "select" | "approve">,
	promptSpec: ExtensionApprovalPrompt,
	signal?: AbortSignal,
	timeoutMs?: number,
): Promise<ExtensionApprovalAnswer> {
	const hasTimeout = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0;
	const dialogOptions =
		signal !== undefined || hasTimeout
			? {
					...(signal !== undefined ? { signal } : {}),
					...(hasTimeout ? { timeout: timeoutMs } : {}),
				}
			: undefined;
	if (ui.approve) {
		return acceptedApprovalAnswer(promptSpec, await ui.approve(promptSpec, dialogOptions)) ?? { kind: "deny" };
	}
	return approvalAnswerForChoice(
		promptSpec,
		await ui.select(promptSpec.full, approvalChoiceLabels(promptSpec), dialogOptions),
	);
}
