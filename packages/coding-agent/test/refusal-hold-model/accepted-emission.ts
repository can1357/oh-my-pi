import type { State, Event } from "./refusal-hold-model";
export interface AcceptedEmission {
	request: string;
	ids: string[];
}
export function syncAcceptedEmissions(s: State, e: Event): void {
	if (e.type === "input-settled" && e.outcome === "accepted") {
		const request = s.run!.pending!,
			old = s.conversation.acceptedEmissions?.find(x => x.request === request);
		s.conversation.acceptedEmissions = [
			...(s.conversation.acceptedEmissions ?? []).filter(x => x.request !== request),
			{ request, ids: [...new Set([...(old?.ids ?? []), ...e.ids])] },
		];
	}
	if ((e.type === "take" || e.type === "live-accept") && s.conversation.acceptedEmissions)
		s.conversation.acceptedEmissions = s.conversation.acceptedEmissions.filter(x => x.request !== e.request);
}
export function checkAcceptedEmissions(s: State, e: Event, a: State): string[] {
	let expected = s.conversation.acceptedEmissions;
	if (e.type === "input-settled" && e.outcome === "accepted") {
		const r = s.requests.find(r => r.id === s.run?.pending)!,
			previous = expected?.find(x => x.request === r.id);
		expected = [
			...(expected ?? []).filter(x => x.request !== r.id),
			{ request: r.id, ids: [...new Set([...(previous?.ids ?? []), ...e.origins!.map(o => o.id)])] },
		];
	}
	if ((e.type === "take" || e.type === "live-accept") && expected)
		expected = expected.filter(x => x.request !== e.request);
	return JSON.stringify(expected) === JSON.stringify(a.conversation.acceptedEmissions) ? [] : ["X2"];
}
export function acceptedEmissionReason(s: State, e: Event): string | undefined {
	if (e.type === "input-settled" && e.outcome === "accepted") {
		const pending = s.requests.filter(
			r => r.runId === s.run?.id && r.target !== "side" && r.status === "started" && !r.settled,
		);
		if (
			pending.length !== 1 ||
			pending[0].id !== s.run?.pending ||
			pending[0].refusalGeneration !== null ||
			e.ids.some(id => !pending[0].context.includes(id))
		)
			return "Accepted input emission needs exactly one pending stream of its loop";
	}
	const pending = s.conversation.acceptedEmissions;
	if (!pending?.length) return;
	if (!["input-settled", "entry-appended", "entry-bound", "record-saved", "take", "live-accept"].includes(e.type))
		return "Accepted input emission and its take are one synchronous source callback";
	if (e.type === "input-settled" && e.outcome !== "accepted")
		return "Accepted input emission and its take are one synchronous source callback";
	if ((e.type === "take" || e.type === "live-accept") && !pending.some(p => p.request === e.request))
		return "Accepted input emission and its take are one synchronous source callback";
}
