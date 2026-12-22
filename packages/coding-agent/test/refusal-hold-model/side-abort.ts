import { abortImmediate } from "./abort-phase";
import type { State, Event, SideOperation } from "./refusal-hold-model";
export function sideAbortSelected(
	e: Extract<Event, { type: "abort" | "abort-requested" }>,
	op: SideOperation,
): boolean {
	if ((e.target ?? "all") === "run" && e.cause !== "session-abort") return false;
	if (e.target === "sides" || e.sideIds) return !e.sideIds || e.sideIds.includes(op.id);
	return (
		op.kind === "compaction" &&
		(!e.preserveCompaction || (op.compactionOwner === "automatic" && op.compactionRoute !== "speculative"))
	);
}
export function checkSideAbort(before: State, e: Event, after: State): string[] {
	if (e.type !== "abort" && e.type !== "abort-requested") return [];
	if (!abortImmediate(before, e)) return [];
	for (const old of before.sides) {
		const selected =
			((e.target ?? "all") !== "run" || e.cause === "session-abort") &&
			(e.target === "sides" || e.sideIds
				? !e.sideIds || e.sideIds.includes(old.id)
				: old.kind === "compaction" &&
					(!e.preserveCompaction ||
						(old.compactionOwner === "automatic" && old.compactionRoute !== "speculative")));
		const next = after.sides.find(op => op.id === old.id);
		if (!next) return ["L1"];
		const active = old.roundPhase !== "finished" && (old.status === "pending" || old.status === "sent");
		if (selected && active) {
			if (
				next.status !== "cancelled" ||
				next.roundPhase !== "finished" ||
				(old.kind === "branch-summary" && next.summaryAbort !== (old.summaryAbort ?? "cancelled"))
			)
				return ["L1"];
		} else if (JSON.stringify(next) !== JSON.stringify(old)) return ["L1"];
		for (const r of before.requests.filter(r => r.sideId === old.id)) {
			const n = after.requests.find(n => n.id === r.id);
			if (
				!n ||
				(selected && active && old.kind !== "branch-summary" && r.status === "started"
					? n.status !== "stopped" || !n.settled
					: JSON.stringify(n) !== JSON.stringify(r))
			)
				return ["L1"];
		}
	}
	return [];
}
