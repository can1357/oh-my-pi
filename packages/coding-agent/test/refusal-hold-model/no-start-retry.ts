import type { State, Event } from "./refusal-hold-model";
export interface NoStartRetry {
	run: number;
	request: string;
	ids: string[];
	next: string | null;
}
export function noStartRetryReason(s: State, e: Event): string | undefined {
	const held = s.conversation.noStartRetry,
		invalid = "No-start retry must preserve its input until the next request of the same run";
	if (held && held.next === null) {
		if (
			e.type !== "model-call-start" ||
			e.target !== "run" ||
			s.run?.id !== held.run ||
			held.ids.some(id => !e.context.includes(id))
		)
			return invalid;
	}
	if (e.type !== "request-end") return;
	const r = s.requests.find(r => r.id === e.request),
		unsettled =
			s.conversation.emittedInputs?.filter(
				x =>
					x.run === r?.runId &&
					!x.settled &&
					r?.context.includes(x.id) &&
					s.items.some(
						i =>
							i.id === x.id &&
							i.fate.tag !== "vanished" &&
							(!s.run?.refused ||
								(!i.provenance && !r.inputOrigins.some(o => o.id === i.id && o.queue !== null))),
					) &&
					r.markers.some(m => m.id === x.id && (m.heldGeneration === null || m.carriedBefore > 0)),
			) ?? [];
	if (!e.noStartRetry) {
		if (e.outcome === "failed" && unsettled.length)
			return "An ordinary failed request end cannot leave loop input unsettled";
		return;
	}
	if (
		e.outcome !== "failed" ||
		!r ||
		r.target !== "run" ||
		r.status !== "started" ||
		r.settled ||
		s.run?.pending !== r.id ||
		!unsettled.length ||
		s.conversation.records.some(o => o.request === r.id && o.role === "assistant")
	)
		return invalid;
}
export function retryContext(s: State, id: string): boolean {
	const h = s.conversation.noStartRetry;
	return !!h && h.run === s.run?.id && h.ids.includes(id);
}
export function syncNoStartRetry(s: State, e: Event, before: State): void {
	if (e.type === "request-end" && e.noStartRetry) {
		const r = before.requests.find(r => r.id === e.request)!;
		s.conversation.noStartRetry = {
			run: r.runId!,
			request: r.id,
			ids: (before.conversation.emittedInputs ?? [])
				.filter(x => x.run === r.runId && !x.settled && r.context.includes(x.id))
				.map(x => x.id),
			next: null,
		};
	} else if (e.type === "model-call-start" && before.conversation.noStartRetry?.next === null)
		s.conversation.noStartRetry = { ...before.conversation.noStartRetry, next: e.id };
	else if (
		(e.type === "take" && before.conversation.noStartRetry?.next === e.request) ||
		e.type === "run-end" ||
		(e.type === "abort" && e.target !== "sides")
	)
		delete s.conversation.noStartRetry;
}
export function checkNoStartRetry(s: State, e: Event, a: State): string[] {
	if (noStartRetryReason(s, e)) return ["X2"];
	let expected = s.conversation.noStartRetry;
	if (e.type === "request-end" && e.noStartRetry) {
		const r = s.requests.find(r => r.id === e.request)!;
		expected = {
			run: r.runId!,
			request: r.id,
			ids: (s.conversation.emittedInputs ?? [])
				.filter(x => !x.settled && x.run === r.runId && r.context.includes(x.id))
				.map(x => x.id),
			next: null,
		};
		if (JSON.stringify(s.items) !== JSON.stringify(a.items) || JSON.stringify(s.queues) !== JSON.stringify(a.queues))
			return ["X2"];
	} else if (e.type === "model-call-start" && expected?.next === null) expected = { ...expected, next: e.id };
	else if (
		(e.type === "take" && expected?.next === e.request) ||
		e.type === "run-end" ||
		(e.type === "abort" && e.target !== "sides")
	)
		expected = undefined;
	return JSON.stringify(expected) === JSON.stringify(a.conversation.noStartRetry) ? [] : ["X2"];
}
