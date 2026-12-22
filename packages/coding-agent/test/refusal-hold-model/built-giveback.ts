import { rawItem, settle, type State, type Event, type Fate } from "./refusal-hold-model";
export type BuiltGivebackEvent = Extract<Event, { type: "drain-discard-built" }>;
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
export function givebackReason(s: State, e: BuiltGivebackEvent): string | undefined {
	if (!e.ids) return;
	const d = s.boundaryDrains.find(d => d.id === e.drain),
		ids = e.ids;
	if (
		!s.run ||
		!d ||
		d.runId !== s.run.id ||
		!ids.length ||
		new Set(ids).size !== ids.length ||
		ids.some(id => {
			const i = s.items.find(i => i.id === id),
				f = i && base(i.fate);
			return (
				!i ||
				!f ||
				f.tag === "history" ||
				f.custody.type !== "boundary" ||
				!d.built.includes(id) ||
				!(f.producer?.source === "step" || f.origin?.queue === "aside" || f.origin?.queue === "interrupt") ||
				i.deliveries ||
				i.recorded
			);
		})
	)
		return "Built give-back needs its exact unsent IRC or step boundary records";
}
export function applyGiveback(s: State, e: BuiltGivebackEvent): void {
	for (const id of [...e.ids!].reverse()) {
		const f = base(rawItem(s, id).fate)!;
		if (f.tag === "history") continue;
		if (f.producer) {
			settle(s, [id], { type: "custody", custody: { type: "producer", ...f.producer } });
			if (s.run?.refused) settle(s, [id], { type: "refusal", generation: s.generation });
		} else if (s.run?.refused) settle(s, [id], { type: "irc-refused-return", generation: s.generation });
		else settle(s, [id], { type: "enqueue", origin: { ...f.origin!, index: 0 }, front: true });
	}
	if (s.run) {
		s.run.boundary = s.run.boundary.filter(id => !e.ids!.includes(id));
		if (s.run.endingInputs) s.run.endingInputs = s.run.endingInputs.filter(id => !e.ids!.includes(id));
	}
}
export function checkGiveback(s: State, e: BuiltGivebackEvent, a: State): string[] {
	if (givebackReason(s, e)) return ["O2"];
	if (!e.ids) return [];
	if (
		s.run?.endingInputs &&
		JSON.stringify(a.run?.endingInputs) !== JSON.stringify(s.run.endingInputs.filter(id => !e.ids!.includes(id)))
	)
		return ["O2"];
	for (const id of e.ids) {
		const old = rawItem(s, id),
			n = rawItem(a, id),
			f = base(old.fate),
			g = base(n.fate);
		if (
			!f ||
			f.tag === "history" ||
			!g ||
			g.tag === "history" ||
			n.recorded ||
			n.deliveries !== old.deliveries ||
			n.carriedCount !== old.carriedCount ||
			a.run?.boundary.includes(id)
		)
			return ["O2"];
		if (s.run?.refused ? g.hold !== (f.hold ?? s.generation) : g.hold !== f.hold) return ["O2"];
		if (f.producer) {
			if (g.custody.type !== "producer" || g.custody.source !== f.producer.source) return ["O2"];
		} else if (s.run?.refused) {
			if (g.custody.type !== "irc-held" || g.custody.lane !== f.origin?.queue) return ["O2"];
		} else if (g.custody.type !== "queue" || g.custody.queue !== f.origin?.queue) return ["O2"];
	}
	for (const lane of ["aside", "interrupt"] as const) {
		const returned = e.ids.filter(id => {
			const f = base(rawItem(s, id).fate);
			return f && f.tag !== "history" && f.origin?.queue === lane;
		});
		const want = s.run?.refused ? s.queues[lane] : [...returned, ...s.queues[lane]];
		if (JSON.stringify(a.queues[lane]) !== JSON.stringify(want)) return ["O2"];
	}
	return [];
}
