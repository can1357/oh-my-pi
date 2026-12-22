import { predictMarks, type InputMarks } from "./emission-marks";
import type { State, Event } from "./refusal-hold-model";
export interface EmittedInput {
	id: string;
	run: number;
	requestFloor: number;
	settled: boolean;
	marks?: InputMarks;
	held?: boolean;
}
export type InputEmittedEvent = { type: "input-emitted"; run: number; ids: string[]; marks?: InputMarks[] };
export function emittedReason(s: State, e: Event): string | undefined {
	if (e.type !== "input-emitted") return;
	if (
		!s.run ||
		s.run.id !== e.run ||
		!e.ids.length ||
		new Set(e.ids).size !== e.ids.length ||
		e.ids.some(id => !s.items.some(i => i.id === id))
	)
		return "Input emission needs exact input identities of its observed loop";
	if (
		!e.marks ||
		e.marks.length !== e.ids.length ||
		e.marks.some(
			(m, n) =>
				m.id !== e.ids[n] ||
				typeof m.derived !== "boolean" ||
				typeof m.giveBack !== "boolean" ||
				typeof m.undeliveredQueued !== "boolean",
		)
	)
		return "Input emission needs exact ordered source marks";
	for (const mark of e.marks) {
		const expected = predictMarks(s, mark.id);
		if (
			mark.derived !== expected.derived ||
			mark.giveBack !== expected.giveBack ||
			mark.undeliveredQueued !== expected.undeliveredQueued
		)
			return `Input emission source marks disagree: observed ${JSON.stringify(mark)}, predicted ${JSON.stringify(expected)}`;
	}
}
export function syncEmitted(s: State, e: Event, before: State): void {
	if (e.type === "input-emitted") {
		let pending = (before.conversation.emittedInputs ?? []).some(x => x.run === e.run && !x.settled && x.held);
		for (const id of e.ids) {
			const mark = e.marks?.find(m => m.id === id) ?? predictMarks(before, id),
				i = before.items.find(i => i.id === id)!,
				held = pending || (!i.deliveries && (mark.derived || mark.giveBack || mark.undeliveredQueued === true));
			pending = held;
			if (!s.conversation.emittedInputs?.some(x => x.run === e.run && x.id === id))
				(s.conversation.emittedInputs ??= []).push({
					id,
					run: e.run,
					requestFloor: before.requests.length,
					settled: false,
					marks: { ...mark },
					held,
				});
		}
	}
	if (e.type === "input-settled")
		for (const id of e.ids) {
			const old = s.conversation.emittedInputs?.find(x => x.run === before.run?.id && x.id === id);
			if (old) old.settled = true;
		}
}
export function checkEmitted(s: State, e: Event, a: State): string[] {
	if (emittedReason(s, e)) return ["X2"];
	let expected = s.conversation.emittedInputs?.map(x => ({ ...x }));
	if (e.type === "input-emitted") {
		let pending = (s.conversation.emittedInputs ?? []).some(x => x.run === e.run && !x.settled && x.held);
		for (const id of e.ids) {
			const mark = e.marks!.find(m => m.id === id)!,
				i = s.items.find(i => i.id === id)!,
				held = pending || (!i.deliveries && (mark.derived || mark.giveBack || mark.undeliveredQueued === true));
			pending = held;
			if (!expected?.some(x => x.id === id && x.run === e.run))
				(expected ??= []).push({
					id,
					run: e.run,
					requestFloor: s.requests.length,
					settled: false,
					marks: { ...mark },
					held,
				});
		}
	}
	if (e.type === "input-settled")
		for (const x of expected ?? []) if (x.run === s.run?.id && e.ids.includes(x.id)) x.settled = true;
	return JSON.stringify(expected) === JSON.stringify(a.conversation.emittedInputs) ? [] : ["X2"];
}
