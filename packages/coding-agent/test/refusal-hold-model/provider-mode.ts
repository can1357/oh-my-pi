import type { State, Event, Item, Fate, Custody } from "./refusal-hold-model";
export function providerOnlyMode(i: Pick<Item, "customType">): boolean {
	return (
		i.customType === "vibe-mode-context" || i.customType === "plan-mode-context" || i.customType === "prewalk-plan"
	);
}
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
export function activeProviderModes(s: State): string[] {
	return s.items
		.filter(i => {
			const f = base(i.fate);
			return providerOnlyMode(i) && f && f.tag !== "history" && f.custody.type === "provider-mode";
		})
		.sort(
			(a, b) =>
				(base(a.fate) as { custody: Extract<Custody, { type: "provider-mode" }> }).custody.order -
				(base(b.fate) as { custody: Extract<Custody, { type: "provider-mode" }> }).custody.order,
		)
		.map(i => i.id);
}
export function modeCustody(s: State, id: string, context: string[] = []): Extract<Custody, { type: "provider-mode" }> {
	const orders = s.items.flatMap(i => {
		const f = base(i.fate);
		return f && f.tag !== "history" && f.custody.type === "provider-mode" ? [f.custody.order] : [];
	});
	return {
		type: "provider-mode",
		order: Math.max(-1, ...orders) + 1 + Math.max(0, context.indexOf(id)),
		next:
			context.slice(context.indexOf(id) + 1).find(id => !providerOnlyMode(s.items.find(i => i.id === id)!)) ?? null,
	};
}
export function projectProviderModes(s: State, history: string[]): string[] {
	const result = [...history];
	for (const id of activeProviderModes(s)) {
		const f = base(s.items.find(i => i.id === id)!.fate)!;
		if (f.tag === "history" || f.custody.type !== "provider-mode") continue;
		const at = f.custody.next === null ? -1 : result.indexOf(f.custody.next);
		result.splice(at < 0 ? result.length : at, 0, id);
	}
	return result;
}
export function checkProviderMode(before: State, e: Event, after: State): string[] {
	const live = after.items
		.flatMap(i => {
			const f = base(i.fate);
			return providerOnlyMode(i) && f && f.tag !== "history" && f.custody.type === "provider-mode"
				? [{ id: i.id, ...f.custody }]
				: [];
		})
		.sort((a, b) => a.order - b.order);
	const expected = after.providerHistory.filter(id => !live.some(m => m.id === id));
	for (const mode of live) {
		const at = mode.next === null ? -1 : expected.indexOf(mode.next);
		expected.splice(at < 0 ? expected.length : at, 0, mode.id);
	}
	if (JSON.stringify(expected) !== JSON.stringify(after.providerHistory)) return ["M1"];
	for (const i of after.items) {
		if (!providerOnlyMode(i)) continue;
		const f = base(i.fate);
		if (i.recorded || after.transcript.includes(i.id) || after.entryHistory.some(r => r.id === i.id)) return ["M1"];
		if (i.provenance && (i.carriedCount || (f?.hold !== null && f?.hold !== undefined))) return ["M1"];
	}
	if (e.type === "take" || e.type === "live-accept") {
		const request = before.requests.find(r => r.id === e.request);
		for (const id of request?.ids ?? []) {
			const old = before.items.find(i => i.id === id)!,
				next = after.items.find(i => i.id === id),
				f = next && base(next.fate);
			if (
				providerOnlyMode(old) &&
				(!f ||
					f.tag === "history" ||
					f.custody.type !== "provider-mode" ||
					f.hold !== null ||
					f.custody.next !==
						(request!.context
							.slice(request!.context.indexOf(id) + 1)
							.find(id => !providerOnlyMode(before.items.find(i => i.id === id)!)) ?? null))
			)
				return ["M1"];
		}
	}
	for (const old of before.items) {
		if (!providerOnlyMode(old)) continue;
		const f = base(old.fate);
		if (!f || f.tag === "history" || f.custody.type !== "provider-mode") continue;
		const next = after.items.find(i => i.id === old.id),
			g = next && base(next.fate);
		const removed =
			(e.type === "transcript-reset" && !e.rollback) ||
			e.type === "compact-history" ||
			(e.type === "queue-operation" && e.call.type === "mode-drop" && e.call.customType === old.customType);
		if (removed) {
			if (g && g.tag !== "history" && g.custody.type === "provider-mode") return ["M1"];
		} else if (
			!g ||
			g.tag === "history" ||
			g.custody.type !== "provider-mode" ||
			JSON.stringify(old.fate) !== JSON.stringify(next!.fate)
		)
			return ["M1"];
	}
	return [];
}
