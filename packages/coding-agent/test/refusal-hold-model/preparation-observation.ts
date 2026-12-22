import type { Event, Fate, Item, State } from "./refusal-hold-model";
import { isHiddenCompanion } from "./queue-shape";
// Independent event/after-state contract. Never imports preparation.ts or mutators.
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
const custody = (i: Item) => {
	const f = base(i.fate);
	return i.fate.tag !== "reserved" && f?.tag !== "history" ? f?.custody : null;
};
function originals(s: State, lane: "steer" | "followUp", mode = "all", grouping = "session") {
	const candidates = s.queues[lane].filter(id => {
		const i = s.items.find(i => i.id === id)!,
			f = base(i.fate);
		return f && f.hold === null && !i.recorded && !i.deliveries && i.fate.tag !== "vanished";
	});
	if (mode === "all") return candidates;
	const result = candidates.slice(0, 1);
	for (let n = 1; grouping === "session" && n < candidates.length; n++) {
		const previous = s.items.find(i => i.id === candidates[n - 1])!,
			next = s.items.find(i => i.id === candidates[n])!;
		if (
			!isHiddenCompanion(previous) ||
			!(
				isHiddenCompanion(next) ||
				next.content === "user" ||
				(next.content === "custom" && next.attribution === "user" && next.display)
			)
		)
			break;
		result.push(next.id);
	}
	return result;
}
function claims(s: State, lane: string) {
	return s.items
		.filter(i => {
			const c = custody(i);
			return c?.type === "claim" && c.queue === lane;
		})
		.sort((a, b) => (custody(a) as { order: number }).order - (custody(b) as { order: number }).order);
}
function carry(
	s: State,
	ids: string[],
	outcomes: { kind: string; stale?: string[]; staleErrors?: string[]; build?: string }[] = [],
) {
	const owners = ids
		.concat(s.run?.controls ?? [])
		.map(id => s.items.find(i => i.id === id)!)
		.filter(i => {
			const f = base(i.fate);
			return (
				i.originKind === "explicit" &&
				!i.provenance &&
				((f?.tag === "entry" && f.lease !== "active") ||
					(f?.tag === "history" && f.source === "entry" && f.lease === "live"))
			);
		});
	const candidates = s.items
		.filter(i => {
			const f = base(i.fate);
			return (
				i.role === "input" &&
				!!f &&
				f.tag !== "history" &&
				!f.carry &&
				["queue", "entered", "irc-held"].includes(f.custody.type) &&
				!i.recorded &&
				!i.carriedCount &&
				!(
					base(i.fate)?.tag !== "history" &&
					(base(i.fate) as { origin?: { queue: string; kind: string } })?.origin?.queue === "yield" &&
					s.yieldRegistry.find(
						r => r.active && r.kind === (base(i.fate) as { origin?: { kind: string } })?.origin?.kind,
					)?.outside
				) &&
				i.fate.tag !== "reserved" &&
				f &&
				f.hold !== null &&
				f.phase === "ready" &&
				!["parked", "irc-snapshot"].includes(f.custody.type) &&
				!(f.custody.type === "queue" && ["idleWake", "deferredWake"].includes(f.custody.queue)) &&
				!ids.includes(i.id) &&
				(owners.some(o => o.entryGeneration >= f.hold!) ||
					s.run?.deferred.some(
						d => d.ids.includes(i.id) && s.items.find(x => x.id === d.owner)!.entryGeneration >= f.hold!,
					))
			);
		})
		.map(i => i.id);
	const groups: string[][] = [];
	for (const lane of ["steer", "followUp", "nextTurn"] as const)
		groups.push(s.queues[lane].filter(id => candidates.includes(id)));
	for (const kind of s.yieldKinds)
		groups.push(
			s.queues.yield.filter(
				id =>
					candidates.includes(id) &&
					((base(s.items.find(i => i.id === id)!.fate) as { origin?: { kind: string } })?.origin?.kind ?? "") ===
						kind,
			),
		);
	groups.push(
		s.items
			.filter(i => candidates.includes(i.id) && custody(i)?.type === "irc-held")
			.sort((a, b) => (custody(a) as { order: number }).order - (custody(b) as { order: number }).order)
			.map(i => i.id),
	);
	const first = groups.flat();
	return first.concat(candidates.filter(id => !first.includes(id))).filter(id => {
		const f = base(s.items.find(i => i.id === id)!.fate);
		if (!f || f.tag === "history" || f.origin?.queue !== "yield") return true;
		const o = outcomes.find(x => x.kind === f.origin?.kind);
		return !o?.stale?.includes(id) && !o?.staleErrors?.includes(id) && o?.build !== "null" && o?.build !== "throw";
	});
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export function checkPreparation(before: State, e: Event, after: State): string[] {
	if (e.type === "prepare-claim") {
		const ids = originals(before, e.queue, e.mode, e.grouping),
			owner = before.run ? `run:${before.run.id}` : (e.continuation ?? e.id);
		if (
			!ids.length ||
			before.preparations.some(p => p.status === "claimed") ||
			before.preparations.some(p => p.id === e.id) ||
			before.run?.pending
		)
			return ["P2"];
		const actual = after.items
			.filter(i => {
				const c = custody(i);
				return c?.type === "claim" && c.operation === e.id;
			})
			.sort((a, b) => (custody(a) as { order: number }).order - (custody(b) as { order: number }).order);
		if (
			!same(
				actual.map(i => i.id),
				ids,
			) ||
			!same(
				after.queues[e.queue],
				before.queues[e.queue].filter(id => !ids.includes(id)),
			)
		)
			return ["P2"];
		if (
			actual.some(i => {
				const c = custody(i);
				return c?.type !== "claim" || c.owner !== owner || c.runId !== (before.run?.id ?? null);
			})
		)
			return ["P2"];
		for (const i of before.items)
			if (!ids.includes(i.id) && !same(i.fate, after.items.find(x => x.id === i.id)?.fate)) return ["P2"];
	}
	if (e.type === "prepare-live") {
		const expected = originals(before, "steer", e.mode, e.grouping);
		if (
			before.items.some(
				i =>
					custody(i)?.type === "live" &&
					(custody(i) as { runId: number }).runId === before.run?.id &&
					!i.deliveries,
			) ||
			!same(e.ids, expected)
		)
			return ["P2"];
		for (const [id, n] of expected.map((id, n) => [id, n] as const)) {
			const i = after.items.find(i => i.id === id),
				c = i && custody(i);
			if (!c || c.type !== "live" || c.runId !== before.run?.id || c.order !== n) return ["P2"];
		}
	}
	if (e.type === "prepare-deferred-live") {
		const expected = before.items
				.filter(i => {
					const x = custody(i);
					return x?.type === "live" && x.runId === before.run?.id && !i.deliveries;
				})
				.sort((a, b) => (a.queueStamp ?? Infinity) - (b.queueStamp ?? Infinity))
				.map(i => i.id),
			added = carry(before, e.ids, e.yieldOutcomes);
		if (!expected.length || before.run?.pending || !same(expected, e.ids) || (e.carried && !same(added, e.carried)))
			return ["P2"];
		for (const [id, n] of [...expected, ...added].map((id, n) => [id, n] as const)) {
			const x = after.items.find(i => i.id === id),
				p = x && custody(x);
			if (!p || p.type !== "delivery" || p.queue !== "steer" || p.order !== n || p.runId !== before.run?.id)
				return ["P2"];
		}
	}
	if (e.type === "prepare-batch") {
		const lane =
			e.queue ??
			(base(before.items.find(i => i.id === e.ids[0])?.fate as Fate)?.tag !== "history"
				? (base(before.items.find(i => i.id === e.ids[0])!.fate) as { origin?: { queue: string } })?.origin?.queue
				: undefined);
		if ((lane !== "steer" && lane !== "followUp") || before.run?.pending) return ["P2"];
		const claimed = claims(before, lane),
			p = e.claim ? before.preparations.find(p => p.id === e.claim) : undefined,
			expected = e.heldOnly
				? []
				: claimed.length
					? claimed.map(i => i.id)
					: originals(before, lane, e.mode, e.grouping);
		if (
			!same(e.ids, expected) ||
			(claimed.length &&
				(!p ||
					p.status !== "claimed" ||
					claimed.some(i => {
						const c = custody(i);
						return c?.type !== "claim" || c.operation !== e.claim;
					}))) ||
			(!claimed.length && !!e.claim)
		)
			return ["P2"];
		if (!claimed.length && before.preparations.some(p => p.status === "claimed")) return ["P2"];
		const added = carry(before, e.ids, e.yieldOutcomes),
			sent = e.ids.concat(added);
		if (e.carried && !same(e.carried, added)) return ["P2"];
		const owner = before.run ? `run:${before.run.id}` : (p?.owner ?? e.continuation);
		for (const [idIndex, id] of sent.entries()) {
			const i = after.items.find(i => i.id === id),
				c = i && custody(i);
			if (
				!c ||
				c.type !== "delivery" ||
				c.queue !== lane ||
				c.owner !== owner ||
				c.runId !== (before.run?.id ?? null) ||
				c.order !== idIndex
			)
				return ["P2"];
		}
		if (p && after.preparations.find(x => x.id === p.id)?.status !== "committed") return ["P2"];
		if (
			after.items.some(i => {
				const c = custody(i);
				return c?.type === "claim" && c.operation === e.claim;
			})
		)
			return ["P2"];
		for (const i of before.items)
			if (
				!sent.includes(i.id) &&
				!e.yieldOutcomes?.some(o => (base(i.fate) as { origin?: { kind: string } })?.origin?.kind === o.kind) &&
				!same(i.fate, after.items.find(x => x.id === i.id)?.fate)
			)
				return ["P2"];
	}
	if (e.type === "prepare-release" || e.type === "continuation-end") {
		const p = e.type === "prepare-release" ? before.preparations.find(p => p.id === e.claim) : null,
			owner = e.type === "continuation-end" ? before.continuations.find(c => c.id === e.id) : null;
		if (
			e.type === "prepare-release"
				? p?.status !== "claimed"
				: owner?.status !== "preparing" && owner?.status !== "cancelled"
		)
			return ["P2"];
		const returned = before.items
			.filter(i => {
				const c = custody(i);
				return e.type === "prepare-release"
					? c?.type === "claim" && c.operation === e.claim
					: (c?.type === "claim" || c?.type === "delivery") && c.owner === e.id;
			})
			.sort((a, b) => (custody(a) as { order: number }).order - (custody(b) as { order: number }).order);
		for (const lane of ["steer", "followUp"] as const) {
			const ids = returned
				.filter(i => {
					const f = base(i.fate);
					return f?.tag !== "history" && f?.origin?.queue === lane;
				})
				.map(i => i.id);
			if (!same(after.queues[lane], ids.concat(before.queues[lane]))) return ["P2"];
		}
		for (const i of returned) {
			const j = after.items.find(x => x.id === i.id),
				c = j && custody(j);
			if (!c || c.type !== "queue") return ["P2"];
		}
		if (
			(p && after.preparations.find(x => x.id === p.id)?.status !== "released") ||
			(owner && after.continuations.find(x => x.id === owner.id)?.status !== "ended")
		)
			return ["P2"];
	}
	if (e.type === "refusal" && e.accepted !== false && e.target === "claim" && e.preparation) {
		const p = before.preparations.find(p => p.id === e.preparation);
		if (!p || p.status !== "claimed" || p.runId !== (before.run?.id ?? null)) return ["P2"];
		const ids = claims(before, p.queue)
			.filter(i => {
				const c = custody(i);
				return c?.type === "claim" && c.operation === p.id;
			})
			.map(i => i.id);
		if (
			after.generation !== before.generation + 1 ||
			!after.holding ||
			!same(after.queues[p.queue].slice(0, ids.length), ids) ||
			after.preparations.find(q => q.id === p.id)?.status !== "released"
		)
			return ["P2"];
		for (const id of ids) {
			const j = after.items.find(i => i.id === id),
				f = j && base(j.fate);
			if (
				!j ||
				!f ||
				f.tag !== "held" ||
				f.hold !== (base(before.items.find(i => i.id === id)!.fate)?.hold ?? after.generation) ||
				f.custody.type !== "queue" ||
				f.custody.queue !== p.queue ||
				j.deliveries !== before.items.find(i => i.id === id)!.deliveries ||
				j.recorded !== before.items.find(i => i.id === id)!.recorded
			)
				return ["P2"];
		}
		if (!before.run)
			for (const i of before.items.filter(i => i.originKind !== "automatic" && !i.provenance && !ids.includes(i.id)))
				if (!same(i.fate, after.items.find(j => j.id === i.id)?.fate)) return ["P2"];
	}
	if (
		e.type === "model-call-start" &&
		e.ids.some(id => custody(before.items.find(i => i.id === id)!)?.type === "claim")
	)
		return ["P2"];
	if (e.type === "live-accept") {
		const r = before.requests.find(r => r.id === e.request);
		if (!r || r.target !== "live") return ["P2"];
		for (const id of r.ids) {
			const x = after.items.find(i => i.id === id),
				p = x && custody(x);
			if (
				!x ||
				(p?.type !== "live" &&
					!(
						base(before.items.find(i => i.id === id)!.fate)?.tag === "history" && base(x.fate)?.tag === "history"
					)) ||
				x.deliveries !== before.items.find(i => i.id === id)!.deliveries + 1 ||
				base(x.fate)?.tag === "entry"
			)
				return ["P2"];
		}
	}
	if (e.type === "claim" && e.continuation) {
		const owner = after.continuations.find(c => c.id === e.continuation);
		if (!owner || owner.status !== "adopted" || owner.runId !== after.run?.id) return ["P2"];
		for (const i of before.items) {
			const c = custody(i);
			if (c?.type === "delivery" && c.owner === e.continuation) {
				const n = custody(after.items.find(x => x.id === i.id)!);
				if (n?.type !== "delivery" || n.runId !== after.run?.id || n.owner !== c.owner) return ["P2"];
			}
		}
	}
	if (
		e.type === "run-end" ||
		(e.type === "abort" && e.target !== "sides") ||
		(e.type === "refusal" && e.accepted !== false && (e.target === "run" || e.target === "claim"))
	) {
		const run = before.run;
		if (run)
			for (const p of before.preparations.filter(p => p.runId === run.id && p.status === "claimed")) {
				const ids = claims(before, p.queue)
					.filter(i => {
						const c = custody(i);
						return c?.type === "claim" && c.operation === p.id;
					})
					.map(i => i.id);
				if (
					after.preparations.find(x => x.id === p.id)?.status !== "released" ||
					ids.some(id => custody(after.items.find(i => i.id === id)!)?.type !== "queue")
				)
					return ["P2"];
				if (ids.some((id, n) => after.queues[p.queue][n] !== id)) return ["P2"];
			}
	}
	if (e.type === "transcript-reset" && e.rollback) {
		for (const lane of ["steer", "followUp"] as const) {
			const returned = before.items
				.filter(i => {
					const c = custody(i);
					return (
						c &&
						(c.type === "claim" || c.type === "delivery") &&
						c.queue === lane &&
						before.continuations.some(o => o.id === c.owner && o.status === "preparing")
					);
				})
				.sort((a, b) => (custody(a) as { order: number }).order - (custody(b) as { order: number }).order)
				.map(i => i.id);
			const unchanged = before.queues[lane].filter(id => !returned.includes(id));
			if (
				returned.length
					? !same(after.queues[lane], returned.concat(unchanged))
					: !same(
							after.queues[lane].filter(id => unchanged.includes(id)),
							unchanged,
						) ||
						(!before.run && !same(after.queues[lane], unchanged))
			)
				return ["P2"];
		}
		if (
			before.preparations.some(
				p => p.status === "claimed" && after.preparations.find(n => n.id === p.id)?.status !== "released",
			) ||
			before.continuations.some(
				c => c.status === "preparing" && after.continuations.find(n => n.id === c.id)?.status !== "cancelled",
			)
		)
			return ["P2"];
	}
	for (const p of after.preparations.filter(p => p.status === "claimed")) {
		const ids = after.items.filter(i => {
			const c = custody(i);
			return c?.type === "claim" && c.operation === p.id;
		});
		if (!ids.length) return ["P2"];
		if (
			p.runId !== null
				? after.run?.id !== p.runId || after.run.refused
				: after.continuations.find(c => c.id === p.owner)?.status !== "preparing"
		)
			return ["P2"];
	}
	return [];
}
