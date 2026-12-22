import { predictMarks } from "./emission-marks";
import { providerOnlyMode } from "./provider-mode";
import { rawItem, settle, type State, type Event, type Request } from "./refusal-hold-model";
export type InputOutcome = "direct" | "accepted" | "ended" | "refused" | "aborted";
export interface InputOrigin {
	id: string;
	originRequest?: string;
}
// request is accepted only by the historical fixture translator, never by raw transitions.
export type InputSettledEvent = {
	type: "input-settled";
	ids: string[];
	outcome?: InputOutcome;
	origins?: InputOrigin[];
	request?: string;
	call?: string;
};
export function inputOrigin(s: State, e: InputSettledEvent, id: string): Request | undefined {
	const origin = e.origins?.find(x => x.id === id)?.originRequest;
	return origin ? s.requests.find(r => r.id === origin) : undefined;
}
export function inputSettlementReason(s: State, e: Event): string | undefined {
	if (e.type !== "input-settled") return;
	if (
		e.request !== undefined ||
		!e.outcome ||
		!["direct", "accepted", "ended", "refused", "aborted"].includes(e.outcome) ||
		!e.origins ||
		e.origins.length !== e.ids.length ||
		e.origins.some((o, n) => o.id !== e.ids[n])
	)
		return "Input settlement needs its source outcome and exact per-item origins";
	if (!s.run || !e.ids.length || new Set(e.ids).size !== e.ids.length)
		return "Written seam needs its current unaccepted request";
	const run = s.run;
	for (const origin of e.origins) {
		const i = s.items.find(i => i.id === origin.id),
			first = s.requests.find(r => r.runId === run.id && r.target !== "side" && r.ids.includes(origin.id));
		const emitted = s.conversation.emittedInputs?.find(x => x.run === run.id && x.id === origin.id);
		if (!emitted) return "Input settlement needs its earlier observed loop emission";
		if (
			e.outcome === "direct" &&
			(emitted.held ??
				(() => {
					const marks = predictMarks(s, origin.id);
					return !i?.deliveries && (marks.derived || marks.giveBack || marks.undeliveredQueued === true);
				})())
		)
			return "Direct input emission cannot bypass derived or dequeued input hold";
		if (!first && s.requests.slice(emitted.requestFloor).some(r => r.runId === run.id && r.target !== "side"))
			return "Emitted input missing from every written request needs a harness origin";
		if (!i || i.fate.tag === "vanished" || origin.originRequest !== first?.id)
			return "Input settlement origin must name the first written request of its loop";
		if (!first && ![...run.roots, ...run.prepared, ...run.boundary].includes(i.id))
			return "Written seam needs its current unaccepted request";
		const fate = i.fate.tag === "reserved" ? i.fate.from : i.fate,
			unaccepted =
				i.fate.tag === "reserved"
					? i.fate.unaccepted
					: fate.tag !== "spent" && fate.tag !== "history"
						? fate.unaccepted
						: undefined;
		if (
			unaccepted === "detach" ||
			(fate.tag !== "history" &&
				fate.tag !== "spent" &&
				fate.custody.type === "extracted" &&
				fate.custody.operation === "detached")
		)
			return "Withdrawn input cannot emit settled events";
		if (unaccepted === "discard" && e.outcome !== "accepted" && !i.deliveries)
			return "Full-replaced input emits only after acceptance";
		if (
			(e.outcome === "refused" || e.outcome === "aborted") &&
			!i.deliveries &&
			fate.tag !== "history" &&
			fate.tag !== "spent" &&
			fate.custody.type === "boundary" &&
			(fate.producer?.source === "step" || fate.origin?.queue === "aside" || fate.origin?.queue === "interrupt")
		)
			return "Unaccepted built input returns through its give-back owner";
		const queued = predictMarks(s, i.id).undeliveredQueued === true;
		if ((e.outcome === "refused" || e.outcome === "aborted") && !i.deliveries && queued)
			return "Unaccepted queued or give-back input returns unsaved at refusal or abort";
		const marker = first?.markers.find(m => m.id === i.id);
		if (e.outcome !== "accepted" && marker?.heldGeneration != null && marker.carriedBefore === 0 && !i.deliveries)
			return "Input settlement cannot record an unaccepted addition carried for an earlier hold";
		if (
			e.outcome === "accepted" &&
			(!first ||
				!s.requests.some(
					r =>
						r.id === run.pending &&
						r.runId === run.id &&
						r.status === "started" &&
						r.context.includes(i.id) &&
						r.refusalGeneration === null,
				))
		)
			return "Accepted input emission needs its current unrefused request";
		if (e.outcome === "refused" && !run.refused) return "Refused input settlement needs its run refusal";
		if (e.outcome !== "accepted" && run.refused && i.provenance && !i.deliveries)
			return "Terminal refusal emits original input only; its companions are dropped";
	}
	const origins = [...new Set(e.origins.flatMap(o => (o.originRequest ? [o.originRequest] : [])))];
	for (const id of origins) {
		const r = s.requests.find(r => r.id === id)!;
		const actual = e.ids.filter(x => e.origins!.find(o => o.id === x)?.originRequest === id);
		if (JSON.stringify(r.context.filter(x => actual.includes(x))) !== JSON.stringify(actual))
			return "Written seam IDs must equal its final model-call input";
	}
}
export function pendingEmissionReason(s: State, e: Event): string | undefined {
	if (e.type !== "model-call-start" || e.target !== "run") return;
	const pending = s.conversation.inputEmissions?.filter(x => x.pending && x.runId === s.run?.id) ?? [];
	if (pending.some(x => !e.ids.includes(x.id))) return "Written seam IDs must equal its final model-call input";
}
export function applyInputSettlement(s: State, e: InputSettledEvent): void {
	const accepted = e.outcome === "accepted",
		terminal = e.outcome === "refused" && !!s.run?.refused;
	const ids = e.ids.filter(id => {
		const i = rawItem(s, id),
			f = i.fate.tag === "reserved" ? i.fate.from : i.fate;
		return (
			(terminal || !i.recorded || !s.transcript.includes(id)) &&
			(accepted || !(s.run?.handedBack?.includes(id) && !i.deliveries)) &&
			f.tag !== "vanished" &&
			f.tag !== "spent" &&
			(terminal || accepted || f.hold === null || i.deliveries > 0) &&
			(terminal || accepted || !(i.fate.tag === "reserved" && i.fate.refusal !== null))
		);
	});
	for (const id of e.ids) {
		const r = inputOrigin(s, e, id),
			previous = s.conversation.inputEmissions?.find(x => x.id === id),
			detached = !r && s.abortBarrier?.runId === s.run!.id;
		const next = {
			id,
			request: r?.id ?? null,
			epoch: s.conversation.saveEpoch ?? 0,
			runId: s.run!.id,
			...(!r && !detached ? { pending: true } : {}),
		};
		if (previous) Object.assign(previous, next);
		else (s.conversation.inputEmissions ??= []).push(next);
	}
	const held = ids.filter(id => terminal && !rawItem(s, id).deliveries),
		plain = ids.filter(id => !held.includes(id));
	if (held.length)
		settle(s, held, {
			type: "record-held",
			ids: held,
			generation:
				s.requests.find(r => r.runId === s.run!.id && r.refusalGeneration !== null)?.refusalGeneration ??
				s.generation,
		});
	if (plain.length)
		settle(s, plain, {
			type: "record",
			ids: plain,
			lease: "live",
			acceptedRequest: accepted ? (s.run?.pending ?? undefined) : undefined,
		});
}
export function checkInputSettlement(s: State, e: Event, a: State): string[] {
	if (e.type !== "input-settled") return [];
	if (inputSettlementReason(s, e)) return ["X2"];
	for (const id of e.ids) {
		const i = s.items.find(i => i.id === id)!,
			n = a.items.find(i => i.id === id)!;
		if (i.deliveries !== n.deliveries || i.carriedCount !== n.carriedCount) return ["X2"];
		if (
			(e.outcome === "accepted" || i.deliveries > 0) &&
			!providerOnlyMode(i) &&
			(!n.recorded ||
				a.transcript.filter(x => x === id).length !== 1 ||
				a.entryHistory.filter(x => x.id === id).length !== 1 ||
				a.conversation.selected.filter(x => x === id).length !== 1)
		)
			return ["X2"];
	}
	return [];
}
