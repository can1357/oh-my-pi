import { refusalIdentityReason } from "./refusal-row";
import type { State, Event } from "./refusal-hold-model";
export interface RefusedResult {
	id: string;
	request: string;
	toolCall: string;
}
export function classifierReason(s: State, e: Event): string | undefined {
	const invalid = "Classifier results need one observed call on the same accepted refusal";
	if (refusalIdentityReason(s, e)) return invalid;
	if (e.type === "refusal") {
		if (e.kind !== "classifier" && e.kind !== "terminal") return invalid;
		if (e.kind === "terminal") {
			if (e.classifierToolCalls !== undefined) return invalid;
		} else {
			const r = e.request && s.requests.find(r => r.id === e.request);
			if (
				e.accepted === false ||
				e.source !== "live-run" ||
				e.target !== "run" ||
				!r ||
				r.target !== "run" ||
				r.runId !== s.run?.id ||
				!["started", "accepted"].includes(r.status) ||
				r.classifierToolCalls !== undefined ||
				!e.classifierToolCalls ||
				new Set(e.classifierToolCalls).size !== e.classifierToolCalls.length ||
				e.classifierToolCalls.some(id => !id)
			)
				return invalid;
		}
	}
	if (e.type !== "tool-record" || !e.refused) return;
	const r = s.requests.find(r => r.id === e.request),
		results = s.conversation.refusedResults ?? [];
	if (
		!r?.classifierToolCalls?.includes(e.toolCall) ||
		!e.id ||
		s.items.some(i => i.id === e.id) ||
		s.conversation.records.some(o => o.id === e.id) ||
		results.some(o => o.id === e.id || (o.request === e.request && o.toolCall === e.toolCall))
	)
		return invalid;
}
export function syncClassifier(s: State, e: Event): void {
	if (e.type === "refusal" && e.classifierToolCalls !== undefined)
		s.requests.find(r => r.id === e.request)!.classifierToolCalls = [...e.classifierToolCalls];
	if (e.type === "tool-record" && e.refused)
		(s.conversation.refusedResults ??= []).push({ id: e.id, request: e.request, toolCall: e.toolCall });
}
export function checkClassifier(s: State, e: Event, a: State): string[] {
	if (classifierReason(s, e)) return ["R5"];
	const expected =
		e.type === "tool-record" && e.refused
			? [...(s.conversation.refusedResults ?? []), { id: e.id, request: e.request, toolCall: e.toolCall }]
			: s.conversation.refusedResults;
	if (JSON.stringify(a.conversation.refusedResults) !== JSON.stringify(expected)) return ["R5"];
	for (const r of s.requests) {
		const expected =
			e.type === "refusal" && e.classifierToolCalls !== undefined && e.request === r.id
				? e.classifierToolCalls
				: r.classifierToolCalls;
		if (JSON.stringify(a.requests.find(n => n.id === r.id)?.classifierToolCalls) !== JSON.stringify(expected))
			return ["R5"];
	}
	if (e.type === "refusal" && e.kind === "classifier") {
		for (const key of new Set([...Object.keys(s), ...Object.keys(a)]) as Set<keyof State>) {
			if (key === "proof") continue;
			const expected =
				key === "requests"
					? s.requests.map(r => (r.id === e.request ? { ...r, classifierToolCalls: e.classifierToolCalls } : r))
					: key === "conversation"
						? {
								...s.conversation,
								...(e.id
									? {
											refusals: [
												...(s.conversation.refusals ?? []),
												{
													id: e.id,
													request: e.request ?? s.run?.pending ?? null,
													runId: s.run?.id ?? null,
													kind: e.kind,
												},
											],
										}
									: {}),
								...(s.run
									? {
											loopAssistants: [
												...(s.conversation.loopAssistants ?? []).filter(x => x.run !== s.run!.id),
												{ run: s.run.id, userInterrupted: false },
											],
										}
									: {}),
							}
						: s[key];
			if (JSON.stringify(a[key]) !== JSON.stringify(expected)) return ["R5"];
		}
	}
	return [];
}
