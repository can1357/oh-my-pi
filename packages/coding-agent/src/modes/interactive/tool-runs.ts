/**
 * Tool runs: back-to-back calls of one polling or messaging tool (`wait` polls, IRC
 * sends through `write agent://…`). The settled calls before the latest one fold into
 * one row (`Waited for 19m 00s · 3 calls`, `Sent 4 messages · Main, Reviewer`) while the latest stays drawn.
 * Only replies with no prose may sit between two calls of a run; anything else ends it.
 * A call that failed or ended without a result ends it on both sides, a call still running
 * never folds, and an IRC send joins only once its result shows it landed.
 */
import { formatCount, formatElapsed, isRecord } from "@oh-my-pi/pi-utils";
import { messageRecipient, messageTarget } from "../../ui/tools/write";

/** The tools whose consecutive calls fold into one run row. */
export type ToolRunKind = "wait" | "irc";

/**
 * The run a call joins; undefined for every other call. A write joins as an IRC send when it
 * draws as a message card: its result names a message or, before that, its path is an
 * `agent://` URL other than a model or effort setting.
 */
export function toolRunKind(name: string, args: unknown, details?: unknown): ToolRunKind | undefined {
	if (name === "wait") return "wait";
	if (name !== "write") return undefined;
	const target = messageTarget(args, details);
	return target !== undefined && !/\/(?:model|effort)$/i.test(target) ? "irc" : undefined;
}

/** How one drawn block relates to a run of one kind. */
export type ToolRunLink =
	/** A call of the run's kind; `foldable` once it settled and succeeded, else (still running) only the newest. */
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
 * ends the run (anything unlinked, or a call that still runs). Undefined when nothing new
 * folds: no settled call before the newest, or only the row already standing.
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

/**
 * The row standing right above the block at `anchor`, fillers aside: the row that counted
 * the call there as its run's newest. Undefined when anything else stands there.
 */
export function toolRunRowAbove(anchor: number, link: (index: number) => ToolRunLink): number | undefined {
	for (let i = anchor - 1; i >= 0; i--) {
		const previous = link(i);
		if (previous?.kind === "filler") continue;
		return previous?.kind === "row" ? i : undefined;
	}
	return undefined;
}

/**
 * `Waited for 19m 00s`, `Sent 4 messages`: the row's head in Tern's own verbs, counting the latest call it
 * stands above; `waitedMs` is a wait loop's wall time (`Waited` when unknown).
 */
export function toolRunTitle(kind: ToolRunKind, calls: number, waitedMs?: number): string {
	if (kind === "irc") return `Sent ${formatCount("message", calls)}`;
	return waitedMs !== undefined ? `Waited for ${formatElapsed(waitedMs)}` : "Waited";
}

/** Who an IRC send went to: the recipient's session title, its id, or `broadcast`. */
export function ircRecipient(args: unknown, details: unknown): string | undefined {
	const to = messageRecipient(messageTarget(args) ?? "", isRecord(details) ? details.message : undefined);
	if (to === "") return undefined;
	return to === "all" ? "broadcast" : to;
}

/** Whether a settled call's result may fold: no error, and no IRC receipt that failed. */
export function toolRunCallSucceeded(result: { readonly isError?: boolean; readonly details?: unknown }): boolean {
	if (result.isError === true) return false;
	const message = isRecord(result.details) ? result.details.message : undefined;
	const receipts = isRecord(message) ? message.receipts : undefined;
	return !Array.isArray(receipts) || !receipts.some(receipt => isRecord(receipt) && receipt.outcome === "failed");
}
