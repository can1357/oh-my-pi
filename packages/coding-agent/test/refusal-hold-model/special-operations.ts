import { givebackReason, applyGiveback } from "./built-giveback";
import { captureCarry } from "./carry-sources";
import { inspect, rawItem, settle, type Fate, type State } from "./refusal-hold-model";
export interface YieldOutcome {
	kind: string;
	stale?: string[];
	staleErrors?: string[];
	build?: "message" | "null" | "throw";
}
export type SpecialEvent =
	| { type: "yield-register"; kind: string; registration?: string; outside?: boolean; skipIdle?: boolean }
	| { type: "yield-unregister"; registration: string }
	| { type: "irc-take-held"; id: string; generation: number; carrier: string }
	| { type: "irc-restore-held"; take: string; id: string }
	| { type: "irc-clear"; id: string }
	| { type: "irc-restore"; snapshot: string }
	| {
			type: "yield-take";
			id: string;
			mode: "idle" | "held";
			generation?: number;
			carrier?: string;
			outcomes?: YieldOutcome[];
	  }
	| {
			type: "yield-settle";
			delivery: string;
			outcome: "commit" | "discard" | "restore" | "restore-receiptless" | "failed";
	  }
	| { type: "drain-discard-built"; drain: string; ids?: string[] };
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
function carrierValid(s: State, id: string | undefined, generation: number | undefined): boolean {
	if (!id || generation === undefined) return false;
	const raw = s.items.find(i => i.id === id);
	if (!raw) return false;
	const i = inspect(raw);
	return (
		i.originKind === "explicit" &&
		!i.provenance &&
		i.entryGeneration === generation &&
		((i.binding &&
			i.heldGeneration === null &&
			(i.setupOpen ||
				(!!s.run &&
					!s.run.refused &&
					[...s.run.roots, ...s.run.controls, ...s.run.prepared, ...s.run.boundary].includes(id)))) ||
			(!!s.run?.deferred.some(d => d.owner === id) && !!s.run.authority.some(a => a.id === id && a.valid)))
	);
}
export function specialReason(s: State, e: SpecialEvent): string | undefined {
	if (e.type === "drain-discard-built" && e.ids) return givebackReason(s, e);
	if (
		(e.type === "irc-take-held" && !carrierValid(s, e.carrier, e.generation)) ||
		(e.type === "yield-take" && e.mode === "held" && !carrierValid(s, e.carrier, e.generation))
	)
		return "Held source take needs current explicit carrier and its entry generation";

	if (e.type === "yield-register" && e.registration && s.yieldRegistry.some(r => r.id === e.registration))
		return "Dispatcher registration identity reused";
	if (e.type === "yield-unregister" && !s.yieldRegistry.some(r => r.id === e.registration))
		return "Unknown dispatcher callback identity";
	if (e.type === "irc-take-held" && s.ircTakes.some(t => t.id === e.id)) return "IRC held take identity reused";
	if (e.type === "irc-restore-held") {
		const t = s.ircTakes.find(t => t.id === e.take),
			i = s.items.find(i => i.id === e.id),
			c = i && inspect(i).custody;
		if (!t || !t.ids.includes(e.id) || t.restored.includes(e.id) || c?.type !== "irc-taken" || c.operation !== e.take)
			return "IRC restore needs its exact unsettled held callback";
	}
	if (e.type === "irc-clear" && s.ircSnapshots.some(t => t.id === e.id)) return "IRC snapshot identity reused";
	if (e.type === "irc-restore" && !s.ircSnapshots.some(t => t.id === e.snapshot && !t.restored))
		return "IRC rollback needs an unrestored snapshot";
	if (
		e.type === "yield-take" &&
		(s.yieldDeliveries.some(d => d.id === e.id) || (e.mode === "held" && e.generation === undefined))
	)
		return "Yield take needs fresh identity and held generation";
	if (e.type === "yield-settle" && !s.yieldDeliveries.some(d => d.id === e.delivery && d.status === "open"))
		return "Yield callback outlived its open delivery";
	if (
		e.type === "drain-discard-built" &&
		!s.drains.some(
			d =>
				d.id === e.drain &&
				d.queue === "yield" &&
				d.built.some(id => inspect(rawItem(s, id)).custody?.type === "boundary"),
		)
	)
		return "Built discard needs unconsumed yield thunk output";
}
export function buildYield(s: State, ids: string[], outcomes: YieldOutcome[] = []): string[] {
	const survivors: string[] = [];
	for (const kind of s.yieldKinds.filter(kind => ids.some(id => (inspect(rawItem(s, id)).queueKind ?? "") === kind))) {
		const group = ids.filter(id => (inspect(rawItem(s, id)).queueKind ?? "") === kind),
			o = outcomes.find(o => o.kind === kind),
			kept = group.filter(id => !o?.stale?.includes(id) && !o?.staleErrors?.includes(id));
		const rejected = group.filter(id => !kept.includes(id));
		settle(s, rejected, { type: "drop", reason: "yield-stale" });
		for (const id of rejected) if (rawItem(s, id).receipt) rawItem(s, id).receiptState = "rejected";
		if (o?.build === "null" || o?.build === "throw") {
			settle(s, kept, { type: "drop", reason: o.build === "null" ? "yield-skipped" : "yield-build-failed" });
			for (const id of kept) if (rawItem(s, id).receipt) rawItem(s, id).receiptState = "rejected";
		} else survivors.push(...kept);
	}
	return survivors;
}
export function applySpecial(s: State, e: SpecialEvent): void {
	switch (e.type) {
		case "yield-register": {
			const id = e.registration ?? `registry:${s.yieldRegistry.length}`;
			for (const r of s.yieldRegistry) if (r.kind === e.kind) r.active = false;
			s.yieldRegistry.push({ id, kind: e.kind, outside: !!e.outside, skipIdle: !!e.skipIdle, active: true });
			if (!s.yieldKinds.includes(e.kind)) s.yieldKinds.push(e.kind);
			break;
		}
		case "yield-unregister": {
			const r = s.yieldRegistry.find(r => r.id === e.registration);
			if (!r?.active) break;
			r.active = false;
			s.yieldKinds = s.yieldKinds.filter(k => k !== r.kind);
			settle(
				s,
				s.queues.yield.filter(id => inspect(rawItem(s, id)).queueKind === r.kind),
				{ type: "drop", reason: "yield-unregister" },
			);
			break;
		}
		case "irc-take-held": {
			const ids = s.items
				.map(inspect)
				.filter(
					i => i.custody?.type === "irc-held" && i.heldGeneration !== null && i.heldGeneration <= e.generation,
				)
				.sort((a, b) => (a.custody as { order: number }).order - (b.custody as { order: number }).order)
				.map(i => i.id);
			const before = s.items
				.map(inspect)
				.filter(i => i.custody?.type === "irc-held")
				.sort((a, b) => (a.custody as { order: number }).order - (b.custody as { order: number }).order)
				.map(i => i.id);
			captureCarry(s, `irc:${e.id}`, ids);
			s.ircTakes.push({ id: e.id, ids, restored: [], before, carrier: e.carrier });
			ids.forEach((id, order) => {
				const c = inspect(rawItem(s, id)).custody as { lane: "interrupt" | "aside" };
				settle(s, [id], { type: "custody", custody: { type: "irc-taken", operation: e.id, lane: c.lane, order } });
			});
			break;
		}
		case "irc-restore-held": {
			const t = s.ircTakes.find(t => t.id === e.take)!,
				i = inspect(rawItem(s, e.id)),
				source = i.custody as { lane: "interrupt" | "aside" };
			t.restored.push(e.id);
			const present = s.items
					.map(inspect)
					.filter(i => i.custody?.type === "irc-held")
					.sort((a, b) => (a.custody as { order: number }).order - (b.custody as { order: number }).order)
					.map(i => i.id),
				members = new Set([...present, e.id]),
				old = t.before.filter(id => members.has(id)),
				fresh = present.filter(id => !t.before.includes(id)),
				order = [...fresh, ...old];
			for (const [id, n] of order.map((id, n) => [id, n] as const)) {
				const c = inspect(rawItem(s, id)).custody as { lane: "interrupt" | "aside" };
				settle(s, [id], {
					type: "custody",
					custody: { type: "irc-held", lane: id === e.id ? source.lane : c.lane, order: n },
				});
			}
			break;
		}
		case "irc-clear": {
			const entries = s.items
				.filter(i => {
					const c = inspect(i).custody;
					return (
						c?.type === "irc-held" ||
						(c?.type === "queue" && ["interrupt", "aside", "deferredWake", "idleWake"].includes(c.queue))
					);
				})
				.sort((a, b) => {
					const x = inspect(a).custody!,
						y = inspect(b).custody!;
					return (x as { order: number }).order - (y as { order: number }).order;
				})
				.map(i => ({ id: i.id, fate: structuredClone(i.fate) }));
			s.ircSnapshots.push({ id: e.id, entries, restored: false });
			entries.forEach(({ id }, order) =>
				settle(s, [id], { type: "custody", custody: { type: "irc-snapshot", operation: e.id, order } }),
			);
			break;
		}
		case "irc-restore": {
			const snap = s.ircSnapshots.find(x => x.id === e.snapshot)!;
			for (const { id, fate } of [...snap.entries].reverse()) {
				const f = base(fate);
				if (!f || f.tag === "history") continue;
				if (f.custody.type === "queue")
					settle(s, [id], {
						type: "enqueue",
						origin: { queue: f.custody.queue, kind: f.origin?.kind ?? null, index: 0 },
						front: true,
					});
				else if (f.custody.type === "irc-held") {
					for (const i of s.items.map(inspect).filter(i => i.custody?.type === "irc-held")) {
						const c = i.custody as Extract<NonNullable<typeof i.custody>, { type: "irc-held" }>;
						settle(s, [i.id], { type: "custody", custody: { ...c, order: c.order + 1 } });
					}
					settle(s, [id], { type: "custody", custody: { ...f.custody, order: 0 } });
				}
			}
			snap.restored = true;
			break;
		}
		case "yield-take": {
			const selected = s.queues.yield.filter(id => {
					const i = inspect(rawItem(s, id));
					const r = s.yieldRegistry.find(r => r.active && r.kind === i.queueKind);
					if (e.mode === "idle" && s.wake.drainPaused) return false;
					return e.mode === "idle"
						? !(r?.skipIdle ?? i.skipIdle) && i.heldGeneration === null
						: !(r?.outside ?? i.yieldOutside) &&
								i.heldGeneration !== null &&
								i.heldGeneration <= (e.generation ?? -1);
				}),
				ids =
					e.mode === "held"
						? captureCarry(s, `yield:${e.id}`, selected, e.outcomes)
						: buildYield(s, selected, e.outcomes);
			s.yieldDeliveries.push({
				id: e.id,
				mode: e.mode,
				ids,
				status: "open",
				...(e.carrier ? { carrier: e.carrier } : {}),
			});
			ids.forEach((id, order) =>
				settle(s, [id], { type: "custody", custody: { type: "yield-built", operation: e.id, order } }),
			);
			break;
		}
		case "yield-settle": {
			const d = s.yieldDeliveries.find(d => d.id === e.delivery)!;
			if (e.outcome === "failed") {
				for (const id of d.ids) {
					const i = rawItem(s, id),
						view = inspect(i);
					if (i.receipt) {
						settle(s, [id], { type: "drop", reason: "yield-failed-receipt" });
						i.receiptState = "rejected";
					} else if (
						s.holding &&
						!(s.yieldRegistry.find(r => r.active && r.kind === view.queueKind)?.outside ?? view.yieldOutside)
					) {
						settle(s, [id], {
							type: "enqueue",
							origin: { queue: "yield", kind: view.queueKind, index: s.queues.yield.length },
						});
						if (view.heldGeneration === null) settle(s, [id], { type: "refusal", generation: s.generation });
					} else settle(s, [id], { type: "record", ids: [id] });
				}
			} else if (e.outcome === "restore" || e.outcome === "restore-receiptless") {
				const kept = d.ids.filter(id => e.outcome === "restore" || !rawItem(s, id).receipt),
					drop = d.ids.filter(id => !kept.includes(id));
				for (const id of [...kept].reverse())
					settle(s, [id], {
						type: "enqueue",
						origin: { queue: "yield", kind: inspect(rawItem(s, id)).queueKind, index: 0 },
						front: true,
					});
				settle(s, drop, { type: "drop", reason: "yield-busy-receipt" });
				for (const id of drop) rawItem(s, id).receiptState = "rejected";
			} else {
				for (const id of d.ids) {
					if (rawItem(s, id).receipt)
						rawItem(s, id).receiptState = e.outcome === "commit" ? "resolved" : "rejected";
					settle(
						s,
						[id],
						e.outcome === "commit"
							? {
									type: "custody",
									custody: { type: "yield-settled", operation: d.id, order: d.ids.indexOf(id) },
								}
							: { type: "drop", reason: "yield-discard" },
					);
				}
			}
			d.status = e.outcome;
			break;
		}
		case "drain-discard-built": {
			if (e.ids) {
				applyGiveback(s, e);
				break;
			}
			const d = s.drains.find(d => d.id === e.drain)!;
			const ids = d.built.filter(id => inspect(rawItem(s, id)).custody?.type === "boundary");
			settle(s, ids, { type: "drop", reason: "yield-built-discard" });
			for (const id of ids) if (rawItem(s, id).receipt) rawItem(s, id).receiptState = "rejected";
			if (s.run) s.run.boundary = s.run.boundary.filter(id => !ids.includes(id));
			break;
		}
	}
}
