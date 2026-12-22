import type { State, Event } from "./refusal-hold-model";
type Rebuild = Extract<Event, { type: "transcript-reset" | "compact-history" }>;
export function rebuildPath(s: State, e: Rebuild): string[] {
	if (e.type !== "transcript-reset") return s.conversation.selected;
	const rows = e.branchEntries;
	if (rows) {
		const boundary = rows.findLastIndex(row => row.row.type === "reset_boundary");
		return rows
			.slice(boundary + 1)
			.flatMap(row => (row.binding && row.binding !== "pending" ? [row.binding.id] : []));
	}
	return e.recordHistory ?? e.history;
}
export function effectiveCalls(s: State, id: string): string[] {
	const o = s.conversation.records.find(o => o.id === id);
	if (
		s.run?.detached &&
		o?.runId === s.run.id &&
		s.conversation.runs.find(r => r.id === s.run!.id)?.chain.includes(id)
	)
		return o.toolCalls ?? [];
	return s.conversation.rebuiltToolCalls?.find(row => row.id === id)?.calls ?? o?.toolCalls ?? [];
}
export function rebuiltToolProjection(s: State, e: Rebuild): { id: string; calls: string[] }[] | undefined {
	const assistants = s.conversation.records.filter(o => o.role === "assistant" && o.toolCalls?.length);
	if (!assistants.length) return s.conversation.rebuiltToolCalls;
	const path = rebuildPath(s, e),
		paired = new Set([
			...(e.type === "transcript-reset" ? (e.inFlightToolCallIds ?? []) : []),
			...path.flatMap(id => {
				const o = s.conversation.records.find(o => o.id === id);
				return o?.role === "toolResult" && o.toolCall ? [o.toolCall] : [];
			}),
		]);
	return assistants
		.filter(o => path.includes(o.id))
		.map(o => ({ id: o.id, calls: o.toolCalls!.filter(id => paired.has(id)) }));
}
export function checkRebuiltTools(s: State, e: Event, a: State): string[] {
	const rebuilt = e.type === "compact-history" || (e.type === "transcript-reset" && !e.rollback);
	const path = rebuilt ? rebuildPath(s, e) : [],
		flightIds = e.type === "transcript-reset" ? (e.inFlightToolCallIds ?? []) : [];
	const expected =
		rebuilt && s.conversation.records.some(o => o.role === "assistant" && o.toolCalls?.length)
			? s.conversation.records
					.filter(o => o.role === "assistant" && o.toolCalls?.length && path.includes(o.id))
					.map(o => ({
						id: o.id,
						calls: o.toolCalls!.filter(
							call =>
								flightIds.includes(call) ||
								path.some(id =>
									s.conversation.records.some(
										r => r.id === id && r.role === "toolResult" && r.toolCall === call,
									),
								),
						),
					}))
			: s.conversation.rebuiltToolCalls;
	const flight =
		rebuilt && s.conversation.records.some(o => o.toolCalls?.length)
			? e.type === "transcript-reset"
				? [...(e.inFlightToolCallIds ?? [])]
				: []
			: s.conversation.rebuiltInFlightToolCallIds;
	return JSON.stringify(a.conversation.rebuiltToolCalls) === JSON.stringify(expected) &&
		JSON.stringify(a.conversation.rebuiltInFlightToolCallIds) === JSON.stringify(flight)
		? []
		: ["R5"];
}
