import { settle, type State, type Event } from "./refusal-hold-model";
import { appendOutput } from "./conversation-records";
import { canonicalRecord } from "./journal-entries";
export type ReplyEvent = {
	type: "reply-record";
	request: string;
	record: { id: string; toolCalls?: string[]; text?: boolean; meaningful?: boolean; nonToolContent?: boolean };
};
export function replyReason(s: State, e: ReplyEvent): string | undefined {
	const r = s.requests.find(r => r.id === e.request);
	if (
		!r ||
		r.target !== "run" ||
		r.status !== "accepted" ||
		!s.run ||
		s.run.id !== r.runId ||
		s.run.refused ||
		r.refusalGeneration !== null
	)
		return "Reply record needs its current accepted unrefused request";
	if (
		!e.record?.id ||
		s.items.some(i => i.id === e.record.id) ||
		s.conversation.records.some(o => o.id === e.record.id || (o.request === r.id && o.role === "assistant")) ||
		new Set(e.record.toolCalls ?? []).size !== (e.record.toolCalls ?? []).length ||
		(!!e.record.toolCalls?.length && typeof e.record.nonToolContent !== "boolean")
	)
		return "Reply record needs its fresh observed assistant record";
}
export function replyInputs(s: State, e: ReplyEvent): string[] {
	const q = s.conversation.requests.find(q => q.id === e.request);
	if (s.conversation.acceptanceRestorations?.some(p => p.request === e.request)) return [];
	return (q?.chain ?? []).filter(id => {
		const i = s.items.find(i => i.id === id),
			f = i?.fate.tag === "reserved" ? i.fate.from : i?.fate;
		return (
			!!i &&
			i.deliveries > 0 &&
			!s.transcript.some(shown => canonicalRecord(s, shown) === i.recordId) &&
			f?.tag === "history" &&
			f.snapshotRun === s.run?.id
		);
	});
}
export function applyReply(s: State, e: ReplyEvent): void {
	const pending = s.conversation.acceptanceRestorations?.some(p => p.request === e.request);
	const required = pending ? [] : (s.conversation.requests.find(q => q.id === e.request)?.chain ?? []);
	const ids = replyInputs(s, e);
	settle(s, ids, { type: "reset-history" });
	const missing = required.filter(
		id =>
			!s.conversation.selected.some(shown => canonicalRecord(s, shown) === canonicalRecord(s, id)) &&
			(s.transcript.includes(id) || s.conversation.records.some(o => o.id === id)),
	);
	s.conversation.selected.push(...missing);
	s.transcript = s.conversation.selected.filter(id => s.items.some(i => i.id === id));
	s.entryHistory = s.transcript.map(id => s.entryHistory.find(e => e.id === id)!);
	appendOutput(s, {
		id: e.record.id,
		request: e.request,
		runId: s.run!.id,
		role: "assistant",
		...(e.record.toolCalls ? { toolCalls: [...e.record.toolCalls] } : {}),
		...(e.record.text === undefined ? {} : { text: e.record.text }),
		...(e.record.meaningful === undefined ? {} : { meaningful: e.record.meaningful }),
		...(e.record.nonToolContent === undefined ? {} : { nonToolContent: e.record.nonToolContent }),
	});
}
export function checkReply(before: State, e: Event, after: State): string[] {
	if (e.type !== "reply-record") return [];
	if (replyReason(before, e)) return ["R4"];
	const required = before.conversation.acceptanceRestorations?.some(p => p.request === e.request)
		? []
		: (before.conversation.requests.find(q => q.id === e.request)?.chain ?? []);
	const restored = required.filter(id => {
		const i = before.items.find(i => i.id === id),
			f = i?.fate.tag === "reserved" ? i.fate.from : i?.fate;
		return (
			!!i &&
			i.deliveries > 0 &&
			!before.transcript.some(shown => canonicalRecord(before, shown) === i.recordId) &&
			f?.tag === "history" &&
			f.snapshotRun === before.run?.id
		);
	});
	const selected = [...before.conversation.selected];
	for (const id of required)
		if (
			!selected.some(shown => canonicalRecord(before, shown) === canonicalRecord(before, id)) &&
			(restored.includes(id) || before.conversation.records.some(o => o.id === id))
		)
			selected.push(id);
	if (JSON.stringify(after.transcript) !== JSON.stringify(selected.filter(id => after.items.some(i => i.id === id))))
		return ["R4"];
	selected.push(e.record.id);
	if (JSON.stringify(after.conversation.selected) !== JSON.stringify(selected)) return ["R4"];
	for (const i of before.items) {
		const n = after.items.find(n => n.id === i.id);
		if (
			!n ||
			i.deliveries !== n.deliveries ||
			i.carriedCount !== n.carriedCount ||
			i.entryGeneration !== n.entryGeneration
		)
			return ["R4"];
		if (restored.includes(i.id)) {
			if (n.fate.tag !== "history" || n.fate.snapshotRun !== undefined || !n.recorded) return ["R4"];
		} else if (JSON.stringify(n) !== JSON.stringify(i)) return ["R4"];
	}
	return [];
}
