import { withholdReason } from "./refused-records";
import { givebackReason } from "./built-giveback";
import { publicationIds } from "./side-publication";
import type { State, Event, Fate } from "./refusal-hold-model";
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
export function familyAdmissibility(s: State, e: Event): string[] {
	if (e.type === "irc-take-held" || (e.type === "yield-take" && e.mode === "held")) {
		const owner = e.carrier ? s.items.find(i => i.id === e.carrier) : undefined,
			f = owner && base(owner.fate),
			entry =
				(f?.tag === "entry" && f.lease !== "active") ||
				(f?.tag === "history" && f.source === "entry" && f.lease === "live"),
			active =
				!!owner &&
				!!s.run &&
				!s.run.refused &&
				[...s.run.roots, ...s.run.controls, ...s.run.prepared, ...s.run.boundary].includes(owner.id),
			deferred =
				!!owner &&
				s.run?.deferred.some(d => d.owner === owner.id) &&
				s.run.authority.some(a => a.id === owner.id && a.valid);
		if (
			!owner ||
			owner.originKind !== "explicit" ||
			owner.provenance ||
			owner.entryGeneration !== e.generation ||
			!(
				(entry &&
					f?.hold === null &&
					((f.tag !== "history" &&
						["setup", "ready", "possibly-cancelled-setup"].includes(f.phase) &&
						f.custody.type === "entered" &&
						owner.fate.tag !== "reserved") ||
						active)) ||
				deferred
			)
		)
			return ["A3"];
	}
	const input = (id: string) => s.items.find(i => i.id === id),
		openRun = () => !!s.run?.exists && s.run.streaming && !s.run.refused && !s.run.pending;
	if (e.type === "drain-discard-built" && e.ids) return givebackReason(s, e) ? ["A3"] : [];
	if (
		e.type === "prepare-claim" &&
		(s.disposed ||
			(s.run && (!s.run.streaming || s.run.refused || !!s.run.pending)) ||
			s.preparations.some(p => p.id === e.id || p.status === "claimed"))
	)
		return ["A3"];
	if (e.type === "prepare-release" && !s.preparations.some(p => p.id === e.claim && p.status === "claimed"))
		return ["A3"];
	if (
		e.type === "continuation-end" &&
		!s.continuations.some(c => c.id === e.id && (c.status === "preparing" || c.status === "cancelled"))
	)
		return ["A3"];
	if (
		(e.type === "prepare-live" ||
			e.type === "prepare-deferred-live" ||
			e.type === "prepare-boundary" ||
			e.type === "boundary-drain" ||
			e.type === "drain-begin") &&
		!openRun()
	)
		return ["A3"];
	if (e.type === "boundary-offer") {
		const i = input(e.id),
			f = i && base(i.fate);
		if (
			!i ||
			!f ||
			f.tag === "history" ||
			i.fate.tag === "reserved" ||
			f.custody.type !== "entered" ||
			i.recorded ||
			i.role !== "input"
		)
			return ["A3"];
	}
	if (e.type === "boundary-drain" && s.boundaryDrains.some(d => d.id === e.id || !d.complete)) return ["A3"];
	if (e.type === "boundary-build" || e.type === "boundary-finish") {
		const d = s.boundaryDrains.find(d => d.id === e.drain);
		if (!d || d.complete) return ["A3"];
		if (
			e.type === "boundary-build" &&
			(!openRun() ||
				d.runId !== s.run?.id ||
				d.refusalAt !== null ||
				!Number.isInteger(e.count) ||
				e.count < 1 ||
				e.count > d.units.length - d.cursor)
		)
			return ["A3"];
		if (e.type === "boundary-finish" && d.refusalAt === null && d.cursor !== d.units.length) return ["A3"];
	}
	if (e.type === "drain-begin" && s.drains.some(d => d.id === e.id)) return ["A3"];
	if (e.type === "drain-build" || e.type === "drain-complete" || e.type === "drain-discard-built") {
		const d = s.drains.find(d => d.id === e.drain);
		if (!d || (d.complete && e.type !== "drain-discard-built")) return ["A3"];
		if (e.type === "drain-build" && (!openRun() || !Number.isInteger(e.count) || e.count < 1)) return ["A3"];
	}
	if (e.type === "drain-discard-built") {
		const d = s.drains.find(d => d.id === e.drain);
		if (
			!d ||
			d.queue !== "yield" ||
			!d.built.some(id => {
				const f = base(input(id)!.fate);
				return f && f.tag !== "history" && f.custody.type === "boundary";
			})
		)
			return ["A3"];
	}
	if (e.type === "prepare-batch") {
		const first = input(e.ids[0]),
			f = first && base(first.fate),
			lane = e.queue ?? (f && f.tag !== "history" ? f.origin?.queue : undefined);
		if (
			(lane !== "steer" && lane !== "followUp") ||
			e.ids.some(id => {
				const i = input(id),
					g = i && base(i.fate);
				return !i || i.recorded || !!i.provenance || !g || g.tag === "history" || g.origin?.queue !== lane;
			})
		)
			return ["P2"];
	}
	if (e.type === "claim" && e.continuation) {
		const owner = s.continuations.find(c => c.id === e.continuation);
		if (!owner || owner.status !== "preparing") return ["P2"];
	}
	if (e.type === "drain-complete" && e.actual) {
		const d = s.drains.find(d => d.id === e.drain),
			expected = d?.members.filter(id => {
				const i = input(id),
					f = i && base(i.fate);
				return f && f.tag !== "history" && f.custody.type === "drain" && f.custody.operation === e.drain;
			});
		if (!expected || JSON.stringify(e.actual) !== JSON.stringify(expected)) return ["O1"];
	}
	if (
		e.type === "prepare-batch" &&
		(s.disposed ||
			(s.run && (!s.run.streaming || s.run.refused || !!s.run.pending)) ||
			(!s.run && !e.claim && !e.continuation))
	)
		return ["A3"];
	if (e.type === "compact-history") {
		const op = s.sides.find(op => op.id === e.sideId);
		if (
			!op ||
			op.kind !== "compaction" ||
			op.status !== "sent" ||
			op.roundPhase !== "finished" ||
			input(e.summary) ||
			JSON.stringify([...e.summarized, ...e.kept]) !== JSON.stringify(s.providerHistory)
		)
			return ["A3"];
		for (const id of e.summarized) {
			const i = input(id),
				f = i && base(i.fate);
			if (i && !i.carriedCount && ((f?.hold !== null && f?.hold !== undefined) || s.pendingWithhold.includes(id)))
				return ["A3"];
		}
	}
	if (withholdReason(s, e)) return ["A3"];
	if (e.type === "run-end" && !s.run) return ["A3"];
	if (e.type === "yield-register" && e.registration && s.yieldRegistry.some(r => r.id === e.registration))
		return ["A3"];
	if (e.type === "yield-unregister" && !s.yieldRegistry.some(r => r.id === e.registration)) return ["A3"];
	if (e.type === "irc-clear" && s.ircSnapshots.some(x => x.id === e.id)) return ["A3"];
	if (e.type === "irc-restore" && !s.ircSnapshots.some(x => x.id === e.snapshot && !x.restored)) return ["A3"];
	if (e.type === "irc-take-held" && s.ircTakes.some(x => x.id === e.id)) return ["A3"];
	if (e.type === "irc-restore-held") {
		const t = s.ircTakes.find(t => t.id === e.take),
			i = input(e.id),
			f = i && base(i.fate);
		if (
			!t ||
			!t.ids.includes(e.id) ||
			t.restored.includes(e.id) ||
			!f ||
			f.tag === "history" ||
			f.custody.type !== "irc-taken" ||
			f.custody.operation !== e.take
		)
			return ["A3"];
	}
	if (e.type === "yield-take" && s.yieldDeliveries.some(x => x.id === e.id)) return ["A3"];
	if (e.type === "yield-settle" && !s.yieldDeliveries.some(d => d.id === e.delivery && d.status === "open"))
		return ["A3"];
	if (e.type === "ttsr-match" || e.type === "ttsr-reserve" || e.type === "ttsr-release") {
		if (new Set(e.rules).size !== e.rules.length) return ["A3"];
		if (
			e.type === "ttsr-reserve" &&
			(!e.rules.length ||
				e.rules.some(r => !s.ttsr.pending.includes(r)) ||
				input(e.item)?.customType !== "ttsr-injection")
		)
			return ["A3"];
		if (e.type === "ttsr-release" && !s.ttsr.tokens.some(t => t.id === e.token)) return ["A3"];
	}
	if (
		e.type === "wake-gate" &&
		(e.gate === "peerHolds"
			? typeof e.value !== "number" || e.value < 0 || !Number.isInteger(e.value)
			: typeof e.value !== "boolean")
	)
		return ["A3"];
	if (e.type === "transcript-reset") {
		const records = e.history.map(id => {
			const source = e.load?.find(x => x.id === id)?.from ?? id;
			return input(source)?.recordId;
		});
		if (new Set(records).size !== records.length) return ["A3"];
		if (new Set(e.keep).size !== e.keep.length || new Set(e.history).size !== e.history.length) return ["A3"];
		for (const id of e.keep) {
			const i = input(id),
				f = i && base(i.fate);
			if (
				!i ||
				!f ||
				f.tag === "history" ||
				!(
					(f.custody.type === "queue" &&
						((["branch", "navigate-tree"].includes(e.kind) && ["steer", "followUp"].includes(f.custody.queue)) ||
							(e.kind !== "dispose" && f.custody.queue === "yield"))) ||
					(["branch", "navigate-tree", "btw"].includes(e.kind) &&
						(f.custody.type === "irc-held" ||
							(f.custody.type === "queue" &&
								["interrupt", "aside", "idleWake", "deferredWake"].includes(f.custody.queue)))) ||
					(e.kind === "navigate-tree" && f.custody.type === "queue" && f.custody.queue === "nextTurn")
				)
			)
				return ["A3"];
		}
		for (const id of e.history) {
			if (publicationIds(e).includes(id)) continue;
			const load = e.load?.find(x => x.id === id),
				i = input(load?.from ?? id),
				f = i && base(i.fate);
			if (!i || !i.recorded || (!load && (!f || f.tag !== "history"))) return ["A3"];
		}
	}
	if (e.type === "queue-operation") {
		const q = e.call,
			check = (lane: "steer" | "followUp", keep: string[]) => {
				const claim = s.items
						.filter(i => {
							const f = base(i.fate);
							return f?.tag !== "history" && f?.custody.type === "claim" && f.custody.queue === lane;
						})
						.sort(
							(a, b) =>
								(base(a.fate) as { custody: { order: number } }).custody.order -
								(base(b.fate) as { custody: { order: number } }).custody.order,
						)
						.map(i => i.id),
					ids = claim.concat(s.queues[lane]);
				let last = -1;
				for (const id of keep) {
					const n = ids.indexOf(id);
					if (n <= last) return false;
					last = n;
				}
				return true;
			};
		if (
			(q.type === "replace" && !check(q.queue, q.keep)) ||
			(q.type === "replace-lanes" && (!check("steer", q.steer) || !check("followUp", q.followUp)))
		)
			return ["A3"];
	}
	return [];
}
