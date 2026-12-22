import { checkSideAbort } from "./side-abort";
import type { State, Event, SideOperation } from "./refusal-hold-model";
type Reset = Extract<Event, { type: "transcript-reset" }>;
export function expectedSideReset(
	s: State,
	e: Reset,
	op: SideOperation,
):
	| "preserve"
	| "cancel"
	| "invalidate"
	| "discard-output"
	| "possibly-invalidate"
	| "possibly-discard-output"
	| "blocked" {
	if (
		op.roundPhase === "finished" &&
		!(op.kind === "ttsr-judge" && !s.items.some(i => i.provenance?.operation === op.id))
	)
		return "preserve";
	const changedSession = !e.rollback && ["new", "switch", "rewind", "conversation"].includes(e.kind);
	if (e.kind === "switch" && e.rollback && op.kind === "ephemeral-turn") return "possibly-invalidate";
	if (e.kind === "switch" && e.rollback && op.kind === "ttsr-judge") return "possibly-discard-output";
	if (
		op.kind === "compaction" &&
		op.owner &&
		s.items.some(i => i.id === op.owner && i.role === "control") &&
		["branch", "navigate-tree"].includes(e.kind)
	)
		return "cancel";
	if (op.kind === "branch-summary") return e.kind === "dispose" ? "preserve" : "blocked";
	if (op.kind === "cache-warm") return "preserve";
	if (op.kind === "ttsr-judge") return e.kind === "dispose" || changedSession ? "discard-output" : "preserve";
	if (op.kind === "ephemeral-turn") return changedSession ? "invalidate" : "preserve";
	if (op.kind === "advisor")
		return e.kind === "dispose" ||
			e.kind === "new" ||
			e.kind === "branch" ||
			e.kind === "btw" ||
			(e.kind === "switch" && e.sessionFile !== s.session.file)
			? "cancel"
			: "preserve";
	if (op.kind === "setup") return "cancel";
	if (["dispose", "new", "switch", "rewind"].includes(e.kind) || op.compactionRoute === "speculative") return "cancel";
	return op.owner ? "invalidate" : "preserve";
}
export function checkSideLifetime(before: State, e: Event, after: State): string[] {
	if (e.type === "side-call" && !e.phase && e.kind === "compaction") {
		const created = after.sides.find(op => op.id === e.id),
			owner = e.compactionOwner;
		if (created?.compactionOwner !== owner) return ["L1"];
		for (const old of before.sides) {
			const next = after.sides.find(op => op.id === old.id);
			if (!next) return ["L1"];
			if (
				owner === "manual" &&
				old.kind === "compaction" &&
				old.compactionRoute === "speculative" &&
				old.roundPhase !== "finished"
			) {
				if (next.status !== "cancelled" || next.roundPhase !== "finished") return ["L1"];
			} else if (JSON.stringify(old) !== JSON.stringify(next)) return ["L1"];
		}
	}

	for (const op of after.sides) {
		const active = after.requests.filter(r => r.sideId === op.id && r.status === "started");
		if (
			active.length > (op.compaction?.splitAt !== undefined ? 2 : 1) ||
			(op.compaction && new Set(active.map(r => r.stream ?? "history")).size !== active.length) ||
			(active.length &&
				!(
					(op.status === "pending" && op.roundPhase === "in-flight") ||
					(op.status === "refused" && op.roundPhase === "finished") ||
					(op.kind === "branch-summary" &&
						op.status === "cancelled" &&
						op.roundPhase === "finished" &&
						!!op.summaryAbort)
				)) ||
			(!active.length && op.roundPhase === "in-flight")
		)
			return ["L1"];
	}
	if (
		(e.type === "take" || e.type === "live-accept" || e.type === "payload-sent" || e.type === "resend") &&
		before.requests.some(
			r =>
				r.id === e.request &&
				r.target === "side" &&
				before.sides.some(
					o =>
						o.id === r.sideId &&
						(o.status === "refused" ||
							(o.status === "cancelled" && !(o.kind === "branch-summary" && o.summaryAbort))),
				),
		)
	)
		return ["L1"];
	if (e.type === "derived" && e.producer) {
		const op = before.sides.find(o => o.id === e.producer);
		if (
			!op ||
			op.roundPhase !== "finished" ||
			op.status !== "sent" ||
			(op.kind === "ttsr-judge" && e.kind !== "ttsr-injection")
		)
			return ["L1"];
		const created = after.items.find(i => i.id === e.id);
		if (op.discardOutput && created?.fate.tag !== "vanished") return ["L1"];
		if (op.possiblyDiscardOutput) {
			const expected = { ...op };
			delete expected.possiblyDiscardOutput;
			if (JSON.stringify(after.sides.find(o => o.id === op.id)) !== JSON.stringify(expected)) return ["L1"];
		}
	}
	if (e.type === "transcript-reset")
		for (const op of before.sides.filter(
			op =>
				op.roundPhase !== "finished" ||
				(op.kind === "ttsr-judge" && !before.items.some(i => i.provenance?.operation === op.id)),
		)) {
			const effect = expectedSideReset(before, e, op),
				next = after.sides.find(x => x.id === op.id);
			if (effect === "blocked") return ["L1"];
			const expected = {
				...op,
				...(effect === "cancel"
					? { status: "cancelled", roundPhase: "finished" }
					: effect === "invalidate"
						? { sessionInvalidated: true }
						: effect === "discard-output"
							? { discardOutput: true }
							: effect === "possibly-invalidate"
								? { possiblySessionInvalidated: true }
								: effect === "possibly-discard-output"
									? { possiblyDiscardOutput: true }
									: {}),
			};
			if (!next || JSON.stringify(next) !== JSON.stringify(expected)) return ["L1"];
			if (op.owner) {
				const old = before.items.find(i => i.id === op.owner),
					now = after.items.find(i => i.id === op.owner);
				if (
					!old ||
					!now ||
					(effect === "cancel"
						? old.role === "input"
							? !("phase" in now.fate) || now.fate.phase !== "cancelled-setup"
							: now.fate.tag !== "spent"
						: JSON.stringify(old.fate) !== JSON.stringify(now.fate))
				)
					return ["L1"];
			}
			for (const r of before.requests.filter(r => r.sideId === op.id)) {
				const n = after.requests.find(n => n.id === r.id);
				if (
					!n ||
					(effect === "cancel" && r.status === "started"
						? n.status !== "stopped" || !n.settled
						: JSON.stringify(r) !== JSON.stringify(n))
				)
					return ["L1"];
			}
		}
	if (e.type === "model-call-start" && e.target === "side") {
		const op = before.sides.find(op => op.id === e.sideId),
			active = before.requests.filter(r => r.sideId === e.sideId && r.status === "started");
		if (
			active.some(r => !op?.compaction || (r.stream ?? "history") === (e.stream ?? "history")) ||
			active.length >= (op?.compaction?.splitAt !== undefined ? 2 : 1)
		)
			return ["L1"];
	}
	if (e.type === "model-call-start" && e.target === "side") {
		const op = before.sides.find(op => op.id === e.sideId),
			next = after.sides.find(op => op.id === e.sideId);
		if (op?.possiblySessionInvalidated && next?.possiblySessionInvalidated) return ["L1"];
	}
	if (e.type === "side-call" && e.phase === "session-changed") {
		const op = before.sides.find(op => op.id === e.id),
			next = after.sides.find(op => op.id === e.id);
		if (
			!op ||
			!next ||
			!next.sessionInvalidated ||
			next.possiblySessionInvalidated ||
			next.status !== "cancelled" ||
			next.roundPhase !== "finished"
		)
			return ["L1"];
	}
	const aborted = checkSideAbort(before, e, after);
	if (aborted.length) return aborted;
	if (e.type === "side-call" && e.phase === "finish") {
		const old = before.sides.find(op => op.id === e.id),
			next = after.sides.find(op => op.id === e.id);
		if (
			!(old?.multiRound || old?.compaction) ||
			!old ||
			old.roundPhase === "finished" ||
			(old.status !== "sent" &&
				!(
					old.kind === "compaction" &&
					old.compaction?.strategy === "local" &&
					!before.requests.some(r => r.sideId === old.id)
				)) ||
			before.requests.some(r => r.sideId === e.id && r.status === "started") ||
			next?.roundPhase !== "finished" ||
			next.status !== "sent"
		)
			return ["L1"];
	}
	return [];
}
