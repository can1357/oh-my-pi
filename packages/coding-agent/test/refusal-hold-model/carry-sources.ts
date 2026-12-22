import { inspect, rawItem, settle, type State, type Fate, type Custody } from "./refusal-hold-model";
import { buildYield, type YieldOutcome } from "./special-operations";
export interface CarryBatch {
	nextTurnEpoch: number;
	id: string;
	ids: string[];
	wire: string[][];
	sources: { id: string; fate: Fate }[];
	ircBefore: string[];
	nextBefore: string[];
	yieldBefore: string[];
	restored: string[];
	committed: string[];
}
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
export function carryOrder(s: State, ids: readonly string[]): string[] {
	const set = new Set(ids),
		groups: string[][] = [];
	for (const lane of ["steer", "followUp", "nextTurn"] as const) groups.push(s.queues[lane].filter(id => set.has(id)));
	for (const kind of s.yieldKinds)
		groups.push(s.queues.yield.filter(id => set.has(id) && inspect(rawItem(s, id)).queueKind === kind));
	groups.push(
		s.items
			.map(inspect)
			.filter(i => set.has(i.id) && i.custody?.type === "irc-held")
			.sort((a, b) => (a.custody as { order: number }).order - (b.custody as { order: number }).order)
			.map(i => i.id),
	);
	const first = groups.flat();
	return [...first, ...ids.filter(id => !first.includes(id))];
}
export function carriedSurvivors(s: State, ids: readonly string[], outcomes: YieldOutcome[] = []): string[] {
	return carryOrder(s, ids).filter(id => {
		const i = inspect(rawItem(s, id));
		if (i.queueReturn?.queue !== "yield") return true;
		const o = outcomes.find(o => o.kind === i.queueKind);
		return !o?.stale?.includes(id) && !o?.staleErrors?.includes(id) && o?.build !== "null" && o?.build !== "throw";
	});
}
export function captureCarry(s: State, id: string, ids: string[], outcomes: YieldOutcome[] = []): string[] {
	const ordered = carryOrder(s, ids),
		sources = ordered.map(id => ({ id, fate: structuredClone(rawItem(s, id).fate) }));
	const yieldBefore = [...s.queues.yield];
	const ircBefore = s.items
			.map(inspect)
			.filter(i => i.custody?.type === "irc-held")
			.sort((a, b) => (a.custody as { order: number }).order - (b.custody as { order: number }).order)
			.map(i => i.id),
		nextBefore = [...s.queues.nextTurn];
	const yieldIds = ordered.filter(id => inspect(rawItem(s, id)).queueReturn?.queue === "yield");
	buildYield(s, yieldIds, outcomes);
	const kept = ordered.filter(id => !inspect(rawItem(s, id)).vanished),
		wire: string[][] = [];
	for (const itemId of kept) {
		const i = inspect(rawItem(s, itemId));
		if (i.queueReturn?.queue === "yield") {
			if (
				wire.some(
					g =>
						inspect(rawItem(s, g[0])).queueReturn?.queue === "yield" &&
						inspect(rawItem(s, g[0])).queueKind === i.queueKind,
				)
			)
				continue;
			wire.push(
				kept.filter(x => {
					const j = inspect(rawItem(s, x));
					return j.queueReturn?.queue === "yield" && j.queueKind === i.queueKind;
				}),
			);
		} else wire.push([itemId]);
	}
	s.carryBatches.push({
		nextTurnEpoch: s.nextTurnEpoch,
		id,
		ids: kept,
		wire,
		sources,
		ircBefore,
		nextBefore,
		yieldBefore,
		restored: [],
		committed: [],
	});
	for (const itemId of kept) {
		const i = inspect(rawItem(s, itemId)),
			c = i.custody;
		const f = base(rawItem(s, itemId).fate);
		if (c && !(f && f.tag !== "history" && f.carry))
			settle(s, [itemId], { type: "carry-bind", batch: id, source: c });
	}
	return kept;
}
export function restoreCarryPositions(s: State): void {
	for (const batch of s.carryBatches) {
		const restored = batch.ids.filter(id => {
			const i = inspect(rawItem(s, id)),
				old = batch.sources.find(x => x.id === id),
				f = old && base(old.fate);
			return (
				i.custody &&
				f &&
				f.tag !== "history" &&
				((i.custody.type === "irc-held" && f.custody.type === "irc-held") ||
					(i.custody.type === "queue" &&
						["nextTurn", "yield"].includes(i.custody.queue) &&
						f.custody.type === "queue" &&
						f.custody.queue === i.custody.queue))
			);
		});
		const newlyRestored = restored.filter(id => !batch.restored.includes(id));
		batch.restored = [...new Set([...batch.restored, ...restored])];
		const committed = batch.ids.filter(id => rawItem(s, id).carriedCount > 0);
		for (const id of committed.filter(id => !batch.committed.includes(id))) {
			const i = rawItem(s, id);
			if (i.receipt && i.receiptState === "pending") i.receiptState = "resolved";
		}
		batch.committed = committed;
		if (newlyRestored.some(id => inspect(rawItem(s, id)).custody?.type === "irc-held")) {
			const current = s.items
					.map(inspect)
					.filter(i => i.custody?.type === "irc-held")
					.sort((a, b) => (a.custody as { order: number }).order - (b.custody as { order: number }).order)
					.map(i => i.id),
				members = new Set(current),
				order = [
					...current.filter(id => !batch.ircBefore.includes(id)),
					...batch.ircBefore.filter(id => members.has(id)),
				];
			order.forEach((id, order) => {
				const c = inspect(rawItem(s, id)).custody as Extract<Custody, { type: "irc-held" }>;
				settle(s, [id], { type: "custody", custody: { ...c, order } });
			});
		}
		if (newlyRestored.some(id => s.queues.yield.includes(id))) {
			const present = new Set(s.queues.yield);
			s.queues.yield = [
				...batch.yieldBefore.filter(id => present.has(id)),
				...s.queues.yield.filter(id => !batch.yieldBefore.includes(id)),
			];
		}
		if (newlyRestored.some(id => s.queues.nextTurn.includes(id))) {
			const present = new Set(s.queues.nextTurn);
			s.queues.nextTurn = [
				...batch.nextBefore.filter(id => present.has(id)),
				...s.queues.nextTurn.filter(id => !batch.nextBefore.includes(id)),
			];
		}
	}
}
