import {
	observe,
	violations,
	admissionBeforeSafetyRepairs,
	type State,
	type Event,
	type Result,
} from "./refusal-hold-model";
import { checkObservation } from "./observation-checks";
import { licensedStateFields } from "./effect-frame";
import { observerContracts } from "./event-contracts";
export interface AuditGap {
	kind: string;
	event: Event;
	reason?: string;
	codes?: string[];
	field?: string;
	error?: string;
	stack?: string;
	state: State;
}
interface EventCounts {
	accepted: number;
	rejected: number;
	frame: number;
	effectThrows: number;
	admissibility: number;
	namedViolation: number;
	failure: number;
	reasons: Record<string, number>;
}
export const agreementCounts = {
	states: 0,
	pairs: 0,
	accepted: 0,
	rejected: 0,
	effectThrows: 0,
	rejectedEffectThrows: 0,
	rejectedByAdmissibility: 0,
	rejectedByNamedViolation: 0,
	rejectedFailures: 0,
	framePerturbations: 0,
	invalidPrestates: 0,
	admissionComparison: { pairs: 0, oldAccepted: 0, newAccepted: 0, oldRejected: 0, newRejected: 0, mismatches: 0 },
	lateDisposalPairs: 0,
	lateDisposalNewAdmissions: 0,
	noRunEffectPairs: 0,
	noRunEffectNewAdmissions: 0,
	deliberateSideAdmissions: {} as Record<string, number>,
	events: {} as Record<string, EventCounts>,
	reasons: {} as Record<string, number>,
	failureShapes: {} as Record<string, number>,
};
interface AuditIndex {
	state(key: string): { id: number; fresh: boolean };
	pair(state: number, event: string): boolean;
}
let diskAgreementIndex: AuditIndex | undefined;
export function configureAgreementIndex(index: AuditIndex): void {
	diskAgreementIndex = index;
}
type StateListener = (state: State) => void;
type PairListener = (state: State, event: Event, accepted: boolean) => void;
const stateListeners = new Set<StateListener>(),
	pairListeners = new Set<PairListener>();
