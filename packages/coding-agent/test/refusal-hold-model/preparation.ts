import { carryOrder } from "./carry-sources";
import { inspect, type State } from "./refusal-hold-model";
import { isHiddenCompanion } from "./queue-shape";
export type PreparationLane = "steer" | "followUp";
export type PreparationMode = "all" | "one-at-a-time";
export type PreparationGrouping = "session" | "none";
export function claimIds(s: State, lane: PreparationLane): string[] {
	return s.items
		.map(inspect)
		.filter(i => i.custody?.type === "claim" && i.custody.queue === lane)
		.sort((a, b) => (a.custody as { order: number }).order - (b.custody as { order: number }).order)
		.map(i => i.id);
}
export function deliverableBatch(
	s: State,
	lane: PreparationLane,
	mode: PreparationMode = "all",
	grouping: PreparationGrouping = "session",
): string[] {
	const ids = s.queues[lane].filter(id => {
		const i = inspect(s.items.find(i => i.id === id)!);
		return i.heldGeneration === null && !i.recorded && !i.deliveries && !i.vanished;
	});
	if (mode === "all") return ids;
	let count = Math.min(1, ids.length);
	while (grouping === "session" && count < ids.length) {
		const previous = s.items.find(i => i.id === ids[count - 1])!,
			next = s.items.find(i => i.id === ids[count])!;
		if (
			!isHiddenCompanion(previous) ||
			!(
				isHiddenCompanion(next) ||
				next.content === "user" ||
				(next.content === "custom" && next.attribution === "user" && next.display)
			)
		)
			break;
		count++;
	}
	return ids.slice(0, count);
}
export function heldAdditions(s: State, originals: readonly string[]): string[] {
	const source = [...originals, ...(s.run?.controls ?? [])].map(id => inspect(s.items.find(i => i.id === id)!));
	const owners = source.filter(i => i.binding && i.authority === "explicit" && i.heldGeneration === null);
	const deferred = s.run?.deferred ?? [];
	return carryOrder(
		s,
		s.items
			.map(inspect)
			.filter(
				i =>
					i.role === "input" &&
					i.heldGeneration !== null &&
					i.custody !== null &&
					["queue", "entered", "irc-held"].includes(i.custody.type) &&
					!(i.fate.tag !== "reserved" && "carry" in i.fate && i.fate.carry) &&
					!i.recorded &&
					!i.carriedCount &&
					i.ready &&
					!(
						i.queueReturn?.queue === "yield" &&
						s.yieldRegistry.find(r => r.active && r.kind === i.queueKind)?.outside
					) &&
					!i.vanished &&
					i.fate.tag !== "reserved" &&
					!originals.includes(i.id) &&
					(owners.some(e => e.entryGeneration >= i.heldGeneration!) ||
						deferred.some(
							d =>
								d.ids.includes(i.id) &&
								inspect(s.items.find(x => x.id === d.owner)!).entryGeneration >= i.heldGeneration!,
						)),
			)
			.map(i => i.id),
	);
}
export function preparationLane(s: State, ids: readonly string[], requested?: PreparationLane): PreparationLane {
	if (requested) return requested;
	const first =
		ids.map(id => s.items.find(i => i.id === id)).find(i => i && inspect(i).heldGeneration === null) ??
		s.items.find(i => i.id === ids[0]);
	if (!first) throw Error("Preparation needs an original batch");
	const f = first.fate.tag === "reserved" ? first.fate.from : first.fate;
	if (
		f.tag === "spent" ||
		f.tag === "vanished" ||
		f.tag === "history" ||
		!f.origin ||
		!["steer", "followUp"].includes(f.origin.queue)
	)
		throw Error("Preparation needs a source Agent lane");
	return f.origin.queue as PreparationLane;
}
