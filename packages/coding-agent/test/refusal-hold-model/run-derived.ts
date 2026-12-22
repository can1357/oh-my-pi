import type { State, Event, Item, Fate } from "./refusal-hold-model";
export type RunDerivedEvent = {
	type: "derived";
	id: string;
	owner: { run: number };
	producer?: never;
	kind: "step-notice" | "delivery-guide" | "prelude" | "memory-recall";
	customType?: string;
	display: boolean;
	content?: Item["content"];
	expiry: "drop" | "record";
};
export function isRunDerived(e: Event): e is RunDerivedEvent {
	return e.type === "derived" && typeof e.owner !== "string";
}
export function runDerivedReason(s: State, e: RunDerivedEvent): string | undefined {
	if (!s.run || s.run.id !== e.owner.run || !s.run.streaming || s.run.refused || s.run.pending)
		return "Boundary notice needs its current unrefused run";
	if (
		e.producer ||
		!["step-notice", "delivery-guide", "prelude", "memory-recall"].includes(e.kind) ||
		!["drop", "record"].includes(e.expiry)
	)
		return "Run-owned derived input must be boundary context, never a carry";
}
export function runDerivedUseReason(s: State, e: Event): string | undefined {
	const ids = e.type === "model-call-start" || e.type === "claim" ? e.ids : e.type === "enqueue" ? [e.id] : [];
	if (
		ids.some(id => {
			const i = s.items.find(i => i.id === id);
			return (
				i?.runOwner !== undefined &&
				(e.type !== "model-call-start" || e.target !== "run" || !s.run || s.run.id !== i.runOwner || s.run.refused)
			);
		})
	)
		return "Boundary notice cannot leave its owning run request";
}
export function applyRunDerived(s: State, e: RunDerivedEvent): void {
	s.items.push({
		runOwner: e.owner.run,
		runDerivedKind: e.kind,
		queueStamp: null,
		peer: false,
		receipt: false,
		receiptState: "none",
		yieldOutside: false,
		skipIdle: false,
		id: e.id,
		recordId: e.id,
		rawText: e.id,
		chipText: e.id,
		customType: e.customType ?? null,
		originKind: "automatic",
		role: "input",
		entryGeneration: s.generation,
		content: e.content ?? "custom",
		source: "direct",
		attribution: "agent",
		display: e.display,
		provenance: null,
		fate: {
			tag: "derived",
			phase: "ready",
			transcript: s.transcriptGeneration,
			origin: null,
			hold: null,
			reentry: false,
			custody: { type: "entered" },
		},
		deliveries: 0,
		carriedCount: 0,
		recorded: false,
		touchedGenerations: [],
	});
}
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
export function checkRunDerived(s: State, e: Event, a: State): string[] {
	if (
		!isRunDerived(e) &&
		a.items.some(
			i => !s.items.some(old => old.id === i.id) && (i.runOwner !== undefined || i.runDerivedKind !== undefined),
		)
	)
		return ["RD1"];
	if (runDerivedUseReason(s, e)) return ["RD1"];
	if (isRunDerived(e)) {
		if (runDerivedReason(s, e)) return ["RD1"];
		const i = a.items.find(i => i.id === e.id),
			f = i && base(i.fate);
		if (
			!i ||
			i.runOwner !== e.owner.run ||
			i.runDerivedKind !== e.kind ||
			i.provenance ||
			i.originKind !== "automatic" ||
			i.entryGeneration !== s.generation ||
			i.role !== "input" ||
			i.content !== (e.content ?? "custom") ||
			i.customType !== (e.customType ?? null) ||
			i.display !== e.display ||
			i.deliveries ||
			i.carriedCount ||
			i.recorded ||
			f?.tag !== "derived" ||
			f.hold !== null ||
			f.custody.type !== "entered"
		)
			return ["RD1"];
	}
	for (const i of s.items) {
		const n = a.items.find(n => n.id === i.id),
			f = base(i.fate);
		if (!n || n.runOwner !== i.runOwner || n.runDerivedKind !== i.runDerivedKind) return ["RD1"];
		if (i.runOwner === undefined) continue;
		const g = base(n.fate);
		if (n.carriedCount || (g?.hold !== null && g?.hold !== undefined)) return ["RD1"];
		if (i.recorded || i.deliveries || !f || f.tag === "history") continue;
		const r =
			i.fate.tag === "reserved"
				? s.requests.find(r => r.id === (i.fate as Extract<Fate, { tag: "reserved" }>).request)
				: undefined;
		const ending =
			((e.type === "request-end" || e.type === "request-stop") && r?.id === e.request) ||
			(e.type === "turn-end-before-permission" && e.ids.includes(i.id)) ||
			(((e.type === "abort" && e.target !== "sides") || e.type === "run-end") && s.run?.id === i.runOwner);
		const refusal =
			e.type === "refusal" &&
			e.accepted !== false &&
			(e.target === "run" || e.target === "claim") &&
			s.run?.id === i.runOwner;
		if (e.type === "refusal" && e.accepted !== false && !refusal && JSON.stringify(i) !== JSON.stringify(n))
			return ["RD1"];
		if (refusal && i.fate.tag !== "reserved" && n.fate.tag !== "vanished") return ["RD1"];
		if (ending) {
			const refused = !!s.run?.refused || (i.fate.tag === "reserved" && i.fate.refusal !== null);
			if (refused ? n.fate.tag !== "vanished" : !n.recorded) return ["RD1"];
		}
	}
	return [];
}
