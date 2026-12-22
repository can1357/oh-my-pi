import type { State, Event, Item } from "./refusal-hold-model";
const f = (i: Item) =>
	i.fate.tag === "reserved" ? i.fate.from : i.fate.tag === "vanished" || i.fate.tag === "spent" ? null : i.fate;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const custody = (i: Item) => {
	const x = f(i);
	return x?.tag !== "history" ? x?.custody : null;
};
export function checkCarry(before: State, e: Event, after: State): string[] {
	for (const old of before.items) {
		const next = after.items.find(i => i.id === old.id);
		if (!next) return ["C3"];
		let delivery = old.deliveries,
			carry = old.carriedCount;
		if (e.type === "take" || e.type === "live-accept") {
			const r = before.requests.find(r => r.id === e.request);
			if (
				r?.status === "started" &&
				(r.ids.includes(old.id) ||
					before.conversation.acceptedEmissions?.some(p => p.request === r.id && p.ids.includes(old.id)))
			) {
				if (e.type === "live-accept" || !delivery) delivery++;
				if (
					r.markers.find(m => m.id === old.id)?.heldGeneration !== null &&
					r.markers.some(m => m.id === old.id && m.heldGeneration !== null)
				)
					carry++;
			}
		}
		if (next.deliveries !== delivery || next.carriedCount !== carry) return ["C3"];
	}
	for (const batch of after.carryBatches.filter(b => !before.carryBatches.some(x => x.id === b.id))) {
		if (
			batch.ids.some(id => {
				const old = before.items.find(i => i.id === id),
					x = old && f(old);
				return x && x.tag !== "history" && !!x.carry;
			})
		)
			return ["C3"];
		if (
			batch.sources.some(x => !same(x.fate, before.items.find(i => i.id === x.id)?.fate)) ||
			new Set(batch.ids).size !== batch.ids.length ||
			batch.ids.some(id => !batch.sources.some(x => x.id === id))
		)
			return ["C3"];
		const held = before.items
			.filter(i => custody(i)?.type === "irc-held")
			.sort((a, b) => (custody(a) as { order: number }).order - (custody(b) as { order: number }).order)
			.map(i => i.id);
		if (
			!same(batch.ircBefore, held) ||
			!same(batch.nextBefore, before.queues.nextTurn) ||
			!same(batch.yieldBefore, before.queues.yield)
		)
			return ["C3"];
		const grouped: string[][] = [];
		for (const id of batch.ids) {
			const i = before.items.find(i => i.id === id)!,
				x = f(i),
				kind = x?.tag !== "history" ? x?.origin?.kind : null,
				yieldEntry = x?.tag !== "history" && x?.origin?.queue === "yield";
			if (yieldEntry) {
				const existing = grouped.find(g => {
					const j = f(before.items.find(i => i.id === g[0])!);
					return j?.tag !== "history" && j?.origin?.queue === "yield" && j?.origin?.kind === kind;
				});
				if (existing) existing.push(id);
				else grouped.push([id]);
			} else grouped.push([id]);
		}
		if (!same(batch.wire, grouped)) return ["C3"];
		for (const id of batch.ids) {
			const beforeItem = before.items.find(i => i.id === id)!,
				afterItem = after.items.find(i => i.id === id)!,
				a = f(beforeItem),
				b = f(afterItem);
			if (
				a &&
				a.tag !== "history" &&
				b &&
				b.tag !== "history" &&
				!a.carry &&
				(!b.carry || b.carry.batch !== batch.id || !same(b.carry.source, a.custody))
			)
				return ["C3"];
		}
	}
	if (e.type === "request-stop" || e.type === "request-end" || e.type === "turn-end-before-permission") {
		const request =
				e.type === "request-stop" || e.type === "request-end"
					? before.requests.find(r => r.id === e.request)
					: null,
			sourceIds = request?.ids ?? (e.type === "turn-end-before-permission" ? e.ids : []);
		const newly = sourceIds.filter(id => {
			const old = before.items.find(i => i.id === id)!,
				next = after.items.find(i => i.id === id)!,
				a = custody(old),
				b = custody(next);
			return a?.type === "boundary" && b?.type === "irc-held";
		});
		if (newly.length) {
			const prior = before.items
					.filter(i => custody(i)?.type === "irc-held" && !newly.includes(i.id))
					.sort((a, b) => (custody(a) as { order: number }).order - (custody(b) as { order: number }).order)
					.map(i => i.id),
				actual = after.items
					.filter(i => custody(i)?.type === "irc-held")
					.sort((a, b) => (custody(a) as { order: number }).order - (custody(b) as { order: number }).order)
					.map(i => i.id);
			if (!same(actual, [...newly, ...prior])) return ["C3"];
		}
	}
	if (e.type === "model-call-start") {
		const r = after.requests.find(r => r.id === e.id);
		if (r) {
			const expected: string[][] = [];
			for (const id of r.ids) {
				const old = before.items.find(i => i.id === id)!,
					x = f(old),
					yieldEntry = x?.tag !== "history" && x?.origin?.queue === "yield";
				if (yieldEntry) {
					const group = expected.find(g => {
						const j = f(before.items.find(i => i.id === g[0])!);
						return j?.tag !== "history" && j?.origin?.queue === "yield" && j?.origin?.kind === x.origin?.kind;
					});
					if (group) group.push(id);
					else expected.push([id]);
				} else expected.push([id]);
			}
			if (!same(r.wire, expected)) return ["C3"];
		}
	}
	if (
		[
			"abort",
			"run-end",
			"request-end",
			"request-stop",
			"continuation-end",
			"turn-end-before-permission",
			"yield-settle",
			"irc-restore-held",
		].includes(e.type)
	)
		for (const batch of before.carryBatches) {
			const restored = batch.ids.filter(id => {
				const old = before.items.find(i => i.id === id)!,
					next = after.items.find(i => i.id === id)!,
					a = custody(old),
					b = custody(next);
				return (
					!old.carriedCount &&
					!next.carriedCount &&
					a &&
					b &&
					!["queue", "irc-held"].includes(a.type) &&
					["queue", "irc-held"].includes(b.type)
				);
			});
			for (const id of restored) {
				const source = batch.sources.find(x => x.id === id),
					original = source && f({ ...before.items.find(i => i.id === id)!, fate: source.fate }),
					next = after.items.find(i => i.id === id)!,
					x = custody(next);
				if (!original || original.tag === "history" || !x) return ["C3"];
				if (
					(original.custody.type === "irc-held" && (x.type !== "irc-held" || x.lane !== original.custody.lane)) ||
					(original.custody.type === "queue" && (x.type !== "queue" || x.queue !== original.custody.queue)) ||
					f(next)?.hold !== original.hold
				)
					return ["C3"];
			}
			for (const [lane, order] of [
				["yield", batch.yieldBefore],
				["nextTurn", batch.nextBefore],
			] as const) {
				if (!restored.some(id => order.includes(id))) continue;
				const members = new Set([...before.queues[lane], ...restored]),
					expected = [
						...order.filter(id => members.has(id)),
						...before.queues[lane].filter(id => !order.includes(id)),
					];
				if (!same(after.queues[lane], expected)) return ["C3"];
			}
			if (restored.some(id => batch.ircBefore.includes(id))) {
				const current = after.items
						.filter(i => custody(i)?.type === "irc-held")
						.sort((a, b) => (custody(a) as { order: number }).order - (custody(b) as { order: number }).order)
						.map(i => i.id),
					members = new Set(current),
					fresh = before.items
						.filter(i => custody(i)?.type === "irc-held" && !batch.ircBefore.includes(i.id))
						.sort((a, b) => (custody(a) as { order: number }).order - (custody(b) as { order: number }).order)
						.map(i => i.id);
				if (!same(current, [...fresh, ...batch.ircBefore.filter(id => members.has(id))])) return ["C3"];
			}
		}
	return [];
}
