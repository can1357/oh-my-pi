import { selectedSaveLeaf } from "./rebuild-records";
import { refusalRowReason, refusalOutput, type RefusalRow } from "./refusal-row";
import type { State, Event } from "./refusal-hold-model";
import type { TerminalRecord } from "./terminal-records";
import type { OutputRecord } from "./conversation-records";
export type SavedToolResult = {
	id: string;
	role: "toolResult";
	request: string;
	toolCall: string;
	nonblankText: boolean;
};
export type SavedDescription = Extract<TerminalRecord, { role: "assistant" }> | RefusalRow | SavedToolResult;
export function describedOutput(s: State, e: Extract<Event, { type: "record-saved" }>): OutputRecord | undefined {
	const d = e.record;
	if (!d) return;
	if ("kind" in d) return refusalOutput(s, e);
	return {
		...d,
		request: d.request ?? null,
		runId: d.request ? (s.requests.find(r => r.id === d.request)?.runId ?? -1) : (s.abortBarrier?.runId ?? -1),
		saved: true,
	};
}
export function savedDescriptionReason(s: State, e: Extract<Event, { type: "record-saved" }>): string | undefined {
	const d = e.record;
	if (!d) return;
	if ("kind" in d) return refusalRowReason(s, e);
	const invalid = "Selected conversation record path needs its exact input projection and known output records";
	if (
		s.session.connected !== false ||
		!s.abortBarrier ||
		s.abortBarrier.runId === null ||
		d.id !== e.id ||
		s.items.some(i => i.id === d.id) ||
		s.conversation.records.some(o => o.id === d.id)
	)
		return invalid;
	const request = d.request ? s.requests.find(r => r.id === d.request) : undefined;
	if (d.role === "toolResult") {
		const call = s.conversation.records.find(
			o => o.role === "assistant" && o.request === d.request && o.toolCalls?.includes(d.toolCall),
		);
		if (
			!request ||
			request.target !== "run" ||
			request.runId !== s.abortBarrier.runId ||
			!call ||
			call.outcome !== "aborted" ||
			!s.conversation.selected.includes(call.id) ||
			!s.conversation.recordCommits?.some(c => c.id === call.id) ||
			typeof d.nonblankText !== "boolean" ||
			s.conversation.records.some(
				o => o.role === "toolResult" && o.request === d.request && o.toolCall === d.toolCall,
			)
		)
			return invalid;
		const last = s.conversation.selected.at(-1);
		return (last ? (s.items.find(i => i.id === last)?.recordId ?? last) : null) !== selectedSaveLeaf(s, e)
			? invalid
			: undefined;
	}
	if (
		d.role !== "assistant" ||
		!["aborted", "error", "length"].includes(d.outcome) ||
		typeof d.text !== "boolean" ||
		typeof d.meaningful !== "boolean" ||
		(!!d.toolCalls?.length && typeof d.nonToolContent !== "boolean") ||
		(d.request
			? !request || request.target !== "run" || request.runId !== s.abortBarrier.runId
			: d.outcome !== "aborted" || !!d.toolCalls?.length) ||
		(d.userInterrupted === true && !s.abortBarrier.userInterrupt)
	)
		return invalid;
	const last = s.conversation.selected.at(-1);
	if ((last ? (s.items.find(i => i.id === last)?.recordId ?? last) : null) !== selectedSaveLeaf(s, e)) return invalid;
}
export function sideSavedProvenance(s: State, id: string): boolean {
	const input = s.items.find(i => i.id === id);
	if (!input || !input.recorded) return false;
	const compaction = s.entryHistory.find(e => e.id === id && e.type === "compaction");
	if (compaction)
		return s.sides.some(o => o.kind === "compaction" && o.status === "sent" && o.roundPhase === "finished");
	if (input.provenance?.operation) {
		const op = s.sides.find(o => o.id === input.provenance!.operation);
		return (
			!!op &&
			op.status === "sent" &&
			op.roundPhase === "finished" &&
			["branch-summary", "btw-answer"].includes(input.provenance.kind)
		);
	}
	return (
		input.role === "side" &&
		s.sides.some(
			op =>
				op.owner === id &&
				op.kind === "ephemeral-turn" &&
				op.status === "sent" &&
				op.roundPhase === "finished" &&
				s.items.some(i => i.provenance?.operation === op.id && i.provenance.kind === "btw-answer" && i.recorded),
		)
	);
}