export const onAgreementState = (listener: StateListener): (() => void) => {
	stateListeners.add(listener);
	return () => {
		stateListeners.delete(listener);
	};
};
export const onAgreementPair = (listener: PairListener): (() => void) => {
	pairListeners.add(listener);
	return () => {
		pairListeners.delete(listener);
	};
};
export const agreementRetention = () => ({ stateRecords: 0, pairRecords: 0, eventExamples: 0 });
export const agreementGaps: AuditGap[] = [];
function changed(v: unknown): unknown {
	if (typeof v === "boolean") return !v;
	if (typeof v === "number") return v + 1;
	if (typeof v === "string") return v + "!";
	if (v === null) return { invalid: true };
	if (Array.isArray(v)) return [...v, { invalid: true }];
	return { ...(v as object), invalid: true };
}
function prestateShape(s: State): string {
	return JSON.stringify({
		run: s.run ? (s.run.refused ? "refused" : s.run.pending ? "pending" : "open") : "none",
		disposed: s.disposed,
		items: s.items.map(i => (i.fate.tag === "reserved" ? "reserved:" + i.fate.from.tag : i.fate.tag)).sort(),
		sides: s.sides.map(o => o.status + ":" + o.roundPhase).sort(),
	});
}
export function auditTransition(before: State, e: Event, result: Result): void {
	const { proof: _proof, ...state } = before;
	if (!diskAgreementIndex) throw Error("Agreement storage was not configured");
	const indexed = diskAgreementIndex.state(JSON.stringify(state));
	if (!diskAgreementIndex.pair(indexed.id, JSON.stringify(e))) return;
	if (indexed.fresh) {
		agreementCounts.states++;
		for (const listener of stateListeners) listener(before);
	}
	if (violations(before).length) {
		agreementCounts.invalidPrestates++;
		return;
	}
	agreementCounts.pairs++;
	for (const listener of pairListeners) listener(before, e, result.ok);
	const count = (agreementCounts.events[e.type] ??= {
		accepted: 0,
		rejected: 0,
		frame: 0,
		effectThrows: 0,
		admissibility: 0,
		namedViolation: 0,
		failure: 0,
		reasons: {},
	});
	const fail = (kind: string, error?: unknown, codes?: string[], field?: string) => {
		if (!result.ok) {
			agreementCounts.rejectedFailures++;
			count.failure++;
		}
		const shape = e.type + ":" + prestateShape(before);
		agreementCounts.failureShapes[shape] = (agreementCounts.failureShapes[shape] ?? 0) + 1;
		agreementGaps.push({
			kind,
			event: e,
			reason: result.reason,
			codes,
			field,
			error: error === undefined ? undefined : String(error),
			stack: error instanceof Error ? error.stack : undefined,
			state: before,
		});
	};
	const oldAccepted = admissionBeforeSafetyRepairs(before, e),
		comparison = agreementCounts.admissionComparison;
	comparison.pairs++;
	if (oldAccepted) comparison.oldAccepted++;
	else comparison.oldRejected++;
	if (result.ok) comparison.newAccepted++;
	else comparison.newRejected++;
	if (oldAccepted !== result.ok) {
		comparison.mismatches++;
		fail("safety-only edits changed admission");
	}
	const sideEvent =
		e.type === "model-call-start"
			? e.target === "side" && before.sides.some(op => op.id === e.sideId)
			: e.type === "side-call"
				? (!!e.phase && before.sides.some(op => op.id === e.id)) ||
					(e.kind === "compaction" &&
						e.startedDisposed === false &&
						!e.owner &&
						!e.compaction &&
						e.compactionOwner === "manual" &&
						e.compactionRoute === "direct") ||
					(e.kind === "dispose-closing" &&
						!!before.disposal &&
						before.disposal.call === e.call &&
						!before.disposal.sealed &&
						!before.disposal.completed)
				: "request" in e && typeof e.request === "string"
					? before.requests.some(
							r => r.id === e.request && r.target === "side" && before.sides.some(op => op.id === r.sideId),
						)
					: false;
	const lateDisposal =
		before.disposed && !sideEvent && ["model-call-start", "resend", "side-call", "take"].includes(e.type);
	if (before.disposed && sideEvent && result.ok)
		agreementCounts.deliberateSideAdmissions[e.type] = (agreementCounts.deliberateSideAdmissions[e.type] ?? 0) + 1;
	if (lateDisposal) {
		agreementCounts.lateDisposalPairs++;
		if (result.ok) {
			agreementCounts.lateDisposalNewAdmissions++;
			fail("removed late disposal guard would reject newly admitted event");
		}
	}
	const noRunEffect =
		!before.run &&
		["prepare-live", "prepare-deferred-live", "drain-build", "boundary-drain", "boundary-build"].includes(e.type);
	if (noRunEffect) {
		agreementCounts.noRunEffectPairs++;
		if (result.ok) {
			agreementCounts.noRunEffectNewAdmissions++;
			fail("no-run effect correction granted admission");
		}
	}
	if (result.ok) {
		agreementCounts.accepted++;
		count.accepted++;
	} else {
		const reason = result.reason ?? "<no reason>";
		count.reasons[reason] = (count.reasons[reason] ?? 0) + 1;
		agreementCounts.reasons[reason] = (agreementCounts.reasons[reason] ?? 0) + 1;
	}
	let preconditions: string[];
	try {
		preconditions = observerContracts[e.type].admissibility(before, e, before);
	} catch (error) {
		fail("admissibility throws", error);
		return;
	}
	if (preconditions.some(c => c.startsWith("SHAPE:"))) {
		fail("admissibility wrapped a throw", undefined, preconditions);
		return;
	}
	if (!result.ok && preconditions.length) {
		agreementCounts.rejected++;
		count.rejected++;
		agreementCounts.rejectedByAdmissibility++;
		count.admissibility++;
		return;
	}
	let after: State;
	try {
		after = observe(before, e);
	} catch (error) {
		agreementCounts.effectThrows++;
		count.effectThrows++;
		if (!result.ok) agreementCounts.rejectedEffectThrows++;
		fail("required effect throws", error);
		return;
	}
	let codes: string[];
	try {
		codes = checkObservation(before, e, after);
	} catch (error) {
		fail("independent effect check throws", error);
		return;
	}
	if (codes.some(c => c.startsWith("SHAPE:"))) {
		let retained: unknown;
		for (const check of Object.values(observerContracts[e.type])) {
			try {
				check(before, e, after);
			} catch (error) {
				retained = error;
				break;
			}
		}
		fail("independent effect wrapped a throw", retained, codes);
		return;
	}
	if (!result.ok) {
		if (codes.length) {
			agreementCounts.rejected++;
			count.rejected++;
			agreementCounts.rejectedByNamedViolation++;
			count.namedViolation++;
		} else fail("rejected effect escaped observer");
		return;
	}
	if (codes.length) fail("accepted effect rejected observer", undefined, codes);
	const allowed = new Set<keyof State>([...licensedStateFields[e.type], "proof"]);
	if (e.type === "wake-gate" && e.source === "retry") allowed.add("conversation");
	if (before.wake.transitioning) allowed.add("wake");
	if (e.type === "refusal" && e.accepted !== false) allowed.add("generation");
	if (["take", "live-accept", "refusal", "run-end", "abort", "transcript-reset"].includes(e.type))
		allowed.add("holding");
	for (const field of Object.keys(after) as (keyof State)[]) {
		if (allowed.has(field)) continue;
		const bad = { ...after, [field]: changed(after[field]) };
		agreementCounts.framePerturbations++;
		count.frame++;
		let frameCodes: string[];
		try {
			frameCodes = observerContracts[e.type].frame(before, e, bad);
		} catch (error) {
			fail("frame check throws", error, undefined, field);
			continue;
		}
		if (frameCodes.some(c => c.startsWith("SHAPE:")))
			fail("frame check wrapped a throw", undefined, frameCodes, field);
		else if (!frameCodes.length) fail("unlicensed frame mutation escaped", undefined, undefined, field);
	}
}
export function agreementReport() {
	return {
		verdict: agreementGaps.length ? "FAIL" : "PASS",
		...agreementCounts,
		gapCount: agreementGaps.length,
		gaps: agreementGaps,
	};
}
