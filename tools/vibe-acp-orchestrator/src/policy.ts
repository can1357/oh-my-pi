/**
 * Pure decisions: what the client advertises, which model value to pick from
 * the agent's `model` config option, and how to answer permission requests.
 */
import * as path from "node:path";
import type {
	ClientCapabilities,
	Implementation,
	InitializeResponse,
	PermissionOption,
	RequestPermissionResponse,
	SessionConfigOption,
	ToolKind,
} from "@oh-my-pi/pi-utils/acp";
import { PROTOCOL_VERSION } from "@oh-my-pi/pi-utils/acp";
import { isWithin } from "./scope";

/** Honest client identity: this runner, not Vibe or another product. */
export const CLIENT_INFO: Implementation = {
	name: "omp-vibe-acp-orchestrator",
	title: "OMP Vibe ACP orchestrator",
	version: "0.1.0",
};

/** Requested model when the caller names none. */
export const DEFAULT_MODEL = "DeepSeek V4.1 Flash";

/**
 * File access is advertised so Vibe routes reads and writes through the
 * scoped client handlers instead of touching disk itself; writes are still
 * refused there unless the run allows them. Terminals and elicitation are
 * not advertised.
 */
export function clientCapabilities(): ClientCapabilities {
	return { fs: { readTextFile: true, writeTextFile: true }, terminal: false };
}

/** Throws unless the agent speaks the protocol version this client implements. */
export function assertCompatible(response: InitializeResponse): void {
	if (response.protocolVersion !== PROTOCOL_VERSION) {
		throw new Error(
			`agent speaks ACP protocol ${String(response.protocolVersion)}, client speaks ${PROTOCOL_VERSION}`,
		);
	}
}

/** Lowercase alphanumerics only: `DeepSeek V4.1 Flash` and `deepseek-v4-1-flash` share a key. */
export function normalizeModelKey(value: string): string {
	return value
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^a-z0-9]/g, "");
}

/** Outcome of matching a requested model against the agent's `model` option. */
export type ModelSelection =
	| { status: "unsupported" }
	| { status: "active"; value: string }
	| { status: "set"; value: string; previous: string }
	| { status: "unavailable"; offered: string[] }
	| { status: "ambiguous"; candidates: string[] };

/** Current value of the agent's `model` select option, if it has one. */
export function currentModel(options: SessionConfigOption[] | null | undefined): string | undefined {
	const option = options?.find(candidate => candidate.id === "model");
	return option?.type === "select" ? option.currentValue : undefined;
}

/**
 * Picks the `model` option value for `requested`: an exact value first, then a
 * value or display name with the same normalized key, then one whose key
 * starts with it (a dated alias such as `deepseek-v4-1-flash-1017`). More than
 * one prefix match is ambiguous rather than guessed.
 */
export function selectModel(options: SessionConfigOption[] | null | undefined, requested: string): ModelSelection {
	const option = options?.find(candidate => candidate.id === "model");
	if (!option || option.type !== "select") return { status: "unsupported" };
	const values = option.options;
	const key = normalizeModelKey(requested);
	const pick = (value: string): ModelSelection =>
		value === option.currentValue
			? { status: "active", value }
			: { status: "set", value, previous: option.currentValue };
	const exact = values.find(choice => choice.value === requested);
	if (exact) return pick(exact.value);
	if (key === "") return { status: "unavailable", offered: values.map(choice => choice.value) };
	const keyed = values.filter(
		choice => normalizeModelKey(choice.value) === key || normalizeModelKey(choice.name) === key,
	);
	if (keyed.length === 1) return pick(keyed[0].value);
	const prefixed =
		keyed.length > 1
			? keyed
			: values.filter(
					choice =>
						normalizeModelKey(choice.value).startsWith(key) || normalizeModelKey(choice.name).startsWith(key),
				);
	if (prefixed.length === 1) return pick(prefixed[0].value);
	if (prefixed.length > 1) return { status: "ambiguous", candidates: prefixed.map(choice => choice.value) };
	return { status: "unavailable", offered: values.map(choice => choice.value) };
}

/** Tool kinds the runner may approve; every other kind is rejected. */
const KIND_CLASS: Partial<Record<ToolKind, "read" | "write">> = {
	read: "read",
	search: "read",
	think: "read",
	edit: "write",
	delete: "write",
	move: "write",
};

/** What the runner knows about the tool call behind a permission request. */
export interface PermissionContext {
	kind: ToolKind | null | undefined;
	/** Paths the tool call names; relative ones are taken against `root`. */
	locations: string[];
	root: string;
	allowWrite: boolean;
}

/** Answer to a permission request plus a reason for the run report. */
export interface PermissionDecision {
	outcome: RequestPermissionResponse["outcome"];
	decision: "allow_once" | "reject_once" | "cancelled";
	reason: string;
}

/**
 * Conservative approval: only `allow_once`, never a session-wide or permanent
 * grant (those would persist in the agent's config). Read-only kinds are
 * allowed when every named path is inside the workspace; edits additionally
 * need `allowWrite` and at least one named path. Everything else — execute,
 * fetch, mode switches, unknown kinds — is rejected once, or cancelled when
 * the agent offers no one-time rejection.
 */
export function decidePermission(options: PermissionOption[], context: PermissionContext): PermissionDecision {
	const inside = context.locations.every(location => isWithin(context.root, path.resolve(context.root, location)));
	const kind = context.kind ?? undefined;
	const kindClass = kind ? KIND_CLASS[kind] : undefined;
	let allowReason: string | undefined;
	let rejectReason: string;
	if (!kind || !kindClass) rejectReason = `tool kind ${kind ?? "unknown"} is not allowed`;
	else if (kindClass === "write" && !context.allowWrite) rejectReason = `${kind} needs --allow-write`;
	else if (kindClass === "write" && context.locations.length === 0) rejectReason = `${kind} names no path`;
	else if (!inside) rejectReason = `${kind} names a path outside the workspace`;
	else {
		allowReason = `${kind} inside workspace`;
		rejectReason = "";
	}
	if (allowReason) {
		const allow = options.find(option => option.kind === "allow_once");
		if (allow)
			return {
				outcome: { outcome: "selected", optionId: allow.optionId },
				decision: "allow_once",
				reason: allowReason,
			};
		rejectReason = "agent offered no one-time approval";
	}
	const reject = options.find(option => option.kind === "reject_once");
	if (reject)
		return {
			outcome: { outcome: "selected", optionId: reject.optionId },
			decision: "reject_once",
			reason: rejectReason,
		};
	return { outcome: { outcome: "cancelled" }, decision: "cancelled", reason: rejectReason };
}
