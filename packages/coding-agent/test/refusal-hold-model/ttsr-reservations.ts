import type { State, Event } from "./refusal-hold-model";
export interface TtsrReservations {
	next: number;
	pending: string[];
	tokens: { id: number; rules: string[]; item: string | null; released: boolean }[];
}
export const initialTtsr = (): TtsrReservations => ({ next: 1, pending: [], tokens: [] });
export type TtsrEvent =
	| { type: "ttsr-match"; rules: string[] }
	| { type: "ttsr-reserve"; rules: string[]; item: string }
	| { type: "ttsr-release"; token: number; rules: string[] };
export function ttsrReason(s: State, e: TtsrEvent): string | undefined {
	if (new Set(e.rules).size !== e.rules.length) return "TTSR rules must be distinct";
	if (
		e.type === "ttsr-reserve" &&
		(!e.rules.length ||
			e.rules.some(r => !s.ttsr.pending.includes(r)) ||
			!s.items.some(i => i.id === e.item && i.customType === "ttsr-injection"))
	)
		return "TTSR reservation needs matched rules and its real injection item";
	if (e.type === "ttsr-release" && !s.ttsr.tokens.some(t => t.id === e.token)) return "TTSR callback token unknown";
}
export function applyTtsr(s: State, e: TtsrEvent): void {
	if (e.type === "ttsr-match") {
		for (const r of e.rules)
			if (!s.ttsr.pending.includes(r) && !s.ttsr.tokens.some(t => !t.released && t.rules.includes(r)))
				s.ttsr.pending.push(r);
		return;
	}
	if (e.type === "ttsr-reserve") {
		s.ttsr.tokens.push({ id: s.ttsr.next++, rules: [...e.rules], item: e.item, released: false });
		s.ttsr.pending = s.ttsr.pending.filter(r => !e.rules.includes(r));
		return;
	}
	const token = s.ttsr.tokens.find(t => t.id === e.token)!;
	token.rules = token.rules.filter(r => !e.rules.includes(r));
	token.released = !token.rules.length;
}
export function settleTtsr(s: State): void {
	for (const t of s.ttsr.tokens) {
		const i = t.item && s.items.find(i => i.id === t.item);
		if (i && (i.recorded || i.fate.tag === "vanished")) t.released = true;
	}
}
export function checkTtsr(before: State, e: Event, after: State): string[] {
	if (!["ttsr-match", "ttsr-reserve", "ttsr-release"].includes(e.type)) {
		const expected = {
			...before.ttsr,
			pending: [...before.ttsr.pending],
			tokens: before.ttsr.tokens.map(t => {
				const item = t.item && after.items.find(i => i.id === t.item);
				return {
					...t,
					rules: [...t.rules],
					released: t.released || (!!item && (item.recorded || item.fate.tag === "vanished")),
				};
			}),
		};
		return JSON.stringify(expected) === JSON.stringify(after.ttsr) ? [] : ["R1"];
	}
	const x = e as TtsrEvent,
		expected = structuredClone(before.ttsr);
	if (x.type === "ttsr-match") {
		for (const r of x.rules)
			if (!expected.pending.includes(r) && !expected.tokens.some(t => !t.released && t.rules.includes(r)))
				expected.pending.push(r);
	} else if (x.type === "ttsr-reserve") {
		expected.tokens.push({ id: expected.next++, rules: [...x.rules], item: x.item, released: false });
		expected.pending = expected.pending.filter(r => !x.rules.includes(r));
	} else {
		const t = expected.tokens.find(t => t.id === x.token);
		if (!t) return ["R1"];
		t.rules = t.rules.filter(r => !x.rules.includes(r));
		t.released = !t.rules.length;
	}
	if (
		JSON.stringify(expected) !== JSON.stringify(after.ttsr) ||
		JSON.stringify(before.items) !== JSON.stringify(after.items) ||
		before.requests.length !== after.requests.length
	)
		return ["R1"];
	return [];
}
