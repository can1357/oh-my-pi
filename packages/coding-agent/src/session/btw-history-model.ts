import type { AudioContent, ImageContent } from "@oh-my-pi/pi-ai";
import { sanitizeDisplayText } from "../extensibility/inventory/display-text";
import { splitBtwInject } from "./btw-inject";

export interface BtwHistoryTurn {
	question: string;
	/** Images attached to the question, sent again with it on later follow-ups. */
	images?: readonly ImageContent[];
	/** Audio attachments sent with the question, replayed on later follow-ups. */
	audios?: readonly AudioContent[];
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

/** Copy the most recent nonblank answer, preserving its original whitespace. */
export function getBtwCopyText(record: BtwHistoryRecord): string | undefined {
	if (record.followUps) {
		for (let index = record.followUps.length - 1; index >= 0; index--) {
			const answer = record.followUps[index]!.answer;
			if (answer.trim()) return answer;
		}
	}
	return record.answer.trim() ? record.answer : undefined;
}

/**
 * A topic's answered turns as plain text: a `Q:` paragraph (`question` gives a turn's question as shown)
 * over its `A:` answer, turn by turn; undefined while no turn has an answer.
 */
export function formatBtwConversation(
	record: BtwHistoryRecord,
	question: (turn: BtwHistoryTurn, index: number) => string,
): string | undefined {
	let text = "";
	getBtwTurns(record).forEach((turn, index) => {
		const answer = sanitizeDisplayText(turn.answer).trim();
		if (!answer) return;
		if (text) text += "\n\n";
		text += `Q: ${sanitizeDisplayText(question(turn, index)).trim()}\n\nA: ${answer}`;
	});
	return text || undefined;
}

/** A block's text as shown and as sent: control sequences stripped, tabs expanded, trimmed. */
export function formatBtwInjectText(inject: string): string {
	return sanitizeDisplayText(inject).trim();
}

/** The steering prompt to send, exactly as the block shows it; undefined while unclosed or blank. */
export function getBtwInject(answer: string): string | undefined {
	const parts = splitBtwInject(answer);
	const text = parts?.closed ? formatBtwInjectText(parts.inject) : "";
	return text || undefined;
}

/** A topic's steering prompt: only its latest turn's, once that turn completed. */
export function getBtwRecordInject(record: BtwHistoryRecord): string | undefined {
	const latest = getBtwLatestTurn(record);
	return latest.status === "complete" ? getBtwInject(latest.answer) : undefined;
}
