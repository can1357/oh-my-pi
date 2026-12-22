import type { State, Event } from "./refusal-hold-model";
export interface RequestWrite {
	request: string;
	moves: number;
}
export function inputTail(s: State, request: string): string[] {
	const r = s.requests.find(r => r.id === request);
	if (!r) return [];
	const context = r.recordContext ?? r.context;
	let first = context.length;
	while (first > 0) {
		const id = context[first - 1],
			o = s.conversation.records.find(o => o.id === id);
		if (o?.role === "assistant" || o?.role === "toolResult") break;
		first--;
	}
	return context.slice(first).filter(id => s.items.some(i => i.id === id));
}
export function requestMoved(s: State, request: string): boolean {
	const write = s.conversation.requestWrites?.find(w => w.request === request);
	return (
		(!!write && write.moves !== (s.conversation.historyMoves ?? 0)) ||
		inputTail(s, request).some(id => s.conversation.movedInputMarks?.includes(id))
	);
}
function nextMoves(s: State, e: Event) {
	let moves = s.conversation.historyMoves,
		writes = s.conversation.requestWrites,
		marks = s.conversation.movedInputMarks;
	if (e.type === "request-written") {
		writes = [...(writes ?? []).filter(w => w.request !== e.request), { request: e.request, moves: moves ?? 0 }];
	}
	if (e.type === "transcript-reset" && !e.rollback && ["branch", "navigate-tree"].includes(e.kind)) {
		moves = (moves ?? 0) + 1;
		const r = s.requests.find(r => r.id === s.run?.pending),
			chain = s.conversation.runs.find(run => run.id === s.run?.id)?.chain ?? [];
		if (r && writes?.some(w => w.request === r.id))
			marks = [...new Set([...(marks ?? []), ...inputTail(s, r.id).filter(id => !chain.includes(id))])];
	}
	if (e.type === "acceptance-restored") marks = marks?.filter(id => !inputTail(s, e.request).includes(id));
	if (e.type === "transcript-reset" && !e.rollback && !["branch", "navigate-tree"].includes(e.kind)) marks = [];
	return { historyMoves: moves, requestWrites: writes, movedInputMarks: marks };
}
export function syncRequestMoves(s: State, e: Event, before: State): void {
	const next = nextMoves(before, e);
	for (const k of Object.keys(next) as (keyof typeof next)[])
		if (next[k] !== undefined) Object.assign(s.conversation, { [k]: next[k] });
}
export function checkRequestMoves(s: State, e: Event, a: State): string[] {
	const next = nextMoves(s, e);
	return Object.entries(next).some(
		([k, v]) => JSON.stringify(v) !== JSON.stringify(a.conversation[k as keyof typeof next]),
	)
		? ["R5"]
		: [];
}
