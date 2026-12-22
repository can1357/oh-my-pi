import { dropHasPhase } from "./input-contract";
import { isHiddenCompanion } from "./queue-shape";
import { withdrawalStopReason } from "./withdrawal-stop";
import type { State, Event, Item } from "./refusal-hold-model";
import {
	baseFate as base,
	stampedEntry,
	setup,
	invalidated,
	readyInput,
	derivedOwner,
	derivedAvailable,
	preparationCompanionOwner,
} from "./authority-observation";
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export function coreAdmissibility(s: State, e: Event): string[] {
	const get = (id: string) => s.items.find(i => i.id === id)!,
		fate = (id: string) => base(get(id).fate),
		queue = (i: Item) => {
			const f = base(i.fate);
			return i.fate.tag !== "reserved" &&
				f &&
				f.tag !== "history" &&
				(f.custody.type === "queue" || f.custody.type === "claim")
				? f.custody.queue
				: null;
		},
		req = (id: string) => s.requests.find(r => r.id === id),
		run = s.run;
	const wakeFold =
		e.type === "fold" &&
		e.disposition === "record" &&
		["user-wake-cancel", "user-wake-error"].includes(e.route ?? "") &&
		e.ids.every(id => {
			const i = get(id),
				f = i && base(i.fate);
			return i?.source === "user-wake" && i.attribution === "user" && f?.tag !== "history" && !!f?.wakeRecord;
		});
	const cancelled = (id: string) => {
		const i = get(id),
			f = i && base(i.fate);
		return !!f && f.tag !== "history" && f.phase === "cancelled-setup";
	};
	if (
		(e.type === "input-result" &&
			cancelled(e.id) &&
			(e.outcome !== "dropped" || !dropHasPhase(e.dropPhase, "turn-setup"))) ||
		(e.type === "entry" && !!e.parent && cancelled(e.parent)) ||
		(e.type === "derived" && typeof e.owner === "string" && cancelled(e.owner)) ||
		(e.type === "side-call" && !!e.owner && cancelled(e.owner)) ||
		(e.type === "enqueue" && cancelled(e.id)) ||
		(e.type === "boundary-offer" && cancelled(e.id))
	)
		return ["A7"];
	if (
		((e.type === "ready" ||
			e.type === "claim" ||
			e.type === "prepare-live" ||
			e.type === "prepare-batch" ||
			e.type === "prepare-boundary" ||
			e.type === "prepare-deferred-live" ||
			(e.type === "fold" && e.disposition !== "observe" && !wakeFold)) &&
			e.ids.some(cancelled)) ||
		(e.type === "claim" && !!e.controls?.some(cancelled)) ||
		(e.type === "model-call-start" && [...e.ids, ...e.context].some(cancelled)) ||
		((e.type === "irc-take-held" || e.type === "yield-take") && !!e.carrier && cancelled(e.carrier))
	)
		return ["A7"];
	if (e.type === "entry" && !e.parent) {
		const guard = e.setupGuard,
			role = e.role ?? "input",
			allowed: readonly (readonly string[])[] =
				role === "control"
					? [["post-prompt"], ["P", "post-prompt"], ["post-prompt", "dispose"], ["P", "post-prompt", "dispose"]]
					: role === "side"
						? [[], ["P"]]
						: e.kind === "auto-continue"
							? [
									["P", "post-prompt"],
									["P", "post-prompt", "dispose"],
								]
							: e.kind === "explicit"
								? [
										[],
										["P"],
										["P", "abort"],
										["S-direct"],
										["P", "S-direct"],
										["dispose"],
										["P", "dispose"],
										["S-direct", "dispose"],
										["P", "S-direct", "dispose"],
									]
								: [
										[],
										["P"],
										["P", "abort"],
										["S-direct"],
										["P", "S-direct"],
										["S-wait", "dispose"],
										["P", "S-direct", "dispose"],
										["dispose"],
										["P", "dispose"],
										["S-direct", "dispose"],
									];
		if (
			!guard ||
			new Set(guard).size !== guard.length ||
			!allowed.some(g => g.length === guard.length && g.every(k => guard.includes(k as (typeof guard)[number])))
		)
			return ["A8"];
	}
	if (e.type === "live-decline") {
		const r = e.request && req(e.request),
			unaccepted = s.items.some(i => {
				const f = base(i.fate);
				return (
					f && f.tag !== "history" && f.custody.type === "live" && f.custody.runId === run?.id && !i.deliveries
				);
			});
		if (
			!run ||
			(e.request ? !r || r.target !== "live" || r.status !== "started" || run.pending !== r.id : !unaccepted)
		)
			return ["A5"];
	}
	if (e.type === "run-end" && e.outcome && (e.outcome === "refused") !== !!run?.refused) return ["A5"];
	if (e.type === "abort-stranded") {
		const outcomes = new Set(
				e.ids.map(id => (run?.streaming ? "followUp" : s.holding && !stampedEntry(get(id)) ? "held" : "record")),
			),
			required = run?.streaming
				? "followUp"
				: s.holding && e.ids.some(id => !stampedEntry(get(id)))
					? "held"
					: "record";
		if (outcomes.size > 1 || e.outcome !== required) return ["A5"];
	}
	if (
		run &&
		!run.streaming &&
		((e.type === "abort" && (e.target ?? "all") !== "sides") ||
			(e.type === "derived" &&
				typeof e.owner === "string" &&
				[...run.roots, ...run.controls, ...run.prepared, ...run.boundary].includes(e.owner)) ||
			(e.type === "side-call" &&
				!!e.owner &&
				[...run.roots, ...run.controls, ...run.prepared, ...run.boundary].includes(e.owner)) ||
			(e.type === "refusal" && e.accepted !== false && ["run", "claim"].includes(e.target)))
	)
		return ["A5"];
	if (e.type === "refusal" && e.accepted !== false && e.preparation) {
		const p = s.preparations.find(p => p.id === e.preparation);
		if (
			e.target !== "claim" ||
			!p ||
			p.status !== "claimed" ||
			p.runId !== (run?.id ?? null) ||
			(p.runId === null && s.continuations.find(c => c.id === p.owner)?.status !== "preparing")
		)
			return ["A5"];
	}
	if (e.type === "derived" && typeof e.owner === "string") {
		const owner = get(e.owner),
			producer = e.producer ? s.sides.find(o => o.id === e.producer) : undefined,
			active =
				!!owner &&
				(setup(owner) ||
					preparationCompanionOwner(s, owner.id, e.kind) ||
					(!!run &&
						!run.refused &&
						(run.roots.includes(owner.id) ||
							run.prepared.includes(owner.id) ||
							run.authority.some(a => a.id === owner.id && a.valid)))),
			authority =
				!!owner &&
				(stampedEntry(owner) ||
					!!run?.authority.some(a => a.id === owner.id && a.valid) ||
					preparationCompanionOwner(s, owner.id, e.kind));
		if (
			!owner ||
			owner.fate.tag === "vanished" ||
			(!producer &&
				owner?.originKind === "automatic" &&
				["memory-recall", "mode", "keyword", "attachment", "prelude"].includes(e.kind) &&
				!preparationCompanionOwner(s, owner.id, e.kind)) ||
			(!producer && fate(owner.id)?.transcript !== s.transcriptGeneration) ||
			(!producer && invalidated(owner) === null && (!authority || !active))
		)
			return ["A5"];
	}
	if (
		(e.type === "prepare-batch" || e.type === "prepare-claim") &&
		!run &&
		e.continuation &&
		s.continuations.some(c => c.id === e.continuation && c.status !== "preparing")
	)
		return ["A5"];
	if (e.type === "entry" && e.parent) {
		const i = get(e.parent),
			f = i && base(i.fate);
		if (
			!i ||
			!f ||
			f.tag === "history" ||
			!["setup", "ready", "possibly-cancelled-setup"].includes(f.phase) ||
			f.custody.type !== "entered" ||
			i.fate.tag === "reserved" ||
			i.deliveries ||
			i.recorded ||
			f.transcript !== s.transcriptGeneration
		)
			return ["A5"];
	}
	if (e.type === "payload-sent") {
		const r = req(e.request);
		if (
			!r ||
			r.status !== "started" ||
			r.settled ||
			(!(r.target === "side" && s.sides.some(op => op.id === r.sideId)) &&
				r.transcriptGeneration !== s.transcriptGeneration) ||
			!eq(r.context, e.context)
		)
			return ["A5"];
	}
	if (e.type === "refusal" && e.accepted !== false) {
		if ("touched" in e) return ["A5"];
		if (e.source === "cost-cap" && run?.pending) return ["A5"];
		if (e.request) {
			const r = req(e.request);
			if (
				!r ||
				(r.status !== "started" && !(e.source === "live-run" && e.target === "run" && r.status === "accepted")) ||
				(e.target === "side" ? r.sideId !== e.sideId : r.runId !== run?.id)
			)
				return ["A5"];
		}
	}
	if (e.type === "abort") {
		const active = s.sides.filter(
			o =>
				(o.roundPhase !== "finished" || (o.kind === "branch-summary" && !!o.summaryAbort && !o.summaryClosed)) &&
				(!e.sideIds || e.sideIds.includes(o.id)),
		);
		if (e.target === "sides" && !active.length) return ["A5"];
		for (const id of e.drop ?? []) {
			const i = get(id);
			if (
				!i?.provenance ||
				s.transcript.includes(id) ||
				!run ||
				![
					...run.roots,
					...run.controls,
					...run.prepared,
					...run.boundary,
					...s.requests.filter(r => r.id === run.pending).flatMap(r => r.ids),
				].includes(i.provenance.owner)
			)
				return ["A5"];
		}
	}
	if (e.type === "abort-queues") {
		const editable = s.items.filter(i => queue(i) && i.fate.tag !== "reserved" && !i.recorded && !i.deliveries),
			expected = editable.filter(i => i.source === "session-stop-continuation").map(i => i.id);
		if (e.cause === "user-interrupt")
			for (const lane of ["steer", "followUp"] as const) {
				let adjacent = false;
				for (const id of [...s.queues[lane]].reverse()) {
					const i = get(id);
					if (!editable.includes(i)) continue;
					const user =
						(i.content === "user" || (i.content === "custom" && i.attribution === "user" && i.display)) &&
						i.attribution !== "agent";
					if (i.content !== "developer" && i.display && !user) adjacent = true;
					else if (!(adjacent && isHiddenCompanion(i))) {
						expected.push(id);
						adjacent = false;
					}
				}
			}
		if (!eq([...new Set(expected)].sort(), [...e.ids].sort())) return ["A5"];
	}
	if (
		e.type === "claim" &&
		e.ids.some(id => {
			const f = fate(id);
			return f && f.tag !== "history" && f.triggerTurn === false;
		})
	)
		return ["A7"];
	if (e.type === "claim") {
		if (
			s.wake.drainPaused &&
			e.ids.some(
				id =>
					s.yieldDeliveries.some(d => d.mode === "idle" && d.ids.includes(id)) ||
					["yield", "aside"].includes(queue(get(id)) ?? ""),
			)
		)
			return ["A5"];
		const all = [...e.ids, ...(e.controls ?? [])];
		if (e.ids.some(id => get(id).provenance && !all.includes(get(id).provenance!.owner))) return ["A5"];
		if (
			e.ids.some(id => base(get(id).fate)?.tag !== "held" && ["yield", "aside"].includes(queue(get(id)) ?? "")) &&
			e.ids.some(id => ["steer", "followUp"].includes(queue(get(id)) ?? ""))
		)
			return ["A5"];
		if (
			e.outcome === "busy" &&
			(!run?.streaming ||
				e.controls?.length ||
				!e.ids.length ||
				new Set(e.ids).size !== e.ids.length ||
				e.ids.some(id => {
					const i = get(id);
					return (
						i.role !== "input" ||
						base(i.fate)?.hold !== null ||
						i.deliveries ||
						i.recorded ||
						i.fate.tag === "reserved" ||
						!readyInput(i) ||
						!["yield", "aside"].includes(queue(i) ?? "")
					);
				}))
		)
			return ["A5"];
	}
	if (e.type === "enqueue") {
		const i = get(e.id);
		if (i.provenance) {
			const p = i.provenance,
				approved =
					["checkpoint", "wrap-up", "advisor-card"].includes(p.kind) ||
					(p.kind === "ttsr-injection" && e.queue === "aside");
			if (
				!approved ||
				p.expiry !== "hold" ||
				!(
					["steer", "followUp", "nextTurn"].includes(e.queue) ||
					(p.kind === "ttsr-injection" && e.queue === "aside")
				) ||
				!run?.exists ||
				run.refused ||
				!derivedOwner(s, i)
			)
				return ["A5"];
		}
	}
	if (e.type === "request-end" || e.type === "request-stop") {
		const r = req(e.request),
			ending = e.type === "request-stop" ? "stopped" : e.outcome;
		if (e.type === "request-end" && e.stopCause === "hold") return ["A5"];
		if (r?.status === ending) return [];
		if (
			!r ||
			r.status !== "started" ||
			(!(r.target === "side" && s.sides.some(op => op.id === r.sideId)) &&
				r.transcriptGeneration !== s.transcriptGeneration)
		)
			return ["A5"];
		if (r.target === "side") {
			const op = s.sides.find(o => o.id === r.sideId);
			if (!op || op.status === "cancelled" || (op.status === "refused" && ending !== "refused")) return ["A5"];
		} else if (!run || run.id !== r.runId || run.pending !== r.id) return ["A5"];
	}
	if (e.type === "turn-end-before-permission" && e.stopCause === "withdrawn")
		return withdrawalStopReason(s, e) ? ["X3"] : [];
	if (e.type === "turn-end-before-permission") {
		if (!run?.streaming || run.pending) return ["A5"];
		const live = s.items
				.filter(i => {
					const f = base(i.fate);
					return (
						f &&
						f.tag !== "history" &&
						f.custody.type === "live" &&
						f.custody.runId === run.id &&
						i.deliveries &&
						!i.recorded
					);
				})
				.map(i => i.id),
			roots = [
				...run.prepared,
				...run.boundary,
				...(!run.exists && !run.prepared.length && !run.boundary.length ? run.roots : []),
				...live,
			],
			expected =
				run.refused && run.endingInputs
					? run.endingInputs
					: [
							...new Set([
								...roots,
								...s.items
									.filter(i => i.provenance && [...roots, ...run.controls].includes(i.provenance.owner))
									.map(i => i.id),
							]),
						].filter(id => {
							const i = get(id),
								f = fate(id);
							return (
								i.role === "input" &&
								(!i.deliveries || live.includes(id)) &&
								i.fate.tag !== "vanished" &&
								f?.transcript === s.transcriptGeneration
							);
						});
		if (!eq([...e.ids].sort(), [...expected].sort())) return ["A5"];
		if (
			e.ids.some(id => {
				const i = get(id);
				return (
					i.provenance &&
					!(
						run.refused &&
						run.endingInputs?.includes(id) &&
						i.fate.tag === "vanished" &&
						i.fate.reason === "refusal"
					) &&
					!e.ids.includes(i.provenance.owner) &&
					!run.controls.includes(i.provenance.owner)
				);
			})
		)
			return ["A5"];
		if (
			!run.refused &&
			(e.recorded.some(id => !e.ids.includes(id) || fate(id)?.hold !== null) ||
				e.ids.some(
					id =>
						get(id).role !== "input" ||
						get(id).fate.tag === "vanished" ||
						fate(id)?.transcript !== s.transcriptGeneration ||
						get(id).fate.tag === "reserved",
				))
		)
			return ["A5"];
		for (const id of e.recorded) {
			const i = get(id);
			if (i.provenance && !s.transcript.includes(i.provenance.owner) && !e.recorded.includes(i.provenance.owner))
				return ["A5"];
		}
	}
	if (
		e.type === "run-end" &&
		run?.streaming &&
		!run.refused &&
		!s.conversation.records.some(o => o.role === "assistant" && o.outcome === "error" && o.runId === run.id) &&
		run.roots.some(id => {
			const i = get(id);
			return (
				!i.deliveries &&
				i.fate.tag !== "vanished" &&
				!s.transcript.includes(id) &&
				!s.requests.some(r => r.runId === run.id && r.ids.includes(id) && r.status !== "started")
			);
		})
	)
		return ["A5"];
	if (e.type === "model-call-start") {
		for (const id of e.ids) {
			const i = get(id),
				f = fate(id),
				owner = i.provenance && f?.tag === "derived" ? i.provenance.owner : null;
			if (!owner) continue;
			if (
				!derivedAvailable(s, i) ||
				(!e.ids.includes(owner) &&
					(!run ||
						run.refused ||
						!(
							(run.controls.includes(owner) && fate(owner)?.tag !== "history") ||
							run.authority.some(a => a.id === owner && a.valid)
						)))
			)
				return ["A5"];
		}
		const entries = [...e.ids, ...(e.target === "side" ? [] : (run?.controls ?? []))]
			.map(get)
			.filter(i => stampedEntry(i));
		if (
			s.holding &&
			!entries.some(i => i.originKind === "explicit") &&
			new Set(entries.filter(i => i.originKind === "own").map(i => i.entryGeneration)).size > 1
		)
			return ["A5"];
		if (s.pendingWithhold.length) return ["A5"];
		if (e.target !== "side" && run?.controls.some(id => get(id).fate.tag === "reserved")) return ["A5"];
		if (
			e.ids.some(id => {
				const i = get(id),
					f = base(i.fate);
				return (
					!readyInput(i) ||
					i.fate.tag === "reserved" ||
					(i.deliveries &&
						!(f && f.tag !== "history" && f.custody.type === "live" && !i.recorded) &&
						!s.requests.some(
							r => r.runId === run?.id && r.target === "live" && r.status === "accepted" && r.ids.includes(id),
						)) ||
					(s.transcript.includes(id) &&
						f?.tag === "history" &&
						f.source !== "held" &&
						(!run?.roots.includes(id) || f.lease !== "live") &&
						!s.requests.some(
							r => r.runId === run?.id && r.target === "live" && r.status === "accepted" && r.ids.includes(id),
						))
				);
			})
		)
			return ["A5"];
		if (
			e.target === "live" &&
			(e.ids.some(id => get(id).content !== "user" || fate(id)?.hold !== null) ||
				!s.requests.some(r => r.runId === run?.id && r.target === "run" && r.status === "accepted"))
		)
			return ["A5"];
		const explicit = e.ids.filter(id => stampedEntry(get(id)) && get(id).originKind === "explicit"),
			controls =
				e.target === "side"
					? []
					: (run?.controls ?? []).filter(id => stampedEntry(get(id)) && get(id).originKind === "explicit");
		if (e.deferHeld && (e.target !== "live" || !explicit.length)) return ["A5"];
		for (const id of e.ids) {
			const i = get(id),
				f = fate(id);
			if (
				f?.hold !== null &&
				f?.hold !== undefined &&
				!i.carriedCount &&
				!explicit
					.concat(controls)
					.some(
						owner =>
							get(owner).entryGeneration >= f.hold! &&
							(controls.includes(owner) ||
								s.transcript.includes(id) ||
								e.context.indexOf(owner) < e.context.indexOf(id)),
					) &&
				!run?.deferred.some(d => d.ids.includes(id) && get(d.owner).entryGeneration >= f.hold!)
			)
				return ["A5"];
		}
	}
	return [];
}
