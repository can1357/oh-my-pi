import { persistenceReason, checkPersistence, redrawDomainReason } from "./persistence-order";
import { disposalReason, checkDisposal } from "./disposal";
import { usageReason, checkUsage } from "./usage-provenance";
import { chainRepairReason, checkChainRepair } from "./chain-repair";
import { inputContextReason } from "./input-context";
import { acceptanceRestorationReason, checkAcceptanceRestoration } from "./acceptance-restoration";
import { autoContinueReason, checkAutoContinue } from "./auto-continue";
import { noStartRetryReason, checkNoStartRetry } from "./no-start-retry";
import { bindingReason, checkBinding } from "./entry-binding";
import { movedInputReason, checkMovedInput } from "./moved-input";
import { chronologyReason, checkChronology } from "./physical-chronology";
import { emittedReason, checkEmitted } from "./input-emitted";
import { acceptedEmissionReason } from "./accepted-emission";
import { appendReason, checkAppend } from "./rewind-history";
import { interruptReason } from "./interrupt-state";
import { drivenCallReason } from "./driven-calls";
import { journalReason, checkJournal } from "./journal-entries";
import { rewindReason } from "./rewind-lifecycle";
import { refusalIdentityReason, checkRefusalIdentity } from "./refusal-row";
import { classifierReason, checkClassifier } from "./classifier-results";
import { callEvidenceReason, checkCallEvidence } from "./call-evidence";
import { inputSettlementReason, pendingEmissionReason, checkInputSettlement } from "./input-settlement";
import { abortPhaseReason } from "./abort-phase";
import { retryRecoveredReason, retryScheduledReason } from "./provider-records";
import { terminalReason } from "./terminal-records";
import { recordContextReason } from "./request-records";
import { runDerivedReason, runDerivedUseReason, checkRunDerived, isRunDerived } from "./run-derived";
import {
	toolRecordReason,
	recordSavedReason,
	toolContextReason,
	conversationResetReason,
	chainPruneReason,
	summarizedRecordReason,
} from "./conversation-records";
import { inputReason, inputRouteReason } from "./input-contract";
import { hiddenReason, hiddenClaimNeedsTake, type HiddenEvent } from "./hidden-next-turn";
import { replyReason, checkReply } from "./reply-record";
import { checkWake } from "./wake-controls";
import { checkWithdrawalStop } from "./withdrawal-stop";
import { writtenReason, checkWritten } from "./request-written";
import { sideCreationReason, sideStartReason, compactionComplete } from "./side-context";
import { expectedSideReset } from "./side-lifecycle";
import { resetAdmissibility } from "./reset-admissibility";
import { stampedEntry, setup, invalidated } from "./authority-observation";
import { coreAdmissibility } from "./core-admissibility";
import { foldAdmissibility } from "./fold-admissibility";
import { checkRequestCreation } from "./request-observation";
import { checkEffectFrame } from "./effect-frame";
import { familyAdmissibility } from "./family-admissibility";
import { checkCreation } from "./creation-observation";
import type { State, Event, Fate } from "./refusal-hold-model";
import { checkLegacyObservation } from "./observation-checks";
import { checkStateFrame } from "./state-frame";
type Check = (before: State, event: Event, after: State) => string[];
export interface ObserverContract {
	admissibility: Check;
	effect: Check;
	frame: Check;
}
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
// Reads only public arguments and pre-state. No transition, observe or guard calls.
export const checkAdmissibility: Check = (s, e) => {
	if (disposalReason(s, e)) return ["D1"];
	if (usageReason(s, e)) return ["J1"];
	if (persistenceReason(s, e)) return ["PERSIST"];
	if (redrawDomainReason(s, e)) return ["HARNESS"];
	if (noStartRetryReason(s, e)) return ["X2"];
	if (acceptanceRestorationReason(s, e)) return ["R5"];
	if (chainRepairReason(s, e)) return ["R5"];
	if (autoContinueReason(s, e)) return ["N1"];
	if (
		e.type === "entry" &&
		e.kind === "auto-continue" &&
		(!["compaction", "interrupted-resume"].includes(e.trigger ?? "") ||
			e.driven !== false ||
			e.authority !== "none" ||
			(e.role ?? "input") !== "input" ||
			e.parent)
	)
		return ["N1"];
	if (bindingReason(s, e) || movedInputReason(s, e)) return ["J1"];
	if (chronologyReason(s, e)) return ["J1"];
	if (emittedReason(s, e)) return ["X2"];
	if (acceptedEmissionReason(s, e)) return ["X2"];
	if (appendReason(s, e)) return ["J1"];
	if (drivenCallReason(s, e)) return ["K2"];
	if (interruptReason(s, e)) return ["K2"];
	if (rewindReason(s, e)) return ["K2"];
	if (journalReason(s, e)) return ["J1"];
	if (callEvidenceReason(s, e)) return ["R5"];
	if (classifierReason(s, e)) return ["R5"];
	if (refusalIdentityReason(s, e)) return ["R5"];
	if (abortPhaseReason(s, e)) return ["A5"];
	if (e.type === "derived" && typeof e.display !== "boolean") return ["N1"];
	if (e.type === "retry-recovered" && retryRecoveredReason(s, e)) return ["R5"];
	if (e.type === "retry-scheduled" && retryScheduledReason(s, e)) return ["R5"];
	if (e.type === "record-saved" && recordSavedReason(s, e)) return ["R5"];
	if (e.type === "input-settled" && inputSettlementReason(s, e)) return ["X2"];
	if (pendingEmissionReason(s, e)) return ["X2"];
	if (e.type === "model-call-start" && recordContextReason(s, e)) return ["R6"];
	if (terminalReason(s, e)) return ["R7"];
	if (isRunDerived(e) && runDerivedReason(s, e)) return ["RD1"];
	if (runDerivedUseReason(s, e)) return ["RD1"];
	if (e.type === "derived" && typeof e.owner === "string" && ["step-notice", "delivery-guide"].includes(e.kind))
		return ["RD1"];
	if (e.type === "tool-record" && toolRecordReason(s, e)) return ["R5"];
	if (e.type === "tool-context" && toolContextReason(s, e)) return ["R5"];
	if (e.type === "transcript-reset" && conversationResetReason(s, e)) return ["R5"];
	if (e.type === "chain-prune" && chainPruneReason(s)) return ["R5"];
	if (e.type === "compact-history" && summarizedRecordReason(s, e)) return ["R5"];
	if (
		inputRouteReason(s, e) ||
		((e.type === "input-result" || e.type === "setup-start-admitted") && inputReason(s, e))
	)
		return ["F1"];
	if (e.type === "request-written" && writtenReason(s, e)) return ["X2"];
	if (
		e.type === "model-call-start" &&
		e.ids.some(id => {
			const i = s.items.find(i => i.id === id),
				f = i && base(i.fate);
			return (
				f?.tag !== "history" &&
				(f?.unaccepted === "discard" || (f?.custody.type === "extracted" && f.custody.operation === "detached"))
			);
		})
	)
		return ["X2"];
	if (e.type === "reply-record" && replyReason(s, e)) return ["R4"];
	if (
		e.type === "claim" &&
		s.wake.transitioning &&
		e.ids.some(id => {
			const i = s.items.find(i => i.id === id),
				f = i && base(i.fate);
			return (
				i?.source === "irc-peer" &&
				f?.tag !== "history" &&
				f?.custody.type === "queue" &&
				["aside", "idleWake", "deferredWake"].includes(f.custody.queue)
			);
		})
	)
		return ["K1"];
	if ((e.type.startsWith("hidden-") && hiddenReason(s, e as HiddenEvent)) || hiddenClaimNeedsTake(s, e)) return ["N2"];
	if (e.type === "transcript-reset" && s.sides.some(op => expectedSideReset(s, e, op) === "blocked")) return ["L1"];
	const reset = resetAdmissibility(s, e);
	if (reset.length) return reset;
	const core = coreAdmissibility(s, e);
	if (core.length) return core;
	if (inputContextReason(s, e)) return ["P1"];
	const fold = foldAdmissibility(s, e);
	if (fold.length) return fold;
	const family = familyAdmissibility(s, e);
	if (family.length) return family;
	if (e.type === "refusal" && e.accepted !== false && (e.target === "run" || e.target === "claim") && !s.run) {
		const p = e.preparation && s.preparations.find(p => p.id === e.preparation);
		if (e.target !== "claim" || !p || p.status !== "claimed" || p.runId !== null) return ["A2"];
	}
	const input = (id: string) => s.items.find(i => i.id === id),
		req = (id: string) => s.requests.find(r => r.id === id);
	if (e.type === "side-call" && e.phase === "session-changed") {
		const op = s.sides.find(op => op.id === e.id);
		if (
			!op ||
			op.kind !== "ephemeral-turn" ||
			op.roundPhase === "finished" ||
			(!op.possiblySessionInvalidated && !op.sessionInvalidated) ||
			s.requests.some(r => r.sideId === op.id && r.status === "started")
		)
			return ["L1"];
	}
	if (e.type === "entry" || e.type === "derived") {
		if (input(e.id)) return ["A2"];
		if (e.type === "entry" && e.parent) {
			const p = input(e.parent),
				f = p && base(p.fate);
			if (
				!p ||
				!f ||
				f.tag === "history" ||
				!["setup", "ready", "possibly-cancelled-setup"].includes(f.phase) ||
				f.custody.type !== "entered" ||
				p.fate.tag === "reserved" ||
				p.deliveries ||
				p.recorded ||
				f.transcript !== s.transcriptGeneration
			)
				return ["A2"];
		}
		if (e.type === "derived" && typeof e.owner === "string") {
			const op = e.producer && s.sides.find(o => o.id === e.producer);
			if (op && op.kind === "ttsr-judge" && e.kind !== "ttsr-injection") return ["L1"];
			if (
				!input(e.owner) ||
				(e.producer && (!op || op.status !== "sent" || op.roundPhase !== "finished" || op.owner !== e.owner))
			)
				return ["A2"];
		}
	}
	if (
		e.type === "ready" &&
		e.ids.some(id => {
			const i = input(id),
				f = i && base(i.fate);
			return !i || !f || f.tag === "history";
		})
	)
		return ["A2"];
	if (e.type === "enqueue") {
		const i = input(e.id),
			f = i && base(i.fate);
		if (!i || i.role !== "input" || i.recorded || !f || f.tag === "history" || f.custody.type !== "entered")
			return ["A2"];
		if (e.requireClient && (!s.run?.client || !s.run.streaming)) return ["A2"];
	}
	if ((e.type === "side-call" && sideCreationReason(s, e)) || (e.type === "model-call-start" && sideStartReason(s, e)))
		return ["P1"];
	if (e.type === "request-end" && e.contextOverflow) {
		const r = s.requests.find(r => r.id === e.request),
			op = s.sides.find(op => op.id === r?.sideId);
		if (
			!r ||
			r.status !== "started" ||
			e.outcome !== "failed" ||
			!op?.compaction ||
			!["text-windows", "split-turn"].includes(op.compaction.strategy)
		)
			return ["P1"];
	}
	if (e.type === "model-call-start") {
		if (s.requests.some(r => r.id === e.id) || new Set(e.ids).size !== e.ids.length || e.ids.some(id => !input(id)))
			return ["A2"];
		if (e.target === "side") {
			const op = s.sides.find(o => o.id === e.sideId);
			const owner = op?.owner ? input(op.owner) : undefined;
			if (op?.retrospective) return e.startedDisposed === false && !e.ids.length ? [] : ["SA1"];
			if (op && s.holding && (!owner || !stampedEntry(owner))) return ["SA1"];
			if (op?.kind === "cache-warm" && s.holding) return ["SA1"];
			if (op?.owner) {
				if (!owner || invalidated(owner) !== null) return ["SA1"];
				const setupAuthority =
					op.ownerScope !== "run" &&
					setup(owner) &&
					![...(s.run?.roots ?? []), ...(s.run?.controls ?? [])].includes(owner.id);
				const runAuthority =
					op.ownerScope !== "setup" &&
					!!s.run &&
					!s.run.refused &&
					(s.run.roots.includes(owner.id) || s.run.authority.some(a => a.id === owner.id));
				if (!setupAuthority && !runAuthority) return ["SA1"];
			}
			if (
				!op ||
				op.sessionInvalidated ||
				(op.ownerScope === "setup" &&
					!!op.owner &&
					[...(s.run?.roots ?? []), ...(s.run?.controls ?? [])].includes(op.owner)) ||
				(!op.compaction &&
					(op.roundPhase !== "between" || s.requests.some(r => r.sideId === op.id && r.status === "started")))
			)
				return ["A2"];
		} else if (!s.run?.streaming || s.run.refused || s.run.pending) return ["A2"];
	}
	if (e.type === "take" || e.type === "live-accept") {
		const r = req(e.request);
		if (
			!r ||
			JSON.stringify(e.context) !== JSON.stringify(r.context) ||
			r.settled ||
			(!(r.target === "side" && s.sides.some(op => op.id === r.sideId)) &&
				r.transcriptGeneration !== s.transcriptGeneration) ||
			(r.status !== "started" && !(e.type === "take" && r.status === "accepted" && r.resends > 0))
		)
			return ["A2"];
		if (r.target !== "side" && (!s.run || s.run.id !== r.runId || s.run.refused)) return ["A2"];
	}
	if (e.type === "resend") {
		const r = req(e.request);
		if (
			!r ||
			r.status !== "accepted" ||
			r.settled ||
			(!(r.target === "side" && s.sides.some(op => op.id === r.sideId)) &&
				r.transcriptGeneration !== s.transcriptGeneration)
		)
			return ["A2"];
		if (r.target !== "side" && (!s.run || s.run.id !== r.runId || s.run.refused)) return ["A2"];
	}
	if (e.type === "request-end" || e.type === "request-stop") {
		const r = req(e.request),
			outcome = e.type === "request-stop" ? "stopped" : e.outcome;
		if (!r || (r.status !== outcome && (r.status !== "started" || r.settled))) return ["A2"];
	}
	if (e.type === "claim" && e.outcome !== "busy") {
		const all = [...e.ids, ...(e.controls ?? [])].map(input);
		if (s.disposed || s.run || all.some(i => !i)) return ["A2"];
		if (
			e.ids.some(id => {
				const i = input(id)!,
					f = base(i.fate);
				return (
					(f?.tag !== "history" &&
						f?.custody.type === "queue" &&
						["idleWake", "deferredWake"].includes(f.custody.queue)) ||
					i.role !== "input" ||
					!!i.deliveries ||
					i.recorded ||
					i.fate.tag === "vanished" ||
					i.fate.tag === "reserved"
				);
			})
		)
			return ["A2"];
		if (
			(e.controls ?? []).some(id => {
				const i = input(id)!;
				return i.role !== "control" || !stampedEntry(i) || i.fate.tag === "reserved";
			})
		)
			return ["A2"];
		if (s.holding && !all.some(i => stampedEntry(i!))) return ["A2"];
		if (
			all.some(i => base(i!.fate)?.hold !== null && base(i!.fate)?.hold !== undefined) &&
			!all.some(i => stampedEntry(i!) && i!.originKind === "explicit")
		)
			return ["A2"];
	}
	if (e.type === "side-call" && !e.phase && e.kind !== "dispose-closing") {
		const owner = e.owner ? input(e.owner) : undefined;
		if (
			(s.disposed && !(e.kind === "compaction" && e.startedDisposed === false && !e.owner && !e.compaction)) ||
			(s.holding && !owner && !(e.kind === "compaction" && e.startedDisposed === false && s.disposed)) ||
			(e.kind === "cache-warm" && s.holding)
		)
			return ["A2"];
		if (
			owner &&
			(!stampedEntry(owner) ||
				invalidated(owner) !== null ||
				!(
					setup(owner) ||
					(!!s.run &&
						!s.run.refused &&
						(s.run.roots.includes(owner.id) || s.run.authority.some(a => a.id === owner.id)))
				) ||
				(owner?.role === "side" && s.sides.some(o => o.owner === owner.id)))
		)
			return ["A2"];
	}
	if (
		e.type === "side-call" &&
		e.phase !== "session-changed" &&
		e.phase !== "scope" &&
		e.phase !== "disposed" &&
		e.phase !== "cancelled"
	) {
		const op = s.sides.find(o => o.id === e.id);
		if (
			e.phase === "finish"
				? !(op?.multiRound || op?.compaction) ||
					!op ||
					!compactionComplete(s, op) ||
					op.roundPhase !== "between" ||
					(op.status !== "sent" &&
						!(
							op.kind === "compaction" &&
							op.compaction?.strategy === "local" &&
							!s.requests.some(r => r.sideId === op.id)
						))
				: !!op
		)
			return ["A2"];
	}
	if (e.type === "refusal" && e.accepted !== false && e.target === "side") {
		const op = s.sides.find(o => o.id === e.sideId);
		if (!op || op.roundPhase === "finished") return ["A2"];
	}
	if (e.type === "ttsr-source" && "rules" in e && (new Set(e.rules).size !== e.rules.length || e.rules.some(r => !r)))
		return ["A2"];
	if (e.type === "wake-close" || e.type === "wake-cancel") if (s.wake.window !== e.window) return ["A2"];
	if (e.type === "session-file" && (!e.id || !e.file)) return ["A2"];
	return [];
};
// Every event type must name all three clauses. New event types fail TypeScript's mapped contract.
const contract: ObserverContract = {
	admissibility: checkAdmissibility,
	effect: (s, e, a) =>
		e.type === "refusal" && e.kind === "classifier"
			? checkClassifier(s, e, a)
			: [
					...checkLegacyObservation(s, e, a),
					...checkDisposal(s, e, a),
					...checkPersistence(s, e, a),
					...checkRunDerived(s, e, a),
					...checkReply(s, e, a),
					...checkWritten(s, e, a),
					...checkInputSettlement(s, e, a),
					...checkEmitted(s, e, a),
					...checkWithdrawalStop(s, e, a),
					...checkCallEvidence(s, e, a),
					...checkClassifier(s, e, a),
					...checkRefusalIdentity(s, e, a),
					...checkJournal(s, e, a),
					...checkAppend(s, e, a),
					...checkUsage(s, e, a),
					...checkChronology(s, e, a),
					...checkBinding(s, e, a),
					...checkMovedInput(s, e, a),
					...checkAcceptanceRestoration(s, e, a),
					...checkChainRepair(s, e, a),
					...checkAutoContinue(s, e, a),
					...checkNoStartRetry(s, e, a),
				],
	frame: (s, e, a) =>
		e.type === "refusal" && e.kind === "classifier"
			? checkClassifier(s, e, a)
			: [
					...checkStateFrame(s, e, a),
					...checkWake(s, e, a),
					...checkEffectFrame(s, e, a),
					...checkCreation(s, e, a),
					...checkRequestCreation(s, e, a),
				],
};
export const observerContracts = {
	"dispose-begun": contract,
	"dispose-sealed": contract,
	"call-aborted": contract,
	"entry-refused": contract,
	"hidden-queue": contract,
	"hidden-skip": contract,
	"hidden-take": contract,
	"hidden-restore": contract,
	entry: contract,
	derived: contract,
	ready: contract,
	enqueue: contract,
	claim: contract,
	"prepare-claim": contract,
	"prepare-release": contract,
	"continuation-end": contract,
	"prepare-live": contract,
	"live-decline": contract,
	"prepare-deferred-live": contract,
	"prepare-batch": contract,
	"prepare-boundary": contract,
	"drain-begin": contract,
	"drain-build": contract,
	"drain-complete": contract,
	"resolve-interrupt": contract,
	"model-call-start": contract,
	take: contract,
	"live-accept": contract,
	"payload-sent": contract,
	resend: contract,
	"request-written": contract,
	"record-saved": contract,
	"abort-requested": contract,
	"abort-completed": contract,
	"terminal-record": contract,
	"input-settled": contract,
	"reply-record": contract,
	"tool-record": contract,
	"tool-context": contract,
	"retry-recovered": contract,
	"retry-scheduled": contract,
	"chain-prune": contract,
	fold: contract,
	refusal: contract,
	"run-end": contract,
	abort: contract,
	"abort-queues": contract,
	"abort-stranded": contract,
	"request-stop": contract,
	"request-end": contract,
	"turn-end-before-permission": contract,
	"transcript-reset": contract,
	"side-call": contract,
	"compact-history": contract,
	"refused-batch-withhold": contract,
	"session-file": contract,
	"input-result": contract,
	"setup-start-admitted": contract,
	"history-rewrite": contract,
	"ttsr-source": contract,
	"ttsr-match": contract,
	"ttsr-reserve": contract,
	"ttsr-release": contract,
	"wake-gate": contract,
	"wake-schedule": contract,
	"wake-cancel": contract,
	"wake-close": contract,
	"wake-release-deferred": contract,
	"boundary-offer": contract,
	"boundary-drain": contract,
	"boundary-build": contract,
	"boundary-finish": contract,
	"queue-operation": contract,
	"yield-register": contract,
	"yield-unregister": contract,
	"irc-take-held": contract,
	"irc-restore-held": contract,
	"irc-clear": contract,
	"irc-restore": contract,
	"yield-take": contract,
	"yield-settle": contract,
	"drain-discard-built": contract,
	"session-connection": contract,
	"driven-call-end": contract,
	"driven-call-start": contract,
	"input-emitted": contract,
	"turn-settlement": contract,
	"auto-continue-dropped": contract,
	"entry-appended": contract,
	"entry-bound": contract,
	"rewind-start": contract,
	"rewind-end": contract,
	"acceptance-restored": contract,
	"transcript-redrawn": contract,
	"chain-repaired": contract,
} satisfies { [K in Event["type"]]: ObserverContract };
export function checkEventContract(before: State, event: Event, after: State): string[] {
	const c = observerContracts[event.type],
		codes: string[] = [];
	for (const [name, check] of Object.entries(c)) {
		try {
			codes.push(...check(before, event, after));
		} catch {
			codes.push(`SHAPE:${name}`);
		}
	}
	return [...new Set(codes)];
}
