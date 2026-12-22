import type { State, Event } from "./refusal-hold-model";
export interface RolloverShape {
	request: boolean;
	interjection: boolean;
	tokens: number;
}
export function rolloverReplay(s: State, e: Extract<Event, { type: "compact-history" }>): string[] {
	if (e.replayBudget === undefined || e.nativeReplacement) return [];
	const interjections: string[] = [];
	let request: string | undefined;
	for (const id of [...s.transcript].reverse()) {
		const i = s.items.find(i => i.id === id)!;
		if (!i.rollover?.request) continue;
		if (!i.rollover.interjection) {
			if (e.summarized.includes(id)) request = id;
			break;
		}
		if (e.summarized.includes(id)) interjections.unshift(id);
	}
	let remaining = e.replayBudget,
		first = interjections.length;
	for (let n = interjections.length - 1; n >= 0 && remaining > 0; n--) {
		const cost = s.items.find(i => i.id === interjections[n])!.rollover!.tokens;
		if (cost > remaining) break;
		first = n;
		remaining -= cost;
	}
	return [...(request ? [request] : []), ...interjections.slice(first)];
}
export function checkRollover(before: State, e: Event, after: State): string[] {
	if (e.type !== "compact-history" || e.replayBudget === undefined) return [];
	const candidates = before.transcript.filter(id => before.items.find(i => i.id === id)!.rollover?.request),
		latest = [...candidates].reverse().find(id => !before.items.find(i => i.id === id)!.rollover!.interjection),
		start = latest ? candidates.indexOf(latest) : -1;
	const interjections = candidates.slice(start + 1).filter(id => e.summarized.includes(id));
	let total = 0,
		prefix = interjections.length;
	for (let n = interjections.length - 1; n >= 0; n--) {
		if (total >= e.replayBudget) break;
		total += before.items.find(i => i.id === interjections[n])!.rollover!.tokens;
		if (total > e.replayBudget) break;
		prefix = n;
	}
	const expected = e.nativeReplacement
			? []
			: [...(latest && e.summarized.includes(latest) ? [latest] : []), ...interjections.slice(prefix)],
		entry = after.entryHistory.find(x => x.id === e.summary);
	return entry?.type === "compaction" && JSON.stringify(entry.replay) === JSON.stringify(expected) ? [] : ["P2"];
}
