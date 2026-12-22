import type { State, Event, Fate } from "./refusal-hold-model";
export function publishedSideHistory(s: State, id: string): boolean {
	const i = s.items.find(i => i.id === id),
		f = i?.fate;
	return (
		!!i &&
		i.role === "side" &&
		i.recorded &&
		f?.tag === "history" &&
		f.transcript === s.transcriptGeneration &&
		s.transcript.includes(id) &&
		s.entryHistory.some(e => e.id === id && e.recordId === i.recordId)
	);
}
export function publicationIds(e: Event): string[] {
	return e.type === "transcript-reset" ? (e.publish?.ids ?? []) : [];
}
export function publicationReason(s: State, e: Extract<Event, { type: "transcript-reset" }>): string | undefined {
	if (!e.publish) return;
	const op = s.sides.find(op => op.id === e.publish?.sideId),
		ids = e.publish.ids;
	if (
		e.rollback ||
		!op ||
		op.status !== "sent" ||
		op.roundPhase !== "finished" ||
		!op.owner ||
		!s.requests.some(r => r.sideId === op.id && r.status === "accepted") ||
		!ids.length ||
		new Set(ids).size !== ids.length ||
		ids.some(id => !e.history.includes(id))
	)
		return "Side publication needs its accepted finished operation";
	if (e.kind === "navigate-tree" && op.kind === "branch-summary") {
		if (ids.length !== 1) return "Branch publication needs only its summary";
		const i = s.items.find(i => i.id === ids[0]);
		if (i?.provenance?.operation !== op.id || i.provenance.kind !== "branch-summary")
			return "Branch publication needs only its summary";
	} else if (e.kind === "btw" && op.kind === "ephemeral-turn") {
		const question = s.items.find(i => i.id === op.owner),
			answer = s.items.find(i => i.id === ids[1]);
		if (
			ids.length !== 2 ||
			ids[0] !== op.owner ||
			question?.role !== "side" ||
			question.originKind !== "explicit" ||
			answer?.provenance?.operation !== op.id ||
			answer.provenance.kind !== "btw-answer"
		)
			return "BTW publication needs its same explicit question and answer";
	} else return "Side result cannot publish on this reset";
	if (JSON.stringify(e.history.slice(-ids.length)) !== JSON.stringify(ids))
		return "Side publication must follow selected history in source order";
}
export function checkPublication(s: State, e: Event, a: State): string[] {
	if (e.type !== "transcript-reset" || !e.publish) return [];
	if (publicationReason(s, e)) return ["S4"];
	for (const id of e.publish.ids) {
		const old = s.items.find(i => i.id === id),
			next = a.items.find(i => i.id === id),
			f = next?.fate as Fate | undefined;
		if (
			!old ||
			!next ||
			!next.recorded ||
			f?.tag !== "history" ||
			f.transcript !== a.transcriptGeneration ||
			old.id !== next.id ||
			old.recordId !== next.recordId ||
			old.originKind !== next.originKind ||
			old.entryGeneration !== next.entryGeneration ||
			old.role !== next.role ||
			old.deliveries !== next.deliveries ||
			old.carriedCount !== next.carriedCount ||
			a.transcript.filter(x => x === id).length !== 1
		)
			return ["S4"];
	}
	return [];
}
