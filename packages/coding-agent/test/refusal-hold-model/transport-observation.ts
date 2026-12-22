import type { State, Event, Request } from "./refusal-hold-model";
export interface TransportEvidence {
	attempts: number;
	admitted: number;
	lastAdmitted: boolean;
	dispatched: boolean;
	payloads: number;
}
export const initialTransport = (): TransportEvidence => ({
	attempts: 0,
	admitted: 0,
	lastAdmitted: false,
	dispatched: false,
	payloads: 0,
});
export function transportReason(s: State, e: Event): string | undefined {
	if (e.type === "take") {
		const r = s.requests.find(r => r.id === e.request);
		if (r?.transport && !r.transport.payloads) return "Observed transport cannot accept before its admitted payload";
		return;
	}
	if (e.type !== "payload-sent" || !e.phase) return;
	const r = s.requests.find(r => r.id === e.request);
	if (!r || !r.transport) return "Transport phase needs an opted-in request snapshot";
	const ended =
		r.settled ||
		(r.target === "side"
			? !!r.sideId && s.sides.some(o => o.id === r.sideId && (o.status === "refused" || o.status === "cancelled"))
			: !s.run || s.run.id !== r.runId || s.run.refused);
	if (ended) return "Transport attempt outlived its unrefused owner";
	if (e.phase === "attempt" && e.admitted === undefined) return "Transport attempt must report admission";
	if (e.phase === "dispatch" && (!r.transport.lastAdmitted || r.transport.dispatched))
		return "Dispatch fires once and only after admitted transport";
	if (e.phase === "payload" && (!r.transport.lastAdmitted || !r.transport.dispatched))
		return "Payload needs admitted and dispatched transport";
}
export function applyTransport(r: Request, e: Extract<Event, { type: "payload-sent" }>): boolean {
	if (!e.phase) return false;
	const t = r.transport!;
	if (e.phase === "attempt") {
		t.attempts++;
		t.lastAdmitted = e.admitted === true;
		t.admitted += Number(t.lastAdmitted);
	} else if (e.phase === "dispatch") t.dispatched = true;
	else {
		t.payloads++;
		t.lastAdmitted = false;
	}
	return e.phase !== "payload";
}
export function checkTransport(before: State, e: Event, after: State): string[] {
	if (e.type === "take") {
		const r = before.requests.find(r => r.id === e.request);
		if (r?.transport && !r.transport.payloads) return ["X1"];
	}
	if (e.type === "payload-sent" && e.phase) {
		const r = before.requests.find(r => r.id === e.request),
			t = r?.transport,
			ended =
				!r ||
				r.settled ||
				(r.target === "side"
					? before.sides.some(o => o.id === r.sideId && ["refused", "cancelled"].includes(o.status))
					: !before.run || before.run.id !== r.runId || before.run.refused);
		if (
			!t ||
			ended ||
			(e.phase === "attempt" && e.admitted === undefined) ||
			(e.phase === "dispatch" && (!t.lastAdmitted || t.dispatched)) ||
			(e.phase === "payload" && (!t.lastAdmitted || !t.dispatched))
		)
			return ["X1"];
	}
	for (const old of before.requests) {
		const next = after.requests.find(r => r.id === old.id);
		if (!next) return ["X1"];
		if (!old.transport) continue;
		const expected = { ...old.transport };
		if (e.type === "payload-sent" && e.request === old.id && e.phase) {
			if (e.phase === "attempt") {
				expected.attempts++;
				expected.lastAdmitted = e.admitted === true;
				expected.admitted += Number(e.admitted === true);
			} else if (e.phase === "dispatch") expected.dispatched = true;
			else {
				expected.payloads++;
				expected.lastAdmitted = false;
			}
		}
		if (JSON.stringify(next.transport) !== JSON.stringify(expected)) return ["X1"];
	}
	return [];
}
