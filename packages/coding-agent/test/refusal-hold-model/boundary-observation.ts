import type { State, Event, Fate, Item } from "./refusal-hold-model";
import type { BoundaryUnit } from "./boundary-drain";
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "vanished" || f.tag === "spent" ? null : f);
const c = (i: Item) => {
	const f = base(i.fate);
	return f?.tag !== "history" ? f?.custody : null;
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function captured(s: State, boundary: "work" | "stop", keep = false): BoundaryUnit[] {
	const records = s.queues.interrupt
			.concat(s.queues.aside)
			.filter(id => !keep || !s.items.find(i => i.id === id)!.peer),
		owners = records
			.map(id => s.items.find(i => i.id === id)!)
			.filter(i => {
				const f = base(i.fate);
				return i.originKind === "explicit" && f?.tag === "entry" && f.lease !== "active";
			});
	const generation = owners.length ? Math.max(...owners.map(i => i.entryGeneration)) : -1,
		eligible = (id: string) => {
			const i = s.items.find(i => i.id === id)!,
				f = base(i.fate);
			return f?.hold !== null && f?.hold !== undefined && f.hold <= generation && !i.carriedCount;
		};
	const units: BoundaryUnit[] = records.map(id => ({ source: "irc", ids: [id], thunk: true }));
	for (const id of s.queues.nextTurn.filter(eligible)) units.push({ source: "held", ids: [id], thunk: true });
	for (const kind of s.yieldKinds) {
		const r = s.yieldRegistry.find(r => r.active && r.kind === kind),
			ids = s.queues.yield.filter(id => {
				const f = base(s.items.find(i => i.id === id)!.fate);
				return !r?.outside && f?.tag !== "history" && f?.origin?.kind === kind && eligible(id);
			});
		if (ids.length) units.push({ source: "held", ids, thunk: true });
	}
	const held = s.items
		.filter(i => c(i)?.type === "irc-held" && eligible(i.id))
		.sort((a, b) => (c(a) as { order: number }).order - (c(b) as { order: number }).order);
	for (const i of held) units.push({ source: "held", ids: [i.id], thunk: true });
	for (const kind of s.yieldKinds) {
		const ids = s.queues.yield.filter(id => {
			const f = base(s.items.find(i => i.id === id)!.fate);
			return f?.tag !== "history" && f?.origin?.kind === kind && f.hold === null;
		});
		if (ids.length) units.push({ source: "yield", ids, thunk: true });
	}
	for (const source of ["step", "image-description", "guide", "memory", "todo", "reminder"] as const) {
		if ((source === "step" || source === "image-description") && boundary !== "work") continue;
		for (const i of s.items
			.filter(i => c(i)?.type === "producer" && (c(i) as { source: string }).source === source)
			.sort((a, b) => (c(a) as { order: number }).order - (c(b) as { order: number }).order))
			units.push({ source, ids: [i.id], thunk: true });
	}
	return units;
}
export function boundaryScope(s: State, e: Event): Set<string> {
	if (e.type === "boundary-offer") return new Set([e.id]);
	if (e.type === "boundary-drain") return new Set(captured(s, e.boundary, e.keepPeerMessages).flatMap(u => u.ids));
	if (e.type === "boundary-build" || e.type === "boundary-finish")
		return new Set(s.boundaryDrains.find(d => d.id === e.drain)?.units.flatMap(u => u.ids) ?? []);
	return new Set();
}
export function checkBoundary(before: State, e: Event, after: State): string[] {
	if (e.type === "refusal") {
		const stops = e.accepted !== false && (e.target === "run" || e.target === "claim");
		for (const d of before.boundaryDrains) {
			const next = after.boundaryDrains.find(x => x.id === d.id),
				expected =
					stops && !d.complete && d.runId === before.run?.id && d.refusalAt === null
						? { ...d, refusalAt: d.cursor }
						: d;
			if (!same(next, expected)) return ["B1"];
		}
		if (e.accepted !== false && before.boundaryDrains.some(d => !d.complete && d.cursor > 0)) return ["B1"];
	}
	if (!["boundary-offer", "boundary-drain", "boundary-build", "boundary-finish"].includes(e.type)) return [];
	const allowed = boundaryScope(before, e),
		get = (id: string) => after.items.find(i => i.id === id)!;
	if (
		before.items.length !== after.items.length ||
		!same(before.transcript, after.transcript) ||
		before.generation !== after.generation ||
		before.holding !== after.holding
	)
		return ["B1"];
	for (const i of before.items) {
		const j = get(i.id);
		if (
			!j ||
			!same({ ...i, fate: null, receiptState: null }, { ...j, fate: null, receiptState: null }) ||
			(!allowed.has(i.id) && !same(i, j))
		)
			return ["B1"];
		if (allowed.has(i.id) && j.fate.tag !== "vanished") {
			const a = base(i.fate),
				b = base(j.fate);
			if (
				(a &&
					b &&
					a.hold !== b.hold &&
					!(
						e.type === "boundary-finish" &&
						before.boundaryDrains.find(d => d.id === e.drain)?.built.includes(i.id)
					)) ||
				i.entryGeneration !== j.entryGeneration
			)
				return ["B1"];
		}
	}
	if (e.type === "boundary-offer") {
		const x = c(get(e.id));
		return ["step", "image-description", "guide", "memory", "todo", "reminder"].includes(e.source) &&
			x?.type === "producer" &&
			x.source === e.source
			? []
			: ["B1"];
	}
	if (e.type === "boundary-drain") {
		let units = captured(before, e.boundary, e.keepPeerMessages);
		units = units
			.map(u => ({
				...u,
				ids:
					u.source === "held"
						? u.ids.filter(id => {
								const f = base(before.items.find(i => i.id === id)!.fate);
								if (f?.tag === "history" || f?.origin?.queue !== "yield") return true;
								const o = e.yieldOutcomes?.find(o => o.kind === f.origin?.kind);
								return (
									!o?.stale?.includes(id) &&
									!o?.staleErrors?.includes(id) &&
									o?.build !== "null" &&
									o?.build !== "throw"
								);
							})
						: u.ids,
			}))
			.filter(u => u.ids.length);
		const d = after.boundaryDrains.find(d => d.id === e.id),
			source = captured(before, e.boundary, e.keepPeerMessages)
				.flatMap(u => u.ids)
				.map(id => ({ id, fate: before.items.find(i => i.id === id)!.fate }));
		if (
			!d ||
			!same(d.units, units) ||
			!same(d.sources, source) ||
			d.cursor !== 0 ||
			d.built.length ||
			d.wire.length ||
			d.refusalAt !== null ||
			d.complete ||
			d.runId !== before.run?.id
		)
			return ["B1"];
		for (const [u, n] of units.map((u, n) => [u, n] as const))
			for (const id of u.ids) {
				const x = c(get(id));
				if (x?.type !== "drain" || x.operation !== e.id || x.order !== n) return ["B1"];
			}
		return [];
	}
	if (e.type !== "boundary-build" && e.type !== "boundary-finish") return [];
	const d = before.boundaryDrains.find(d => d.id === e.drain),
		next = after.boundaryDrains.find(d => d.id === e.drain);
	if (
		!d ||
		!next ||
		d.complete ||
		!same(d.units, next.units) ||
		!same(d.sources, next.sources) ||
		d.refusalAt !== next.refusalAt
	)
		return ["B1"];
	if (e.type === "boundary-build") {
		if (d.refusalAt !== null || before.run?.refused) return ["B1"];
		const built = [...d.built],
			wire = d.wire.map(g => [...g]);
		for (const u of d.units.slice(d.cursor, d.cursor + e.count)) {
			if ((u.source === "guide" || u.source === "memory") && d.boundary !== "work" && !built.length) continue;
			const ids = u.ids.filter(id => {
				if (u.source !== "yield") return true;
				const f = base(before.items.find(i => i.id === id)!.fate),
					o = e.outcomes?.find(x => x.kind === (f?.tag !== "history" ? f?.origin?.kind : null));
				return (
					!o?.stale?.includes(id) && !o?.staleErrors?.includes(id) && o?.build !== "null" && o?.build !== "throw"
				);
			});
			built.push(...ids);
			if (ids.length) wire.push(ids);
			for (const id of ids) {
				const x = c(get(id));
				if (x?.type !== "boundary" || x.operation !== d.id || x.runId !== d.runId || x.order !== built.indexOf(id))
					return ["B1"];
			}
		}
		if (next.cursor !== d.cursor + e.count || !same(next.built, built) || !same(next.wire, wire) || next.complete)
			return ["B1"];
		return [];
	}
	if (!next.complete || next.cursor !== d.cursor || !same(next.built, d.built) || !same(next.wire, d.wire))
		return ["B1"];
	if (d.refusalAt === null) return [];
	if (d.refusalAt !== 0) return ["B1"];
	for (const [u, index] of d.units.map((u, n) => [u, n] as const))
		for (const id of u.ids) {
			const i = get(id),
				x = c(i),
				old = d.sources.find(x => x.id === id)!,
				f = base(old.fate),
				consumed = index < d.refusalAt;
			if (u.source === "held") {
				if (x?.type !== "host-return" || x.runId !== d.runId || !f || base(i.fate)?.hold !== f.hold) return ["B1"];
			} else if (u.source === "irc") {
				if (consumed) {
					if (
						x?.type !== "irc-held" ||
						x.lane !== (f?.tag !== "history" ? f?.origin?.queue : null) ||
						base(i.fate)?.hold === null
					)
						return ["B1"];
				} else if (
					x?.type !== "queue" ||
					x.queue !== (f?.tag !== "history" ? f?.origin?.queue : null) ||
					base(i.fate)?.hold !== f?.hold
				)
					return ["B1"];
			} else if (
				u.source === "reminder" ||
				(u.source === "yield" && consumed) ||
				(consumed && !["step", "yield", "irc", "held"].includes(u.source))
			) {
				if (i.fate.tag !== "vanished" || (i.receipt && i.receiptState !== "rejected")) return ["B1"];
			} else if (u.source === "yield") {
				if (x?.type !== "queue" || x.queue !== "yield") return ["B1"];
			} else if (x?.type !== "producer" || x.source !== u.source) return ["B1"];
		}
	for (const lane of ["interrupt", "aside", "yield"] as const) {
		const returned = d.units
			.filter((u, n) => n >= d.refusalAt! && (u.source === "irc" || u.source === "yield"))
			.flatMap(u => u.ids)
			.filter(id => {
				const old = d.sources.find(x => x.id === id),
					f = old && base(old.fate);
				return f?.tag !== "history" && f?.origin?.queue === lane;
			});
		if (!same(after.queues[lane], [...returned, ...before.queues[lane]])) return ["B1"];
	}
	return [];
}
