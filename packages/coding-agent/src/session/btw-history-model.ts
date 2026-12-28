import type { ImageContent } from "@oh-my-pi/pi-ai";
import { sanitizeDisplayText } from "../extensibility/inventory/display-text";
import { splitBtwInject } from "./btw-inject";

export interface BtwHistoryTurn {
	question: string;
	/** Images attached to the question, sent again with it on later follow-ups. */
	images?: readonly ImageContent[];
	answer: string;
	status: "running" | "complete" | "cancelled" | "error" | "interrupted";
	createdAt: number;
	updatedAt: number;
	error?: string;
}

export interface BtwHistoryRecord extends BtwHistoryTurn {
	id: string;
	leafId: string | null;
	/** Display heading for the topic, e.g. `/sitrep`; `question` keeps the full text sent to the model. */
	title?: string;
	followUps?: readonly BtwHistoryTurn[];
}

export function getBtwLatestTurn(record: BtwHistoryRecord): BtwHistoryTurn {
	return record.followUps?.at(-1) ?? record;
}

export function getBtwTurns(record: BtwHistoryRecord): readonly BtwHistoryTurn[] {
	return [record, ...(record.followUps ?? [])];
}

/** Identifies one turn of a topic, its latest by default: a follow-up gets a new key, so per-answer marks reset. */
export function getBtwTurnKey(record: BtwHistoryRecord, turnIndex = record.followUps?.length ?? 0): string {
	return `${record.id}:${turnIndex}`;
}

/** Copy the most recent nonblank answer from turn `firstTurn` on, preserving its original whitespace. */
export function getBtwCopyText(record: BtwHistoryRecord, firstTurn = 0): string | undefined {
	return getBtwTurns(record)
		.slice(firstTurn)
		.findLast(turn => turn.answer.trim())?.answer;
}

/** A topic's answered turns as plain text. */
export interface BtwConversation {
	/** A `Q:` paragraph over its `A:` answer, turn by turn. */
	readonly text: string;
	/** Only what the user typed of the questions. */
	readonly questions: string;
}

/**
 * A topic's answered turns (`question` gives a turn's question as shown, `typed` what of it the user typed);
 * undefined while no turn has an answer.
 */
export function formatBtwConversation(
	record: BtwHistoryRecord,
	question: (turn: BtwHistoryTurn, index: number) => string,
	typed: (turn: BtwHistoryTurn, index: number) => string,
): BtwConversation | undefined {
	const turns: string[] = [];
	const questions: string[] = [];
	getBtwTurns(record).forEach((turn, index) => {
		const answer = sanitizeDisplayText(turn.answer).trim();
		if (!answer) return;
		const asked = sanitizeDisplayText(question(turn, index)).trim();
		const words = sanitizeDisplayText(typed(turn, index)).trim();
		if (words) questions.push(words);
		turns.push(`Q: ${asked}\n\nA: ${answer}`);
	});
	return turns.length > 0 ? { text: turns.join("\n\n"), questions: questions.join("\n\n") } : undefined;
}

/** A block's text as shown and as sent: control sequences stripped, tabs expanded, trimmed. */
export function formatBtwInjectText(inject: string): string {
	return sanitizeDisplayText(inject).trim();
}

/** A resolved steering prompt and whether it passes the user's message through verbatim. */
export interface BtwInjectResolution {
	readonly text: string;
	readonly verbatim: boolean;
}

/**
 * Resolve a closed `<inject>` block to the steering text to send.
 * A verbatim `<inject/>` (or empty `<inject></inject>`) resolves to `question` when provided;
 * a populated block that matches `question` verbatim is also flagged `verbatim: true`.
 */
export function resolveBtwInject(answer: string, question?: string): BtwInjectResolution | undefined {
	const parts = splitBtwInject(answer);
	if (!parts?.closed) return undefined;
	if (parts.verbatim) {
		const fallback = question !== undefined ? formatBtwInjectText(question) : "";
		return fallback ? { text: fallback, verbatim: true } : undefined;
	}
	const text = formatBtwInjectText(parts.inject);
	if (!text) return undefined;
	const normalizedQuestion = question !== undefined ? formatBtwInjectText(question) : undefined;
	return { text, verbatim: normalizedQuestion !== undefined && text === normalizedQuestion };
}

/** The steering prompt to send, resolving verbatim `<inject/>` against `question`; undefined while unclosed or blank. */
export function getBtwInject(answer: string, question?: string): string | undefined {
	return resolveBtwInject(answer, question)?.text;
}

/** A topic's steering prompt: only its latest turn's, once that turn completed. */
export function getBtwRecordInject(record: BtwHistoryRecord): string | undefined {
	const latest = getBtwLatestTurn(record);
	return latest.status === "complete" ? getBtwInject(latest.answer, latest.question) : undefined;
}
