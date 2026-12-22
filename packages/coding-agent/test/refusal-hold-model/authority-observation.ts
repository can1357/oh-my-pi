import type { State, Item, Fate, Request } from "./refusal-hold-model";
export const baseFate = (f: Fate) =>
	f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f;
export function bound(i: Item): boolean {
	const f = baseFate(i.fate);
	return (
		!!f &&
		((f.tag === "entry" && f.phase !== "cancelled-setup" && f.triggerTurn !== false && f.lease !== "active") ||
			(f.tag === "history" && !f.parked && f.source === "entry" && f.lease === "live"))
	);
}
export function stampedEntry(i: Item): boolean {
	const f = baseFate(i.fate);
	return (
		bound(i) && f?.tag !== "held" && !(f?.tag === "history" && f.source === "held") && i.originKind !== "automatic"
	);
}
export function stampEntry(i: Item): Request["authority"][number] {
	return {
		id: i.id,
		authority: i.originKind === "automatic" ? "none" : i.originKind,
		entryGeneration: i.entryGeneration,
		valid: stampedEntry(i),
	};
}
export function setup(i: Item): boolean {
	const f = baseFate(i.fate);
	return (
		!!f &&
		f.tag !== "history" &&
		["setup", "ready", "possibly-cancelled-setup"].includes(f.phase) &&
		f.custody.type === "entered"
	);
}
export function invalidated(i: Item): number | null {
	const f = baseFate(i.fate);
	return i.fate.tag === "reserved"
		? i.fate.refusal
		: f?.tag === "held"
			? f.hold
			: f?.tag === "history" && f.lease === "refused"
				? (f.withdrawal ?? 0)
				: null;
}
export function readyInput(i: Item): boolean {
	const f = baseFate(i.fate);
	return (
		!!f &&
		(f.tag === "history"
			? !f.parked && f.snapshotRun === undefined
			: f.phase === "ready" &&
				!["parked", "irc-snapshot"].includes(f.custody.type) &&
				!(f.custody.type === "queue" && ["idleWake", "deferredWake"].includes(f.custody.queue)))
	);
}
export function preparationCompanionOwner(s: State, id: string, kind: string): boolean {
	const owner = s.items.find(i => i.id === id),
		run = s.run;
	if (
		!owner ||
		owner.role !== "input" ||
		!["direct", "session-stop-continuation", "hidden-context"].includes(owner.source) ||
		owner.provenance ||
		!["memory-recall", "mode", "keyword", "attachment", "prelude"].includes(kind) ||
		owner.fate.tag === "vanished" ||
		baseFate(owner.fate)?.transcript !== s.transcriptGeneration ||
		invalidated(owner) !== null
	)
		return false;
	return (
		(!s.holding && setup(owner)) ||
		(baseFate(owner.fate)?.tag !== "history" &&
			(baseFate(owner.fate) as { custody?: { type: string } })?.custody?.type === "claim") ||
		(s.hiddenNextTurn.some(h => h.claim === id && h.status === "taken") && !s.holding) ||
		(!!run &&
			!run.refused &&
			(run.roots.includes(id) || run.prepared.includes(id)) &&
			(!s.holding || run.authority.some(a => a.valid)))
	);
}
export function derivedAvailable(s: State, i: Item): boolean {
	return (
		derivedOwner(s, i) ||
		(!!i.provenance && !i.provenance.operation && preparationCompanionOwner(s, i.provenance.owner, i.provenance.kind))
	);
}
export function derivedOwner(s: State, i: Item): boolean {
	const f = baseFate(i.fate),
		derived = !!i.provenance && (f?.tag === "derived" || (f?.tag === "history" && f.source === "derived"));
	if (!derived) return false;
	const owner = s.items.find(x => x.id === i.provenance!.owner);
	if (!owner) return false;
	const run = s.run,
		stamp = run?.authority.some(a => a.id === owner.id && a.valid),
		producer = i.provenance!.operation && s.sides.find(p => p.id === i.provenance!.operation);
	return (
		(stampedEntry(owner) || !!stamp) &&
		invalidated(owner) === null &&
		(!producer || producer.status !== "refused") &&
		(setup(owner) ||
			(!!run && !run.refused && (run.roots.includes(owner.id) || run.prepared.includes(owner.id) || !!stamp)))
	);
}
