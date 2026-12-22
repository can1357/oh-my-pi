import { effectiveCalls } from "./rebuilt-tools";
import { retryAbsent } from "./retry-view";
import type { State } from "./refusal-hold-model";
import type { OutputRecord } from "./conversation-records";
export type RetryRecoveredEvent = { type: "retry-recovered"; record: string; status: "recovered" | "superseded" };
export type RetryScheduledEvent = { type: "retry-scheduled"; record: string; preserveFailedTurn: boolean };
export function retryScheduledReason(s: State, e: RetryScheduledEvent): string | undefined {
	const output = s.conversation.records.find(o => o.id === e.record);
	if (!output || output.role !== "assistant" || !output.outcome || typeof e.preserveFailedTurn !== "boolean")
		return "Retry scheduling needs its observed failed assistant and preserve flag";
}
export function savedOutput(o: OutputRecord): boolean {
	return (
		o.saved === true ||
		!(
			(o.role === "assistant" && o.outcome === "error" && !o.meaningful) ||
			(o.role === "custom" && o.customType === "interrupted-thinking")
		)
	);
}
export function sessionRecords(s: State, ids: readonly string[]): string[] {
	return ids.filter((id, index) => {
		const o = s.conversation.records.find(o => o.id === id);
		const next = s.conversation.records.find(o => o.id === ids[index + 1]);
		const interruptedNext = next?.role === "custom" && next.customType === "interrupted-thinking";
		return !(
			o?.role === "assistant" &&
			o.outcome === "aborted" &&
			o.userInterrupted === true &&
			!interruptedNext &&
			o.strippedEmpty === true &&
			o.requestControls !== true
		);
	});
}
export function orphanNoteRecords(
	s: State,
	ids: readonly string[],
	includeInterruptedThinking = false,
	applyRebuild = true,
): string[] {
	const source = applyRebuild
		? ids.filter(id => !s.conversation.payloadOmitted?.includes(id) && !retryAbsent(s, id))
		: ids;
	const visible = sessionRecords(s, source).filter(id => recordVisible(s, id, includeInterruptedThinking, false));
	const notes: string[] = [],
		pending = new Set<string>();
	for (const id of visible) {
		const record = s.conversation.records.find(o => o.id === id);
		if (record?.role === "toolResult") {
			const call = s.conversation.records.find(
				o =>
					visible.includes(o.id) &&
					o.role === "assistant" &&
					o.request === record.request &&
					effectiveCalls(s, o.id).includes(record.toolCall!),
			);
			if (call) pending.delete(record.toolCall!);
			else if (!pending.size && record.nonblankText === true) notes.push(id);
		} else {
			pending.clear();
			if (record?.role === "assistant") for (const call of effectiveCalls(s, id)) pending.add(call);
		}
	}
	return notes;
}
function recordVisible(s: State, id: string, includeInterruptedThinking: boolean, applyRebuild: boolean): boolean {
	const o = s.conversation.records.find(o => o.id === id);
	if (!o) return true;
	if (applyRebuild && (s.conversation.payloadOmitted?.includes(id) || retryAbsent(s, id))) return false;
	if (o.role === "custom") return o.customType !== "interrupted-thinking" || includeInterruptedThinking;
	return !(
		o.role === "assistant" &&
		o.outcome &&
		["error", "aborted", "length"].includes(o.outcome) &&
		!o.text &&
		!effectiveCalls(s, id).length
	);
}
export function payloadRecords(
	s: State,
	ids: readonly string[],
	includeInterruptedThinking = false,
	applyRebuild = true,
	staleToolResults: readonly string[] = [],
): string[] {
	const source = applyRebuild
		? ids.filter(id => !s.conversation.payloadOmitted?.includes(id) && !retryAbsent(s, id))
		: ids;
	const visible = sessionRecords(s, source).filter(id => recordVisible(s, id, includeInterruptedThinking, false));
	const notes = new Set(orphanNoteRecords(s, ids, includeInterruptedThinking, applyRebuild));
	return visible.filter(id => {
		const record = s.conversation.records.find(o => o.id === id);
		if (record?.role !== "toolResult") return true;
		const call = s.conversation.records.find(
			o =>
				visible.includes(o.id) &&
				o.role === "assistant" &&
				o.request === record.request &&
				effectiveCalls(s, o.id).includes(record.toolCall!),
		);
		return !!call || (notes.has(id) && staleToolResults.includes(id));
	});
}
export function retryRecoveredReason(s: State, e: RetryRecoveredEvent): string | undefined {
	const o = s.conversation.records.find(o => o.id === e.record);
	if (
		!o ||
		o.role !== "assistant" ||
		!o.outcome ||
		!s.conversation.selected.includes(o.id) ||
		o.recovery ||
		!["recovered", "superseded"].includes(e.status)
	)
		return "Retry recovery needs its earlier saved assistant record";
}
