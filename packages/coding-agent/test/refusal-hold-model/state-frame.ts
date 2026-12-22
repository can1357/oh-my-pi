import { sideAbortSelected } from "./side-abort";
import { expectedSideReset } from "./side-lifecycle";
import type { State, Event, Request } from "./refusal-hold-model";
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export function checkStateFrame(before: State, e: Event, after: State): string[] {
	const accepted = e.type === "take" || e.type === "live-accept",
		refused = e.type === "refusal" && e.accepted !== false && !(e.source === "memory" && e.target === "side");
	if (after.generation !== before.generation + Number(refused)) return ["F2"];
	const expectedAbortBarrier =
		e.type === "abort-requested"
			? {
					runId: before.run?.id ?? null,
					phase: before.run ? "loop" : "call",
					target: e.target === "all" ? "all" : "run",
					cause: e.cause,
					userInterrupt: e.userInterrupt,
				}
			: e.type === "abort-completed"
				? undefined
				: e.type === "abort" && before.abortBarrier
					? { ...before.abortBarrier, phase: "tail" }
					: before.abortBarrier;
	if (!same(after.abortBarrier, expectedAbortBarrier)) return ["F2"];
	if (
		e.type !== "session-file" &&
		e.type !== "session-connection" &&
		e.type !== "transcript-reset" &&
		!same(before.session, after.session)
	)
		return ["F2"];
	if (e.type !== "transcript-reset" && e.type !== "dispose-begun" && before.nextTurnEpoch !== after.nextTurnEpoch)
		return ["F2"];
	if (before.holding !== after.holding) {
		if (refused) {
			if (!after.holding) return ["F2"];
		} else if (accepted) {
			if (after.holding) return ["F2"];
		} else if (
			(e.type !== "abort" && e.type !== "run-end" && e.type !== "transcript-reset") ||
			!after.holding ||
			!before.run?.deferred.some(d =>
				d.ids.some(id => {
					const i = after.items.find(i => i.id === id);
					return i && !i.carriedCount && i.fate.tag !== "vanished";
				}),
			)
		)
			return ["F2"];
	}
	const created =
		e.type === "hidden-take"
			? e.items.map(x => x.id)
			: e.type === "entry" || e.type === "derived"
				? [e.id]
				: e.type === "compact-history"
					? [e.summary]
					: e.type === "transcript-reset"
						? (e.load ?? []).map(x => x.id)
						: [];
	const oldIds = before.items.map(i => i.id),
		newIds = after.items.filter(i => !oldIds.includes(i.id)).map(i => i.id);
	if (!same(newIds, created)) return ["F2"];
	if (after.requests.length !== before.requests.length + Number(e.type === "model-call-start")) return ["F2"];
	for (const r of before.requests) {
		const n = after.requests.find(n => n.id === r.id);
		if (!n) return ["F2"];
		const mutable = new Set<keyof Request>();
		const disposeStop =
			e.type === "dispose-begun" &&
			r.target === "side" &&
			before.sides.some(
				o =>
					o.id === r.sideId &&
					o.roundPhase !== "finished" &&
					["compaction", "advisor", "cache-warm", "setup"].includes(o.kind),
			);
		if (disposeStop) {
			mutable.add("status");
			mutable.add("settled");
		}
		if ((e.type === "take" || e.type === "live-accept") && e.request === r.id) {
			mutable.add("status");
			mutable.add("resends");
		}
		if (e.type === "resend" && e.request === r.id) mutable.add("resends");
		if (e.type === "payload-sent" && e.request === r.id) mutable.add("transport");
		if (refused) {
			mutable.add("refusalGeneration");
			mutable.add("refusalHolds");
			mutable.add("classifierToolCalls");
		}
		const callerSide =
			r.target === "side" &&
			before.sides.some(
				op =>
					op.id === r.sideId && (e.type !== "transcript-reset" || expectedSideReset(before, e, op) !== "cancel"),
			);
		const manualStart =
			e.type === "side-call" &&
			!e.phase &&
			e.kind === "compaction" &&
			e.compactionOwner === "manual" &&
			before.sides.some(
				op => op.id === r.sideId && op.compactionRoute === "speculative" && op.roundPhase !== "finished",
			);
		const ending =
			disposeStop ||
			manualStart ||
			((e.type === "request-end" || e.type === "request-stop" || e.type === "live-decline") && e.request === r.id) ||
			(e.type === "run-end" && r.runId === before.run?.id) ||
			(e.type === "abort" &&
				(((e.target ?? "all") !== "sides" && r.runId === before.run?.id) ||
					(r.target === "side" && !!before.sides.find(op => op.id === r.sideId && sideAbortSelected(e, op))))) ||
			(e.type === "abort-requested" &&
				r.target === "side" &&
				!!before.sides.find(op => op.id === r.sideId && sideAbortSelected(e, op))) ||
			(e.type === "transcript-reset" && !callerSide);
		if (e.type === "request-end" && e.request === r.id && e.contextOverflow) mutable.add("contextOverflow");
		if (ending) {
			mutable.add("status");
			mutable.add("settled");
			mutable.add("abortedBeforeStart");
		}
		let expectedStatus = r.status,
			expectedSettled = r.settled,
			expectedAbort = r.abortedBeforeStart;
		if ((e.type === "take" || e.type === "live-accept") && e.request === r.id) expectedStatus = "accepted";
		if ((e.type === "request-end" || e.type === "request-stop") && e.request === r.id && r.status === "started") {
			expectedStatus = e.type === "request-stop" ? "stopped" : e.outcome;
			expectedSettled = true;
		}
		if (e.type === "live-decline" && e.request === r.id && r.status === "started") {
			expectedStatus = "stopped";
			expectedSettled = true;
		}
		if (disposeStop && r.status === "started") {
			expectedStatus = "stopped";
			expectedSettled = true;
		}
		const stops =
			r.status === "started" &&
			!(
				(e.type === "abort" || e.type === "abort-requested") &&
				before.sides.some(op => op.id === r.sideId && op.kind === "branch-summary")
			) &&
			(manualStart ||
				(e.type === "run-end" && r.runId === before.run?.id) ||
				(e.type === "abort" &&
					(((e.target ?? "all") !== "sides" && r.runId === before.run?.id) ||
						(r.target === "side" &&
							!!before.sides.find(op => op.id === r.sideId && sideAbortSelected(e, op))))) ||
				(e.type === "abort-requested" &&
					r.target === "side" &&
					!!before.sides.find(op => op.id === r.sideId && sideAbortSelected(e, op))) ||
				(e.type === "transcript-reset" &&
					!callerSide &&
					!(before.run && (e.kind === "branch" || e.kind === "navigate-tree") && r.runId === before.run.id)));
		if (stops) {
			expectedStatus = e.type === "run-end" && before.run?.refused ? "refused" : "stopped";
			expectedSettled = true;
			expectedAbort =
				r.abortedBeforeStart ||
				(e.type === "abort" && r.target !== "side") ||
				(e.type === "transcript-reset" &&
					r.target !== "side" &&
					!(before.run && (e.kind === "branch" || e.kind === "navigate-tree")));
		}
		if (n.status !== expectedStatus || n.settled !== expectedSettled || n.abortedBeforeStart !== expectedAbort)
			return ["F2"];
		if (e.type === "transcript-reset") mutable.add("transcriptGeneration");
		for (const key of Object.keys(r) as (keyof Request)[])
			if (!mutable.has(key) && !same(r[key], n[key])) return ["F2"];
		if (!ending && n.settled !== r.settled) return ["F2"];
	}
	return [];
}
