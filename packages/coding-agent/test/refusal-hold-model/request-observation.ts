import type { State, Event, Request } from "./refusal-hold-model";
import {
	baseFate,
	stampedEntry,
	stampEntry,
	setup,
	invalidated,
	readyInput,
	derivedOwner,
	derivedAvailable,
} from "./authority-observation";
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export function checkRequestCreation(s: State, e: Event, a: State): string[] {
	if (e.type !== "model-call-start") return [];
	const r = a.requests.find(r => r.id === e.id);
	if (!r) return ["R3"];
	const get = (id: string) => s.items.find(i => i.id === id)!,
		frozen = (id: string) => get(id).fate.tag === "reserved";
	const controls =
		e.target === "side"
			? []
			: (s.run?.controls ?? []).filter(id => {
					const i = get(id),
						f = baseFate(i.fate);
					return (
						!(i.fate.tag === "spent" || (f && f.tag !== "history" && f.lease === "active")) &&
						stampedEntry(i) &&
						!frozen(id)
					);
				});
	const stamps = e.ids.concat(controls).map(id => stampEntry(get(id))),
		owners =
			e.target === "side" ? [] : stamps.filter(x => x.valid && x.authority === "explicit" && !get(x.id).provenance);
	const deferred =
		e.target === "run"
			? (s.run?.deferred ?? [])
					.filter(d => d.ids.some(id => get(id).fate.tag !== "vanished" && !get(id).carriedCount))
					.map(d => ({
						owner: {
							...stampEntry(get(d.owner)),
							valid: !!s.run?.authority.some(x => x.id === d.owner && x.valid && x.authority === "explicit"),
						},
						ids: [...d.ids],
					}))
			: [];
	let authority: Request["authority"] = [];
	if (e.target === "side") {
		const op = s.sides.find(op => op.id === e.sideId);
		if (op?.owner) {
			const i = get(op.owner);
			authority = [
				{
					...stampEntry(i),
					valid:
						(op.status === "pending" || (!!(op.multiRound || op.compaction) && op.status === "sent")) &&
						stampedEntry(i) &&
						invalidated(i) === null &&
						((op.ownerScope !== "run" &&
							setup(i) &&
							![...(s.run?.roots ?? []), ...(s.run?.controls ?? [])].includes(i.id)) ||
							(op.ownerScope !== "setup" &&
								!!s.run &&
								!s.run.refused &&
								(s.run.roots.includes(i.id) || s.run.authority.some(x => x.id === i.id)))),
				},
			];
		}
	} else if (s.run && !s.run.refused)
		authority = [
			...stamps,
			...s.run.authority,
			...e.ids.filter(id => derivedOwner(s, get(id))).map(id => stampEntry(get(get(id).provenance!.owner))),
		];
	const eligible = s.items
		.filter(i => {
			const f = baseFate(i.fate);
			return (
				i.role === "input" &&
				f?.hold !== null &&
				f?.hold !== undefined &&
				!i.carriedCount &&
				readyInput(i) &&
				i.fate.tag !== "vanished" &&
				!frozen(i.id) &&
				(owners.some(o => o.entryGeneration >= f.hold!) ||
					deferred.some(d => d.ids.includes(i.id) && d.owner.entryGeneration >= f.hold!))
			);
		})
		.map(i => ({ id: i.id, heldGeneration: baseFate(i.fate)!.hold! }));
	if (e.target === "run" && eligible.some(h => !e.ids.includes(h.id) || !e.context.includes(h.id))) return ["R3"];
	const markers = [...new Set([...e.context, ...e.ids, ...eligible.map(x => x.id)])].map(id => {
		const i = get(id),
			f = baseFate(i.fate),
			derived = !!i.provenance && (f?.tag === "derived" || (f?.tag === "history" && f.source === "derived"));
		return {
			id,
			heldGeneration: f?.hold ?? null,
			carriedBefore: i.carriedCount,
			role: i.role,
			ready: readyInput(i),
			content: i.content,
			liveFits: i.content === "user" && s.queues.steer.includes(id),
			derivedValid: derived && !i.deliveries && !s.transcript.includes(id) ? derivedAvailable(s, i) : null,
			inPlace: s.transcript.includes(id),
		};
	});
	const origins = e.ids.map(id => {
		const i = get(id),
			f = baseFate(i.fate),
			origin = f && f.tag !== "history" ? f.origin : null,
			q = Object.keys(s.queues).find(q => s.queues[q as keyof State["queues"]].includes(id)) as
				| keyof State["queues"]
				| undefined,
			queue = q ?? origin?.queue ?? null;
		return {
			id,
			queue,
			queueKind: origin?.kind ?? null,
			index: queue ? Math.max(0, s.queues[queue].indexOf(id), origin?.index ?? 0) : -1,
		};
	});
	if (
		!same(r.controls, controls) ||
		!same(r.recordContext, e.recordContext) ||
		!same(r.staleToolResults, e.staleToolResults) ||
		r.includeInterruptedThinking !== e.includeInterruptedThinking ||
		r.hold !== s.holding ||
		!same(r.owners, owners) ||
		!same(r.authority, authority) ||
		!same(r.deferredOwners, deferred) ||
		!same(r.eligible, eligible) ||
		!same(r.markers, markers) ||
		!same(r.inputOrigins, origins) ||
		!same(
			r.ownGenerations,
			stamps.filter(x => x.valid && x.authority === "own").map(x => x.entryGeneration),
		) ||
		r.deferHeld !== !!e.deferHeld ||
		r.transcriptGeneration !== s.transcriptGeneration ||
		r.viewGeneration !== s.transcriptGeneration
	)
		return ["R3"];
	return [];
}
