import { checkGiveback } from "./built-giveback";
import { inspect, type State, type Event, type Item } from "./refusal-hold-model";
const f = (i: Item) =>
	i.fate.tag === "reserved" ? i.fate.from : i.fate.tag === "vanished" || i.fate.tag === "spent" ? null : i.fate;
const c = (i: Item) => {
	const x = f(i);
	return x?.tag !== "history" ? x?.custody : null;
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const ordered = (s: State, type: string) =>
	s.items
		.filter(i => c(i)?.type === type)
		.sort((a, b) => (c(a) as { order: number }).order - (c(b) as { order: number }).order);
export function specialScope(s: State, e: Event): Set<string> {
	let ids: string[] = [];
	switch (e.type) {
		case "yield-unregister": {
			const r = s.yieldRegistry.find(r => r.id === e.registration && r.active);
			ids = r
				? s.queues.yield.filter(id => {
						const x = f(s.items.find(i => i.id === id)!);
						return x?.tag !== "history" && x?.origin?.kind === r.kind;
					})
				: [];
			break;
		}
		case "irc-take-held":
			ids = ordered(s, "irc-held")
				.filter(i => f(i)?.hold !== null && (f(i)?.hold ?? Infinity) <= e.generation)
				.map(i => i.id);
			break;
		case "irc-restore-held":
			ids = [e.id, ...ordered(s, "irc-held").map(i => i.id)];
			break;
		case "irc-clear":
			ids = s.items
				.filter(i => {
					const x = c(i);
					return (
						x?.type === "irc-held" ||
						(x?.type === "queue" && ["interrupt", "aside", "deferredWake", "idleWake"].includes(x.queue))
					);
				})
				.map(i => i.id);
			break;
		case "irc-restore":
			ids = s.ircSnapshots.find(t => t.id === e.snapshot)?.entries.map(x => x.id) ?? [];
			ids.push(...ordered(s, "irc-held").map(i => i.id));
			break;
		case "yield-take":
			ids = s.queues.yield.filter(id => {
				const i = s.items.find(i => i.id === id)!,
					x = f(i);
				const r = s.yieldRegistry.find(r => r.active && r.kind === (x?.tag !== "history" ? x?.origin?.kind : null));
				if (e.mode === "idle" && s.wake.drainPaused) return false;
				return e.mode === "idle"
					? !(r?.skipIdle ?? i.skipIdle) && x?.hold === null
					: !(r?.outside ?? i.yieldOutside) && x?.hold !== null && (x?.hold ?? Infinity) <= (e.generation ?? -1);
			});
			break;
		case "yield-settle":
			ids = s.yieldDeliveries.find(d => d.id === e.delivery)?.ids ?? [];
			break;
		case "drain-discard-built":
			ids = e.ids ?? s.drains.find(d => d.id === e.drain)?.built ?? [];
			break;
		default:
			break;
	}
	return new Set(ids);
}
export function checkSpecial(before: State, e: Event, after: State): string[] {
	if (e.type === "drain-discard-built" && e.ids) return checkGiveback(before, e, after);
	if (
		![
			"yield-register",
			"yield-unregister",
			"irc-take-held",
			"irc-restore-held",
			"irc-clear",
			"irc-restore",
			"yield-take",
			"yield-settle",
			"drain-discard-built",
		].includes(e.type)
	)
		return [];
	const allowed = specialScope(before, e),
		get = (id: string) => after.items.find(i => i.id === id)!;
	if (after.items.length !== before.items.length) return ["O2"];
	for (const i of before.items) {
		const j = get(i.id);
		const failed = e.type === "yield-settle" && e.outcome === "failed" && allowed.has(i.id);
		if (
			!j ||
			!same(
				{ ...i, fate: null, receiptState: null, ...(failed ? { recorded: null, touchedGenerations: null } : {}) },
				{ ...j, fate: null, receiptState: null, ...(failed ? { recorded: null, touchedGenerations: null } : {}) },
			)
		)
			return ["O2"];
		if (!allowed.has(i.id) && (!same(i.fate, j.fate) || i.receiptState !== j.receiptState)) return ["O2"];
		if (allowed.has(i.id)) {
			const x = f(i),
				y = f(j);
			if (x && y && !failed) {
				const xx =
						x.tag !== "history"
							? {
									...x,
									custody: null,
									phase: null,
									origin: x.origin ? { ...x.origin, index: 0 } : null,
									carry: null,
								}
							: x,
					yy =
						y.tag !== "history"
							? {
									...y,
									custody: null,
									phase: null,
									origin: y.origin ? { ...y.origin, index: 0 } : null,
									carry: null,
								}
							: y;
				if (!same(xx, yy)) return ["O2"];
			}
			if (
				e.type !== "yield-unregister" &&
				e.type !== "yield-take" &&
				e.type !== "yield-settle" &&
				e.type !== "drain-discard-built" &&
				i.receiptState !== j.receiptState
			)
				return ["O2"];
		}
	}
	if (
		!same(
			after.transcript,
			e.type === "yield-settle" && e.outcome === "failed"
				? [
						...before.transcript,
						...(before.yieldDeliveries.find(d => d.id === e.delivery)?.ids ?? []).filter(id => {
							const i = before.items.find(i => i.id === id)!;
							return (
								!i.receipt &&
								(!before.holding ||
									(before.yieldRegistry.find(r => r.active && r.kind === inspect(i).queueKind)?.outside ??
										i.yieldOutside)) &&
								!before.transcript.includes(id)
							);
						}),
					]
				: before.transcript,
		) ||
		before.generation !== after.generation ||
		before.holding !== after.holding
	)
		return ["O2"];
	if (e.type !== "irc-take-held" && e.type !== "irc-restore-held" && !same(before.ircTakes, after.ircTakes))
		return ["O2"];
	if (e.type !== "irc-clear" && e.type !== "irc-restore" && !same(before.ircSnapshots, after.ircSnapshots))
		return ["O2"];
	if (e.type !== "yield-take" && e.type !== "yield-settle" && !same(before.yieldDeliveries, after.yieldDeliveries))
		return ["O2"];
	if (e.type === "yield-register") {
		const id = e.registration ?? `registry:${before.yieldRegistry.length}`;
		if (
			!same(after.yieldRegistry, [
				...before.yieldRegistry.map(r => (r.kind === e.kind ? { ...r, active: false } : r)),
				{ id, kind: e.kind, outside: !!e.outside, skipIdle: !!e.skipIdle, active: true },
			]) ||
			!same(
				after.yieldKinds,
				before.yieldKinds.includes(e.kind) ? before.yieldKinds : [...before.yieldKinds, e.kind],
			)
		)
			return ["O2"];
	} else if (e.type === "yield-unregister") {
		const r = before.yieldRegistry.find(r => r.id === e.registration);
		if (
			!r ||
			!same(
				after.yieldRegistry,
				before.yieldRegistry.map(x => (x.id === r.id && r.active ? { ...x, active: false } : x)),
			) ||
			!same(after.yieldKinds, r.active ? before.yieldKinds.filter(k => k !== r.kind) : before.yieldKinds)
		)
			return ["O2"];
		for (const id of allowed)
			if (get(id).fate.tag !== "vanished" || (get(id).receipt && get(id).receiptState !== "rejected")) return ["O2"];
	} else if (!same(before.yieldRegistry, after.yieldRegistry) || !same(before.yieldKinds, after.yieldKinds))
		return ["O2"];
	if (e.type === "irc-take-held") {
		const owner = before.items.find(i => i.id === e.carrier),
			of = owner && f(owner);
		if (
			!owner ||
			owner.originKind !== "explicit" ||
			owner.entryGeneration !== e.generation ||
			!of ||
			of.hold !== null
		)
			return ["O2"];
		const all = ordered(before, "irc-held"),
			ids = all.filter(i => allowed.has(i.id)).map(i => i.id),
			expected = { id: e.id, ids, restored: [], before: all.map(i => i.id), carrier: e.carrier };
		if (!same(after.ircTakes, [...before.ircTakes, expected])) return ["O2"];
		for (const [id, n] of ids.map((id, n) => [id, n] as const)) {
			const old = before.items.find(i => i.id === id)!,
				x = c(get(id)),
				y = c(old);
			if (
				x?.type !== "irc-taken" ||
				y?.type !== "irc-held" ||
				x.operation !== e.id ||
				x.order !== n ||
				x.lane !== y.lane
			)
				return ["O2"];
		}
	}
	if (e.type === "irc-restore-held") {
		const t = before.ircTakes.find(t => t.id === e.take);
		if (!t || !t.ids.includes(e.id) || t.restored.includes(e.id)) return ["O2"];
		if (
			!same(
				after.ircTakes,
				before.ircTakes.map(x => (x.id === t.id ? { ...x, restored: [...x.restored, e.id] } : x)),
			)
		)
			return ["O2"];
		const present = ordered(before, "irc-held").map(i => i.id),
			selected = new Set([...present, e.id]),
			expected = [...present.filter(id => !t.before.includes(id)), ...t.before.filter(id => selected.has(id))];
		if (
			!same(
				ordered(after, "irc-held").map(i => i.id),
				expected,
			)
		)
			return ["O2"];
		for (const [id, n] of expected.map((id, n) => [id, n] as const)) {
			const x = c(get(id)),
				old = c(before.items.find(i => i.id === id)!);
			if (x?.type !== "irc-held" || !old || !("lane" in old) || x.lane !== old.lane || x.order !== n) return ["O2"];
		}
	}
	if (e.type === "irc-clear") {
		const selected = before.items
				.filter(i => allowed.has(i.id))
				.sort((a, b) => (c(a) as { order: number }).order - (c(b) as { order: number }).order),
			entries = selected.map(i => ({ id: i.id, fate: i.fate }));
		if (!same(after.ircSnapshots, [...before.ircSnapshots, { id: e.id, entries, restored: false }])) return ["O2"];
		for (const [id, n] of selected.map((i, n) => [i.id, n] as const)) {
			const x = c(get(id));
			if (x?.type !== "irc-snapshot" || x.operation !== e.id || x.order !== n) return ["O2"];
		}
	}
	if (e.type === "irc-restore") {
		const snap = before.ircSnapshots.find(t => t.id === e.snapshot);
		if (!snap || snap.restored) return ["O2"];
		if (
			!same(
				after.ircSnapshots,
				before.ircSnapshots.map(x => (x.id === snap.id ? { ...x, restored: true } : x)),
			)
		)
			return ["O2"];
		for (const lane of ["interrupt", "aside", "deferredWake", "idleWake"] as const) {
			const ids = snap.entries
				.filter(x => {
					const p = c({ ...before.items.find(i => i.id === x.id)!, fate: x.fate });
					return p?.type === "queue" && p.queue === lane;
				})
				.map(x => x.id);
			if (!same(after.queues[lane], [...ids, ...before.queues[lane]])) return ["O2"];
			for (const id of ids) {
				const x = c(get(id));
				if (x?.type !== "queue" || x.queue !== lane) return ["O2"];
			}
		}
		const saved = snap.entries
				.filter(x => c({ ...before.items.find(i => i.id === x.id)!, fate: x.fate })?.type === "irc-held")
				.map(x => x.id),
			expected = [...saved, ...ordered(before, "irc-held").map(i => i.id)];
		if (
			!same(
				ordered(after, "irc-held").map(i => i.id),
				expected,
			)
		)
			return ["O2"];
		for (const id of saved) {
			const x = c(get(id)),
				savedF = c({ ...get(id), fate: snap.entries.find(x => x.id === id)!.fate });
			if (x?.type !== "irc-held" || savedF?.type !== "irc-held" || x.lane !== savedF.lane) return ["O2"];
		}
	}
	if (e.type === "yield-take") {
		const selected = before.queues.yield.filter(id => allowed.has(id)),
			built: string[] = [];
		for (const kind of before.yieldKinds) {
			const group = selected.filter(id => {
					const x = f(before.items.find(i => i.id === id)!);
					return x?.tag !== "history" && (x?.origin?.kind ?? "") === kind;
				}),
				o = e.outcomes?.find(x => x.kind === kind);
			for (const id of group) {
				const rejected =
					o?.stale?.includes(id) || o?.staleErrors?.includes(id) || o?.build === "null" || o?.build === "throw";
				if (rejected) {
					if (get(id).fate.tag !== "vanished" || (get(id).receipt && get(id).receiptState !== "rejected"))
						return ["O2"];
				} else built.push(id);
			}
		}
		if (
			!same(after.yieldDeliveries, [
				...before.yieldDeliveries,
				{ id: e.id, mode: e.mode, ids: built, status: "open", ...(e.carrier ? { carrier: e.carrier } : {}) },
			])
		)
			return ["O2"];
		for (const [id, n] of built.map((id, n) => [id, n] as const)) {
			const x = c(get(id)),
				old = before.items.find(i => i.id === id)!;
			if (
				x?.type !== "yield-built" ||
				x.operation !== e.id ||
				x.order !== n ||
				get(id).receiptState !== old.receiptState
			)
				return ["O2"];
		}
	}
	if (e.type === "yield-settle") {
		const d = before.yieldDeliveries.find(d => d.id === e.delivery);
		if (!d || d.status !== "open") return ["O2"];
		if (
			!same(
				after.yieldDeliveries,
				before.yieldDeliveries.map(x => (x.id === d.id ? { ...x, status: e.outcome } : x)),
			)
		)
			return ["O2"];
		const restored = d.ids.filter(
			id =>
				e.outcome === "restore" ||
				(e.outcome === "restore-receiptless" && !before.items.find(i => i.id === id)!.receipt),
		);
		const original = before.carryBatches.find(b => b.id === `yield:${d.id}`)?.yieldBefore ?? [];
		const members = new Set([...restored, ...before.queues.yield]),
			expected =
				d.mode === "held"
					? [
							...original.filter(id => members.has(id)),
							...before.queues.yield.filter(id => !original.includes(id)),
						]
					: [...restored, ...before.queues.yield];
		if (restored.length && !same(after.queues.yield, expected)) return ["O2"];
		for (const id of d.ids) {
			const old = before.items.find(i => i.id === id)!,
				j = get(id);
			if (
				old.receipt &&
				j.receiptState !==
					(e.outcome === "restore" ? old.receiptState : e.outcome === "commit" ? "resolved" : "rejected")
			)
				return ["O2"];
			if (restored.includes(id)) {
				if (c(j)?.type !== "queue" || f(j)?.hold !== f(old)?.hold) return ["O2"];
			} else if (e.outcome === "failed" && !old.receipt) {
				const held =
					before.holding &&
					!(
						before.yieldRegistry.find(r => r.active && r.kind === inspect(old).queueKind)?.outside ??
						old.yieldOutside
					);
				if (
					held
						? !after.queues.yield.includes(id) || f(j)?.hold !== before.generation || j.recorded
						: !j.recorded || after.transcript.filter(x => x === id).length !== 1
				)
					return ["O2"];
				if (
					JSON.stringify(j.touchedGenerations) !==
					JSON.stringify([
						...old.touchedGenerations,
						...(held && f(old)?.hold === null ? [before.generation] : []),
					])
				)
					return ["O2"];
				if (j.deliveries !== old.deliveries || j.carriedCount !== old.carriedCount) return ["O2"];
			} else if (e.outcome !== "commit" && j.fate.tag !== "vanished") return ["O2"];
			else if (e.outcome === "commit") {
				const x = c(j);
				if (x?.type !== "yield-settled" || x.operation !== d.id || x.order !== d.ids.indexOf(id)) return ["O2"];
			}
		}
	}
	if (e.type === "drain-discard-built")
		for (const id of allowed) {
			if (
				c(before.items.find(i => i.id === id)!)?.type === "boundary" &&
				(get(id).fate.tag !== "vanished" || (get(id).receipt && get(id).receiptState !== "rejected"))
			)
				return ["O2"];
		}
	return [];
}
