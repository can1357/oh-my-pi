/**
 * Tool runs: back-to-back calls of one polling or messaging tool (`wait` polls, IRC
 * sends through `write agent://…`). The settled calls before the latest one fold into
 * one row (`Waiting ×3 · 19m`, `IRC ×4 · Main, Reviewer`) while the latest stays drawn.
 * Only replies with no prose may sit between two calls of a run; anything else ends it,
 * and a call that failed or still runs never folds.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import { cleanText } from "../../ui/tools/agent-common";

/** The tools whose consecutive calls fold into one run row. */
export type ToolRunKind = "wait" | "irc";

/**
 * The run a call joins; undefined for every other call. A write's result names a message
 * (`details.message`); before it arrives, an `agent://` path other than a model or effort
 * setting does.
 */
export function toolRunKind(name: string, args: unknown, details?: unknown): ToolRunKind | undefined {
	if (name === "wait") return "wait";
	if (name !== "write") return undefined;
	if (details !== undefined) return isRecord(details) && details.message !== undefined ? "irc" : undefined;
	const target = agentTarget(args);
	return target !== undefined && !/\/(?:model|effort)$/i.test(target) ? "irc" : undefined;
}

/** How one drawn block relates to a run of one kind. */
export type ToolRunLink =
	/** A call of the run's kind; `foldable` once it settled without an error. */
	| { readonly kind: "call"; readonly foldable: boolean }
	/** The row of an earlier fold of the same run. */
	| { readonly kind: "row" }
	/** A reply with no prose: it rides along between two calls. */
	| { readonly kind: "filler" }
	| undefined;

/** Drawn positions of one run: `first..last` fold, `latest` (the newest call) stays drawn. */
export interface ToolRunRange {
	readonly first: number;
	readonly last: number;
	readonly latest: number;
}

/**
 * The part of the run around the call at `anchor` (of `count` drawn blocks) that folds:
 * every call and earlier row before the run's newest call, back to the first block that
 * ends the run (anything unlinked, or a call that failed or still runs). Undefined when
 * nothing new folds: no settled call before the newest, or only the row already standing.
 */
export function toolRunRange(
	anchor: number,
	count: number,
	link: (index: number) => ToolRunLink,
): ToolRunRange | undefined {
	let latest = anchor;
	for (let i = anchor + 1; i < count; i++) {
		const next = link(i);
		if (next === undefined || next.kind === "row") break;
		if (next.kind === "call") latest = i;
	}
	let first = -1;
	let last = -1;
	for (let i = latest - 1; i >= 0; i--) {
		const previous = link(i);
		if (previous === undefined) break;
		if (previous.kind === "filler") continue;
		if (previous.kind === "call" && !previous.foldable) break;
		first = i;
		if (last < 0) last = i;
	}
	if (first < 0 || (first === last && link(first)?.kind === "row")) return undefined;
	return { first, last, latest };
}

/** `Waiting ×3`, `IRC ×4`: the row's head, counting the latest call it stands above. */
export function toolRunTitle(kind: ToolRunKind, calls: number): string {
	return kind === "wait" ? `Waiting ×${calls}` : `IRC ×${calls}`;
}

/** Who an IRC send went to: the recipient's session title, its id, or `broadcast`. */
export function ircRecipient(args: unknown, details: unknown): string | undefined {
	const message = (details as { message?: { to?: unknown; toLabel?: unknown } } | undefined)?.message;
	if (typeof message?.toLabel === "string" && message.toLabel !== "") return cleanText(message.toLabel);
	const to = typeof message?.to === "string" && message.to !== "" ? message.to : agentTarget(args);
	if (to === undefined) return undefined;
	return to === "all" ? "broadcast" : cleanText(to);
}

/** Whether a settled call's result may fold: no error, and no IRC receipt that failed. */
export function toolRunCallSucceeded(result: { readonly isError?: boolean; readonly details?: unknown }): boolean {
	if (result.isError === true) return false;
	const receipts = (result.details as { message?: { receipts?: unknown } } | undefined)?.message?.receipts;
	return !Array.isArray(receipts) || !receipts.some(receipt => isRecord(receipt) && receipt.outcome === "failed");
}

/** The `agent://` target a write sends to; undefined for any other path. */
function agentTarget(args: unknown): string | undefined {
	if (typeof args !== "object" || args === null) return undefined;
	const { path, file_path } = args as { path?: unknown; file_path?: unknown };
	const raw = typeof file_path === "string" ? file_path : path;
	if (typeof raw !== "string") return undefined;
	const match = /^agent:\/\/(.+)$/is.exec(raw);
	return match ? match[1]! : undefined;
}
