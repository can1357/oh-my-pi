import { inspect, rawItem, settle, type State, type Fate } from "./refusal-hold-model";
import { captureCarry } from "./carry-sources";
import { heldAdditions } from "./preparation";
import { buildYield, type YieldOutcome } from "./special-operations";
export type Producer = "image-description" | "step" | "guide" | "memory" | "todo" | "reminder";
export interface BoundaryUnit {
	source: "irc" | "held" | "yield" | Producer;
	ids: string[];
	thunk: boolean;
}
export interface BoundaryDrain {
	id: string;
	runId: number;
	boundary: "work" | "stop";
	units: BoundaryUnit[];
	sources: { id: string; fate: Fate }[];
	cursor: number;
	built: string[];
	wire: string[][];
	refusalAt: number | null;
	complete: boolean;
}
export type BoundaryEvent =
	| { type: "boundary-offer"; id: string; source: Producer }
	| {
			type: "boundary-drain";
			id: string;
			boundary: "work" | "stop";
			keepPeerMessages?: boolean;
			yieldOutcomes?: YieldOutcome[];
	  }
	| { type: "boundary-build"; drain: string; count: number; outcomes?: YieldOutcome[] }
	| { type: "boundary-finish"; drain: string };
export function boundaryUnits(s: State, boundary: "work" | "stop", keepPeerMessages = false): BoundaryUnit[] {
	const records = [...s.queues.interrupt, ...s.queues.aside].filter(id => !keepPeerMessages || !rawItem(s, id).peer),
		host = heldAdditions(s, records).filter(
			id => !["steer", "followUp"].includes(inspect(rawItem(s, id)).queueReturn?.queue ?? ""),
		);
	const units: BoundaryUnit[] = [
		...records.map(id => ({ source: "irc" as const, ids: [id], thunk: true })),
		...host.map(id => ({ source: "held" as const, ids: [id], thunk: true })),
	];
	for (const kind of s.yieldKinds) {
		const ids = s.queues.yield.filter(id => {
			const i = inspect(rawItem(s, id));
			return i.queueKind === kind && i.heldGeneration === null;
		});
		if (ids.length) units.push({ source: "yield", ids, thunk: true });
	}
	for (const source of ["step", "image-description", "guide", "memory", "todo", "reminder"] as const) {
		if ((source === "step" || source === "image-description") && boundary !== "work") continue;
		for (const i of s.items
			.map(inspect)
			.filter(i => i.custody?.type === "producer" && i.custody.source === source)
			.sort((a, b) => (a.custody as { order: number }).order - (b.custody as { order: number }).order))
			units.push({ source, ids: [i.id], thunk: true });
	}
	return units;
}
export function boundaryReason(s: State, e: BoundaryEvent): string | undefined {
	if (e.type === "boundary-offer") {
		const i = s.items.find(i => i.id === e.id),
			x = i && inspect(i);
		if (
			!["step", "image-description", "guide", "memory", "todo", "reminder"].includes(e.source) ||
			!x ||
			x.role !== "input" ||
			x.place !== "entered" ||
			x.vanished ||
			x.recorded
		)
			return "Boundary offer needs an existing producer-owned input";
		return;
	}
	if (e.type === "boundary-drain") {
		if (
			!s.run?.exists ||
			!s.run.streaming ||
			s.run.refused ||
			s.run.pending ||
			s.boundaryDrains.some(d => d.id === e.id || !d.complete)
		)
			return "Boundary capture needs one current run and a fresh drain";
		return;
	}
	const d = s.boundaryDrains.find(d => d.id === e.drain);
	if (!d || d.complete) return "Boundary drain is resolved exactly once";
	if (
		e.type === "boundary-build" &&
		(s.run?.id !== d.runId ||
			s.run.pending ||
			s.run.refused ||
			d.refusalAt !== null ||
			!Number.isInteger(e.count) ||
			e.count < 1 ||
			e.count > d.units.length - d.cursor)
	)
		return "Boundary build needs the next unrefused ordered prefix";
	if (e.type === "boundary-finish" && d.refusalAt === null && d.cursor !== d.units.length)
		return "Unrefused boundary must evaluate every entry";
}
export function applyBoundary(s: State, e: BoundaryEvent): void {
	if (e.type === "boundary-offer") {
		const order = s.items.filter(i => inspect(i).custody?.type === "producer").length;
		settle(s, [e.id], { type: "ready" });
		settle(s, [e.id], { type: "custody", custody: { type: "producer", source: e.source, order } });
		return;
	}
	if (e.type === "boundary-drain") {
		if (!s.run) return;
		const units = boundaryUnits(s, e.boundary, e.keepPeerMessages),
			held = units.filter(u => u.source === "held").flatMap(u => u.ids),
			sources = units.flatMap(u => u.ids).map(id => ({ id, fate: structuredClone(rawItem(s, id).fate) }));
		const survivors = captureCarry(s, `boundary:${e.id}`, held, e.yieldOutcomes),
			kept = units.filter(u => u.source !== "held" || survivors.includes(u.ids[0]));
		const grouped: BoundaryUnit[] = [];
		for (const u of kept) {
			if (u.source === "held" && inspect(rawItem(s, u.ids[0])).queueReturn?.queue === "yield") {
				const kind = inspect(rawItem(s, u.ids[0])).queueKind,
					found = grouped.find(
						g =>
							g.source === "held" &&
							inspect(rawItem(s, g.ids[0])).queueReturn?.queue === "yield" &&
							inspect(rawItem(s, g.ids[0])).queueKind === kind,
					);
				if (found) found.ids.push(...u.ids);
				else grouped.push({ ...u, ids: [...u.ids] });
			} else grouped.push(u);
		}
		const d: BoundaryDrain = {
			id: e.id,
			runId: s.run!.id,
			boundary: e.boundary,
			units: grouped,
			sources,
			cursor: 0,
			built: [],
			wire: [],
			refusalAt: null,
			complete: false,
		};
		s.boundaryDrains.push(d);
		grouped.forEach((u, n) =>
			u.ids.forEach(id =>
				settle(s, [id], { type: "custody", custody: { type: "drain", operation: e.id, order: n } }),
			),
		);
		return;
	}
	const d = s.boundaryDrains.find(d => d.id === e.drain)!;
	if (e.type === "boundary-build") {
		if (!s.run) return;
		for (const u of d.units.slice(d.cursor, d.cursor + e.count)) {
			const gated = (u.source === "guide" || u.source === "memory") && d.boundary !== "work" && !d.built.length;
			if (gated) {
				for (const id of u.ids)
					settle(s, [id], {
						type: "custody",
						custody: {
							type: "producer",
							source: u.source as Producer,
							order: d.sources.findIndex(x => x.id === id),
						},
					});
				continue;
			}
			const ids = u.source === "yield" ? buildYield(s, u.ids, e.outcomes) : u.ids;
			d.built.push(...ids);
			if (ids.length) d.wire.push(ids);
			ids.forEach(id => {
				settle(s, [id], {
					type: "custody",
					custody: { type: "boundary", operation: d.id, runId: d.runId, order: d.built.indexOf(id) },
				});
				s.run!.boundary.push(id);
			});
		}
		d.cursor += e.count;
		return;
	}
	if (d.refusalAt !== null) {
		const irc = d.units
				.slice(0, d.cursor)
				.filter(u => u.source === "irc")
				.flatMap(u => u.ids),
			held = d.units.filter(u => u.source === "held").flatMap(u => u.ids);
		held.forEach((id, order) =>
			settle(s, [id], { type: "custody", custody: { type: "host-return", runId: d.runId, order } }),
		);
		if (irc.length) settle(s, irc, { type: "irc-refused-return", generation: s.generation });
		for (const u of [...d.units].reverse()) {
			const consumed = d.units.indexOf(u) < d.cursor;
			for (const id of [...u.ids].reverse()) {
				if (u.source === "held" || (u.source === "irc" && consumed)) continue;
				if (u.source === "irc" || (u.source === "yield" && !consumed)) {
					const old = d.sources.find(x => x.id === id)!.fate,
						f = old.tag === "reserved" ? old.from : old;
					if (f.tag !== "history" && f.tag !== "spent" && f.tag !== "vanished" && f.origin)
						settle(s, [id], { type: "enqueue", origin: { ...f.origin, index: 0 }, front: true });
				} else if (u.source === "reminder")
					settle(s, [id], { type: "drop", reason: "unaccepted-boundary-product" });
				else if (u.source === "yield") settle(s, [id], { type: "drop", reason: "yield-built-discard" });
				else if (u.source === "step" || !consumed)
					settle(s, [id], {
						type: "custody",
						custody: {
							type: "producer",
							source: u.source as Producer,
							order: d.sources.findIndex(x => x.id === id),
						},
					});
				else settle(s, [id], { type: "drop", reason: "unaccepted-boundary-product" });
			}
		}
		if (s.run) s.run.boundary = s.run.boundary.filter(id => !d.units.some(u => u.ids.includes(id)));
	}
	d.complete = true;
}
