import type { State, Event } from "./refusal-hold-model";
export interface TtsrSources {
	buckets: { id: string; bridged: boolean; rules: string[] }[];
	prose: string[];
	delivered: string[];
	retry: boolean;
}
export const initialTtsrSources = (): TtsrSources => ({ buckets: [], prose: [], delivered: [], retry: false });
export type TtsrSourceEvent =
	| { type: "ttsr-source"; action: "tool-match"; id: string; rules: string[]; bridged?: boolean }
	| { type: "ttsr-source"; action: "prose-match"; rules: string[] }
	| { type: "ttsr-source"; action: "tool-deliver" | "tool-cancel"; id: string }
	| { type: "ttsr-source"; action: "turn-end" | "retry-start" | "retry-cancel" | "prose-deliver" };
export function ttsrSourceReason(s: State, e: TtsrSourceEvent): string | undefined {
	if ("rules" in e && (new Set(e.rules).size !== e.rules.length || e.rules.some(r => !r)))
		return "TTSR source rules must be distinct names";
	if ((e.action === "tool-deliver" || e.action === "tool-cancel") && !s.ttsrSources.buckets.some(b => b.id === e.id))
		return "TTSR bucket callback requires its current call identity";
}
export function applyTtsrSource(s: State, e: TtsrSourceEvent): void {
	const t = s.ttsrSources;
	if (e.action === "tool-match") {
		let b = t.buckets.find(b => b.id === e.id);
		const reserved = new Set([
				...t.prose,
				...s.ttsr.tokens.filter(t => !t.released).flatMap(t => t.rules),
				...t.buckets.filter(b => b.id !== e.id).flatMap(b => b.rules),
			]),
			rules = e.rules.filter(r => !reserved.has(r) && !b?.rules.includes(r));
		if (rules.length) {
			if (!b) {
				b = { id: e.id, bridged: !!e.bridged, rules: [] };
				t.buckets.push(b);
			}
			b.rules.push(...rules);
		}
		return;
	}
	if (e.action === "prose-match") {
		for (const b of t.buckets) b.rules = b.rules.filter(r => !e.rules.includes(r));
		t.buckets = t.buckets.filter(b => b.rules.length);
		for (const r of e.rules)
			if (!t.prose.includes(r) && !s.ttsr.tokens.some(t => !t.released && t.rules.includes(r))) t.prose.push(r);
		return;
	}
	if (e.action === "tool-cancel" || e.action === "tool-deliver") {
		const b = t.buckets.find(b => b.id === e.id)!;
		if (e.action === "tool-deliver") for (const r of b.rules) if (!t.delivered.includes(r)) t.delivered.push(r);
		t.buckets = t.buckets.filter(b => b.id !== e.id);
		return;
	}
	if (e.action === "prose-deliver") {
		for (const r of t.prose) if (!t.delivered.includes(r)) t.delivered.push(r);
		t.prose = [];
		return;
	}
	if (e.action === "retry-start") {
		t.retry = true;
		return;
	}
	t.buckets = t.buckets.filter(b => b.bridged);
	if (e.action === "retry-cancel") {
		t.retry = false;
		t.prose = [];
	}
}
export function checkTtsrSource(before: State, e: Event, after: State): string[] {
	const a = before.ttsrSources,
		b = after.ttsrSources;
	if (e.type !== "ttsr-source") return JSON.stringify(a) === JSON.stringify(b) ? [] : ["R2"];
	if (
		JSON.stringify(before.items) !== JSON.stringify(after.items) ||
		JSON.stringify(before.requests) !== JSON.stringify(after.requests) ||
		before.generation !== after.generation ||
		before.holding !== after.holding
	)
		return ["R2"];
	const expected = structuredClone(a),
		reserved = before.ttsr.tokens.filter(t => !t.released).flatMap(t => t.rules);
	switch (e.action) {
		case "tool-match": {
			const old = expected.buckets.find(b => b.id === e.id),
				blocked = [
					...expected.prose,
					...reserved,
					...expected.buckets.filter(b => b.id !== e.id).flatMap(b => b.rules),
				],
				kept = e.rules.filter(r => !blocked.includes(r) && !old?.rules.includes(r));
			if (kept.length) {
				if (old) old.rules.push(...kept);
				else expected.buckets.push({ id: e.id, bridged: !!e.bridged, rules: kept });
			}
			break;
		}
		case "prose-match":
			expected.buckets = expected.buckets
				.map(b => ({ ...b, rules: b.rules.filter(r => !e.rules.includes(r)) }))
				.filter(b => b.rules.length);
			expected.prose = [...new Set([...expected.prose, ...e.rules.filter(r => !reserved.includes(r))])];
			break;
		case "tool-cancel":
		case "tool-deliver": {
			const bucket = expected.buckets.find(b => b.id === e.id);
			if (!bucket) return ["R2"];
			if (e.action === "tool-deliver") expected.delivered = [...new Set([...expected.delivered, ...bucket.rules])];
			expected.buckets = expected.buckets.filter(b => b.id !== e.id);
			break;
		}
		case "prose-deliver":
			expected.delivered = [...new Set([...expected.delivered, ...expected.prose])];
			expected.prose = [];
			break;
		case "retry-start":
			expected.retry = true;
			break;
		case "turn-end":
			expected.buckets = expected.buckets.filter(b => b.bridged);
			break;
		case "retry-cancel":
			expected.buckets = expected.buckets.filter(b => b.bridged);
			expected.prose = [];
			expected.retry = false;
			break;
	}
	return JSON.stringify(expected) === JSON.stringify(b) ? [] : ["R2"];
}
