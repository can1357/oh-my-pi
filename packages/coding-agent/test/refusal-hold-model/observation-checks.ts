import { abortImmediate } from "./abort-phase";
import { checkConversation } from "./conversation-records";
import { checkProviderMode, activeProviderModes } from "./provider-mode";
import { checkPublication } from "./side-publication";
import { checkSideContext } from "./side-context";
import { checkHidden } from "./hidden-next-turn";
import { checkSetupCancellation, setupProduct, setupOwners } from "./setup-cancel-observation";
import { resetMayAffect, checkResetFrame } from "./reset-observation";
import { checkEventContract } from "./event-contracts";
import { checkSideLifetime } from "./side-lifecycle";
import { checkRewrite } from "./history-rewrite";
import { checkTtsrSource } from "./ttsr-sources";
import { checkRollover } from "./rollover-projection";
import { checkTransport } from "./transport-observation";
import { checkInput } from "./input-contract";
import { checkSession } from "./session-transitions";
import { checkCarry } from "./carry-observation";
import { checkTtsr } from "./ttsr-reservations";
import { checkWake } from "./wake-controls";
import { checkBoundary, boundaryScope } from "./boundary-observation";
import { checkSpecial, specialScope } from "./special-observation";
import { checkPreparation } from "./preparation-observation";
import { permittedQueueChanges, expectedQueueEffects } from "./operation-observation";
import type { Event, Fate, Item, State } from "./refusal-hold-model";

// This module never invokes the mutator or its operation selectors. Inputs are
// pre-state, public operation arguments and an independently supplied after-state.
function base(f: Fate) {
	return f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f;
}
function original(i: Item): boolean {
	const f = base(i.fate);
	return (i.originKind !== "automatic" && !i.provenance) || (!!f && f.hold !== null && !i.carriedCount);
}
function status(i: Item) {
	const f = base(i.fate);
	return {
		held: f?.hold ?? null,
		recorded: i.recorded,
		gone: i.fate.tag === "vanished",
		spent: i.fate.tag === "spent",
		source: f?.tag === "history" ? f.source : f?.tag,
		entry: i.entryGeneration,
	};
}
function requiredRefusedYields(before: State, event: Event, after: State): string[] {
	if (event.type !== "refusal" || event.accepted === false || !["run", "claim"].includes(event.target) || !before.run)
		return [];
	const run = before.run,
		pending = before.requests.find(r => r.id === run.pending),
		ids = [...new Set([...run.boundary, ...(pending?.ids ?? [])])];
	for (const id of ids) {
		const old = before.items.find(i => i.id === id)!,
			f = base(old.fate);
		if (old.provenance || old.deliveries || !f) continue;
		const yieldInput =
			(f.tag !== "history" && f.origin?.queue === "yield" && f.hold === null) ||
			(pending?.inputOrigins.some(o => o.id === id && o.queue === "yield") && f.hold === null);
		const alreadyRecorded = old.recorded && before.pendingWithhold.includes(id);
		if (!yieldInput && !alreadyRecorded) continue;
		const next = after.items.find(i => i.id === id),
			g = next && base(next.fate),
			generation = alreadyRecorded && f.tag === "history" ? f.withdrawal : before.generation + 1;
		const emitted = before.conversation.inputEmissions?.some(x => x.id === id && x.runId === run.id);
		if (
			emitted &&
			next?.recorded &&
			g?.tag === "history" &&
			g.source === "held" &&
			g.hold === before.generation + 1 &&
			g.withdrawal === null &&
			g.lease === "withheld" &&
			next.deliveries === old.deliveries &&
			next.carriedCount === old.carriedCount &&
			after.transcript.filter(x => x === id).length === 1 &&
			!after.pendingWithhold.includes(id)
		)
			continue;
		if (
			!next ||
			!next.recorded ||
			g?.tag !== "history" ||
			g.lease !== "refused" ||
			g.withdrawal !== generation ||
			next.deliveries !== old.deliveries ||
			next.carriedCount !== old.carriedCount ||
			after.transcript.filter(x => x === id).length !== 1 ||
			after.entryHistory.filter(x => x.id === id).length !== 1 ||
			after.pendingWithhold.filter(x => x === id).length !== 1
		)
			return ["C2"];
	}
	return [];
}

function interruptPlan(s: State) {
	const extracted = s.items
		.filter(i => {
			const f = base(i.fate);
			return f?.tag !== "history" && f?.custody.type === "extracted" && f.custody.operation === "extract-interrupt";
		})
		.sort((a, b) => {
			const x = base(a.fate),
				y = base(b.fate);
			return (
				(x && x.tag !== "history" && "order" in x.custody ? x.custody.order : 0) -
				(y && y.tag !== "history" && "order" in y.custody ? y.custody.order : 0)
			);
		});
	const parked = s.queues.nextTurn
		.map(id => s.items.find(i => i.id === id)!)
		.filter(i => i.provenance?.kind === "advisor-card");
	return [...extracted, ...parked].map(i => ({
		id: i.id,
		outcome:
			i.provenance?.kind === "advisor-card"
				? ("preserve" as const)
				: s.run?.streaming
					? ("followUp" as const)
					: s.holding && !stamped(i)
						? ("held" as const)
						: ("record" as const),
	}));
}
function mayAffect(before: State, event: Event, id: string, change: "held" | "recorded" | "gone" | "spent"): boolean {
	const i = before.items.find(i => i.id === id)!;
	if (event.type === "driven-call-end" && before.disposal?.sealed && before.disposal.call === event.call) {
		const f = base(i.fate);
		return (
			(change === "gone" &&
				!!f &&
				(f.tag === "history" || i.fate.tag === "reserved" || f.custody.type === "queue")) ||
			(change === "spent" && i.role === "control" && i.fate.tag === "reserved")
		);
	}
	if (event.type === "dispose-begun") {
		const f = base(i.fate),
			c = f && f.tag !== "history" ? f.custody : undefined;
		if (change === "gone")
			return (
				(!!c &&
					((c.type === "queue" && ["steer", "followUp", "nextTurn", "yield"].includes(c.queue)) ||
						c.type === "claim" ||
						((c.type === "delivery" || c.type === "live") && !c.sent))) ||
				(!!i.provenance &&
					before.items.some(
						o =>
							o.id === i.provenance!.owner &&
							base(o.fate)?.tag !== "history" &&
							!o.deliveries &&
							!o.recorded &&
							!before.run?.roots.includes(o.id),
					))
			);
		if (change === "spent")
			return (
				(i.role === "control" && c?.type === "entered" && !before.run?.controls.includes(id)) ||
				before.sides.some(
					o =>
						o.owner === id &&
						o.roundPhase !== "finished" &&
						["compaction", "advisor", "cache-warm", "setup", "branch-summary"].includes(o.kind) &&
						i.role !== "input",
				)
			);
		return false;
	}
	if (event.type === "acceptance-restored" && (event.saved.includes(id) || event.ids.includes(id)))
		return change === "recorded";
	if (event.type === "input-emitted" && event.ids.includes(id)) return change === "recorded";
	if (event.type === "input-settled" && event.ids.includes(id))
		return (
			change === "recorded" ||
			change === "gone" ||
			(change === "held" &&
				before.run?.refused === true &&
				(before.run.roots.includes(id) ||
					before.requests.some(
						r =>
							event.origins?.some(o => o.id === id && o.originRequest === r.id) &&
							r.runId === before.run!.id &&
							r.refusalGeneration !== null,
					)))
		);
	if (event.type === "record-saved" && event.id === i.recordId) return change === "recorded";
	if (event.type === "turn-end-before-permission" && event.stopCause === "withdrawn" && event.ids.includes(id))
		return change === "gone";
	if (
		change === "gone" &&
		(base(i.fate) as { removedDirect?: boolean })?.removedDirect &&
		["refusal", "run-end", "abort", "request-stop", "request-end", "turn-end-before-permission"].includes(event.type)
	)
		return true;
	if (change === "recorded" && ["abort", "run-end", "request-stop", "request-end"].includes(event.type)) {
		const f = base(i.fate);
		if (
			!i.provenance &&
			f?.tag !== "history" &&
			((f?.custody.type === "delivery" && f.custody.member === "original" && f.custody.sent) ||
				(f?.custody.type === "live" && f.custody.sent))
		)
			return true;
	}
	if (
		event.type === "reply-record" &&
		change === "recorded" &&
		before.conversation.requests.find(r => r.id === event.request)?.chain.includes(id)
	)
		return true;
	if (event.type === "abort-requested" && change === "spent" && i.role === "side") {
		return before.sides.some(
			op =>
				op.owner === id &&
				op.roundPhase !== "finished" &&
				(op.status === "pending" || op.status === "sent") &&
				((event.target ?? "all") !== "run" || event.cause === "session-abort") &&
				(event.target === "sides" || event.sideIds
					? !event.sideIds || event.sideIds.includes(op.id)
					: op.kind === "compaction" &&
						(!event.preserveCompaction ||
							(op.compactionOwner === "automatic" && op.compactionRoute !== "speculative"))),
		);
	}
	if (
		abortImmediate(before, event) &&
		!("target" in event && event.target === "sides") &&
		change === "gone" &&
		before.hiddenNextTurn.some(
			r => r.claim === id && r.status === "taken" && r.customType === "session-stop-continuation",
		)
	)
		return true;
	if (event.type === "hidden-restore") return event.ids.includes(id) && change === "gone";
	if (
		abortImmediate(before, event) &&
		!("target" in event && event.target === "sides") &&
		((change === "gone" && setupProduct(before, event, i)) ||
			(change === "spent" && setupOwners(before, event).includes(id)))
	)
		return true;
	if (boundaryScope(before, event).has(id)) {
		if (event.type === "boundary-finish") return change === "held" || change === "gone";
		if (event.type === "boundary-drain" || event.type === "boundary-build") return change === "gone";
	}
	if (specialScope(before, event).has(id))
		return (
			(event.type === "drain-discard-built" && !!event.ids && change === "held" && before.run?.refused === true) ||
			(event.type === "yield-settle" &&
				event.outcome === "failed" &&
				(change === "recorded" || change === "held")) ||
			(change === "gone" &&
				(event.type === "yield-unregister" ||
					event.type === "yield-take" ||
					event.type === "yield-settle" ||
					event.type === "drain-discard-built"))
		);
	if ((event.type === "prepare-batch" || event.type === "prepare-deferred-live") && change === "gone") {
		const f = base(i.fate),
			o =
				f && f.tag !== "history" && f.origin?.queue === "yield"
					? event.yieldOutcomes?.find(o => o.kind === f.origin!.kind)
					: undefined;
		if (o && (o.stale?.includes(id) || o.staleErrors?.includes(id) || o.build === "null" || o.build === "throw"))
			return true;
	}
	if (event.type === "queue-operation") {
		const allowed = permittedQueueChanges(before, event.call);
		return change === "gone" ? allowed.gone.has(id) : change === "recorded" ? allowed.recorded.has(id) : false;
	}
	switch (event.type) {
		case "refusal": {
			if (event.accepted === false) return false;
			if (event.target === "side")
				return (
					change === "spent" &&
					before.sides.some(op => op.id === event.sideId && op.roundPhase !== "finished" && op.owner === id) &&
					i.role === "side"
				);
			if (event.target !== "run" && event.target !== "claim") return false;
			const run = before.run;
			if (!run) {
				const f = base(i.fate),
					p = event.preparation && before.preparations.find(p => p.id === event.preparation);
				return (
					change === "held" &&
					event.target === "claim" &&
					!!p &&
					p.status === "claimed" &&
					p.runId === null &&
					f?.tag !== "history" &&
					f?.custody.type === "claim" &&
					f.custody.operation === p.id
				);
			}
			const req = run.pending && before.requests.find(r => r.id === run.pending);
			const touched = [
				...before.items
					.filter(i => {
						const f = base(i.fate);
						return f?.tag !== "history" && f?.custody.type === "claim" && f.custody.runId === run.id;
					})
					.map(i => i.id),
				...run.roots,
				...run.controls,
				...run.prepared,
				...run.boundary,
				...(req ? req.ids : []),
			];
			return (
				(change === "recorded" &&
					!i.provenance &&
					before.conversation.inputEmissions?.some(x => x.id === id && x.runId === run.id)) ||
				(change === "recorded" &&
					((!!req && req.ids.includes(id)) || run.boundary.includes(id)) &&
					(() => {
						const x = base(i.fate);
						return (
							x?.tag !== "history" &&
							x?.origin?.queue === "yield" &&
							x.hold === null &&
							!i.provenance &&
							!i.recorded &&
							!i.deliveries
						);
					})()) ||
				(change === "recorded" &&
					i.deliveries > 0 &&
					!i.recorded &&
					(() => {
						const f = base(i.fate);
						return f?.tag !== "history" && f?.custody.type === "live" && f.custody.runId === run.id;
					})()) ||
				(change === "spent" && [...run.roots, ...run.controls, ...run.authority.map(a => a.id)].includes(id)) ||
				(change === "held" && touched.includes(id)) ||
				(change === "recorded" && run.roots.includes(id) && base(i.fate)?.tag !== "held")
			);
		}
		case "live-accept":
		case "take": {
			const r0 = before.requests.find(r => r.id === event.request);
			if (
				change === "spent" &&
				i.role === "control" &&
				base(i.fate)?.hold !== null &&
				r0?.owners.some(o => o.valid && o.authority === "explicit" && o.entryGeneration >= before.generation)
			)
				return true;
			const r = before.requests.find(r => r.id === event.request);
			return (
				!!r &&
				(r.ids.includes(id) ||
					r.controls.includes(id) ||
					(r.target === "side" && r.authority.some(a => a.id === id) && change === "spent")) &&
				change !== "gone"
			);
		}
		case "payload-sent":
			return (
				change === "recorded" &&
				i.deliveries > 0 &&
				!i.recorded &&
				!!before.requests.find(r => r.id === event.request)?.ids.includes(id)
			);
		case "claim":
			return false;
		case "fold":
			return (
				(event.disposition === "record" && event.ids.includes(id) && change === "recorded") ||
				(event.disposition === "withdraw" && event.ids.includes(id) && change === "gone")
			);
		case "turn-end-before-permission":
			return (
				(event.ids.includes(id) && change === "recorded") ||
				(event.stopCause === "hold" && change === "held" && i.originKind === "automatic")
			);
		case "refused-batch-withhold":
			return event.ids.includes(id) && change === "held";
		case "resolve-interrupt": {
			const x = interruptPlan(before).find(x => x.id === id);
			return x?.outcome === "preserve"
				? (change === "recorded" && !before.run?.streaming) || (change === "held" && before.holding && !stamped(i))
				: x?.outcome === (change === "recorded" ? "record" : change === "held" ? "held" : "none");
		}
		case "abort-stranded":
			return before.interruptWithdrawn.includes(id) && change === "recorded" && event.outcome === "record";
		case "abort-queues":
			return event.ids.includes(id) && change === "gone";
		case "side-call":
			return (
				(event.phase === "finish" ||
					event.phase === "session-changed" ||
					event.phase === "disposed" ||
					event.phase === "cancelled" ||
					(!event.phase && event.kind === "compaction" && event.compactionOwner === "manual")) &&
				change === "spent" &&
				before.sides.some(
					op =>
						(op.id === event.id ||
							(!event.phase &&
								event.kind === "compaction" &&
								event.compactionOwner === "manual" &&
								op.compactionRoute === "speculative")) &&
						op.owner === id,
				)
			);
		case "input-result":
			return event.id === id && change === "gone" && (event.outcome === "command" || event.outcome === "dropped");
		case "transcript-reset":
			return resetMayAffect(before, event, i, change);
		case "run-end":
		case "abort":
			if (
				change === "gone" &&
				(() => {
					const f = base(i.fate);
					return f?.tag === "history" && f.snapshotRun === before.run?.id;
				})()
			)
				return true;
			if (
				change === "gone" &&
				(base(i.fate) as { unaccepted?: string })?.unaccepted === "discard" &&
				(before.run?.prepared.includes(id) ||
					before.run?.roots.includes(id) ||
					before.requests.some(r => r.id === before.run?.pending && r.ids.includes(id)))
			)
				return true;
			if (
				event.type === "abort" &&
				((event.target ?? "all") !== "run" || event.cause === "session-abort") &&
				change === "spent" &&
				before.sides.some(
					op =>
						(op.status === "pending" ||
							(op.multiRound && op.status === "sent" && op.roundPhase !== "finished")) &&
						op.owner === id &&
						(!event.sideIds || event.sideIds.includes(op.id)),
				)
			)
				return true;
			if (
				change === "held" &&
				i.fate.tag === "reserved" &&
				i.fate.refusal !== null &&
				before.run?.pending === i.fate.request
			)
				return true;
			if (
				change === "gone" &&
				i.fate.tag === "reserved" &&
				i.fate.unaccepted === "discard" &&
				before.run?.pending === i.fate.request
			)
				return true;
			return (
				(change === "spent" &&
					!!before.run &&
					[...before.run.roots, ...before.run.controls, ...before.run.authority.map(x => x.id)].includes(id)) ||
				(change === "recorded" && !!before.run?.roots.includes(id) && base(i.fate)?.tag !== "held")
			);
		case "request-end":
		case "request-stop": {
			const snapshot = base(i.fate);
			if (
				change === "gone" &&
				snapshot &&
				snapshot.tag !== "history" &&
				snapshot.carry &&
				snapshot.origin?.queue === "nextTurn" &&
				before.carryBatches.find(b => b.id === snapshot.carry!.batch)?.nextTurnEpoch !== before.nextTurnEpoch
			)
				return true;
			const source = base(i.fate),
				r0 = before.requests.find(r => r.id === event.request);
			if (r0?.ids.includes(id) && source && source.tag !== "history") {
				if (change === "gone" && source.producer && source.producer.source !== "step" && !i.deliveries) return true;
				if (
					change === "recorded" &&
					source.origin?.queue === "yield" &&
					source.hold === null &&
					!before.run?.refused &&
					(event.type === "request-stop" || event.outcome !== "refused")
				)
					return true;
			}
			const f = i.fate;
			if (change === "held" && f.tag === "reserved" && f.request === event.request && f.refusal !== null)
				return true;
			if (change === "gone" && f.tag === "reserved" && f.unaccepted === "discard") return true;
			const r = before.requests.find(r => r.id === event.request);
			return (
				(!!r &&
					(r.controls.includes(id) ||
						(r.ids.includes(id) && base(i.fate)?.tag === "history") ||
						(r.target === "side" && r.authority.some(a => a.id === id) && i.role === "side")) &&
					change === "spent") ||
				(!!r &&
					r.ids.includes(id) &&
					change === "recorded" &&
					((event.type === "request-end" && (event.outcome === "failed" || event.outcome === "gated")) ||
						(!!before.run?.roots.includes(id) &&
							!i.provenance &&
							base(i.fate)?.tag !== "held" &&
							base(i.fate)?.tag !== "history" &&
							!(base(i.fate) as { origin?: unknown })?.origin)))
			);
		}
		default:
			return false;
	}
}
function stamped(i: Item) {
	const f = base(i.fate);
	return (
		i.originKind !== "automatic" &&
		!i.provenance &&
		((f?.tag === "entry" && f.lease !== "active") ||
			(f?.tag === "history" && f.source === "entry" && f.lease === "live"))
	);
}
function authority(s: State): boolean {
	const r = s.run;
	if (!r) return false;
	const ids = [...r.roots, ...r.controls, ...r.prepared, ...r.boundary];
	return (
		ids.some(id => stamped(s.items.find(i => i.id === id)!)) ||
		r.authority.some(a => a.valid && a.authority !== "none") ||
		(!!r.pending && s.requests.find(q => q.id === r.pending)!.authority.some(a => a.valid && a.authority !== "none"))
	);
}
function custodyMayChange(s: State, e: Event, i: Item): boolean {
	if (e.type === "turn-end-before-permission" && e.stopCause === "withdrawn") return e.ids.includes(i.id);
	if (e.type === "request-written") return !!s.requests.find(r => r.id === e.request)?.ids.includes(i.id);
	if (e.type === "input-settled") return e.ids.includes(i.id);
	if (e.type === "wake-close" || e.type === "wake-release-deferred") return true;
	if (boundaryScope(s, e).has(i.id) || specialScope(s, e).has(i.id)) return true;
	switch (e.type) {
		case "enqueue":
			return e.id === i.id;
		case "claim":
			return e.ids.includes(i.id);
		case "prepare-deferred-live":
			return (
				e.ids.includes(i.id) ||
				(e.carried ?? []).includes(i.id) ||
				(() => {
					const f = base(i.fate);
					return !!f && f.hold !== null && !i.carriedCount;
				})()
			);
		case "prepare-batch":
			return (
				e.ids.includes(i.id) ||
				(e.carried ?? []).includes(i.id) ||
				(() => {
					const f = base(i.fate);
					return !!f && f.hold !== null && !i.carriedCount;
				})()
			);
		case "prepare-live":
		case "prepare-boundary":
			return e.ids.includes(i.id);
		case "prepare-release":
			return (
				s.preparations.some(p => p.id === e.claim && p.status === "claimed") &&
				(() => {
					const f = base(i.fate);
					return f?.tag !== "history" && f?.custody.type === "claim" && f.custody.operation === e.claim;
				})()
			);
		case "continuation-end": {
			const f = base(i.fate);
			return (
				f?.tag !== "history" &&
				(f?.custody.type === "claim" || f?.custody.type === "delivery") &&
				f.custody.owner === e.id
			);
		}
		case "prepare-claim":
			return s.queues[e.queue].includes(i.id);
		case "drain-begin":
			return (e.queue === "irc" ? [...s.queues.interrupt, ...s.queues.aside] : s.queues[e.queue]).includes(i.id);
		case "drain-build":
			return !!s.drains.find(d => d.id === e.drain)?.members.includes(i.id);
		case "drain-complete": {
			const f = base(i.fate);
			return f?.tag !== "history" && f?.custody.type === "drain" && f.custody.operation === e.drain;
		}
		case "resolve-interrupt":
			return interruptPlan(s).some(x => x.id === i.id);
		case "abort-stranded":
			return s.abortStranded.includes(i.id) && e.ids.includes(i.id);
		case "abort":
		case "run-end": {
			const f = base(i.fate);
			if (s.run && f?.tag !== "history" && f && "runId" in f.custody && f.custody.runId === s.run.id) return true;
			return (
				!!s.run &&
				[
					...s.run.roots,
					...s.run.controls,
					...s.run.prepared,
					...s.run.boundary,
					...s.requests.filter(r => r.id === s.run!.pending).flatMap(r => r.ids),
				].includes(i.id)
			);
		}
		case "turn-end-before-permission":
			return e.ids.includes(i.id);
		case "transcript-reset":
			return resetMayAffect(s, e, i, "custody");
		case "live-decline":
			return !!e.request && !!s.requests.find(r => r.id === e.request)?.ids.includes(i.id);
		case "payload-sent":
			return s.requests.find(r => r.id === e.request)?.ids.includes(i.id) ?? false;
		case "live-accept":
		case "take":
		case "request-stop":
		case "request-end": {
			if (
				(e.type === "request-stop" || e.type === "request-end") &&
				(() => {
					const f = base(i.fate);
					return f?.tag !== "history" && f?.custody.type === "irc-held";
				})()
			)
				return true;
			const r = s.requests.find(r => r.id === e.request);
			return !!r && [...r.ids, ...r.controls].includes(i.id);
		}
		case "fold":
			return e.disposition !== "observe" && e.ids.includes(i.id);
		case "refused-batch-withhold":
			return e.ids.includes(i.id);
		default:
			return false;
	}
}
export function checkObservation(before: State, event: Event, after: State): string[] {
	return checkEventContract(before, event, after);
}
export function checkLegacyObservation(before: State, event: Event, after: State): string[] {
	const modes = checkProviderMode(before, event, after);
	if (modes.length) return modes;
	for (const lane of Object.keys(after.queues) as (keyof State["queues"])[])
		for (const id of after.queues[lane]) {
			const i = after.items.find(i => i.id === id),
				f = i && base(i.fate);
			if (
				!i ||
				i.fate.tag === "reserved" ||
				!f ||
				f.tag === "history" ||
				f.custody.type !== "queue" ||
				f.custody.queue !== lane
			)
				return ["O1"];
		}
	for (const i of after.items) {
		const f = base(i.fate),
			lane =
				i.fate.tag !== "reserved" && f && f.tag !== "history" && f.custody?.type === "queue"
					? f.custody.queue
					: null;
		let count = 0;
		for (const [queue, ids] of Object.entries(after.queues))
			for (const id of ids)
				if (id === i.id) {
					count++;
					if (queue !== lane) return ["O1"];
				}
		if (count !== (lane === null ? 0 : 1)) return ["O1"];
	}

	const publication = checkPublication(before, event, after);
	if (publication.length) return publication;
	const context = checkSideContext(before, event, after);
	if (context.length) return context;
	const hidden = checkHidden(before, event, after);
	if (hidden.length) return hidden;
	const yields = requiredRefusedYields(before, event, after);
	if (yields.length) return yields;
	const setup = checkSetupCancellation(before, event, after);
	if (setup.length) return setup;
	const reset = checkResetFrame(before, event, after);
	if (reset.length) return reset;
	const side = checkSideLifetime(before, event, after);
	if (side.length) return side;
	const rewrite = checkRewrite(before, event, after);
	if (rewrite.length) return rewrite;
	const sources = checkTtsrSource(before, event, after);
	if (sources.length) return sources;
	const rollover = checkRollover(before, event, after);
	if (rollover.length) return rollover;
	const transport = checkTransport(before, event, after);
	if (transport.length) return transport;
	const input = checkInput(before, event, after);
	if (input.length) return input;
	const session = checkSession(before, event, after);
	if (session.length) return session;
	const carry = checkCarry(before, event, after);
	if (carry.length) return carry;
	const ttsr = checkTtsr(before, event, after);
	if (ttsr.length) return ttsr;
	const wake = checkWake(before, event, after);
	if (wake.length) return wake;
	const boundary = checkBoundary(before, event, after);
	if (boundary.length) return boundary;
	const special = checkSpecial(before, event, after);
	if (special.length) return special;
	const preparation = checkPreparation(before, event, after);
	if (preparation.length) return preparation;
	if (event.type === "resolve-interrupt") {
		const expected = interruptPlan(before);
		if (!expected.length || JSON.stringify(event.outcomes) !== JSON.stringify(expected)) return ["O1"];
		const parked = before.queues.nextTurn.filter(
			id => before.items.find(i => i.id === id)!.provenance?.kind === "advisor-card",
		);
		const next = before.queues.nextTurn.filter(id => !parked.includes(id));
		if (before.run?.streaming) next.push(...expected.filter(x => x.outcome === "preserve").map(x => x.id));
		if (JSON.stringify(after.queues.nextTurn) !== JSON.stringify(next)) return ["O1"];
		const records = expected
			.filter(x => x.outcome === "record" || (x.outcome === "preserve" && !before.run?.streaming))
			.map(x => x.id);
		const transcript = [...before.transcript, ...records.filter(id => !before.transcript.includes(id))];
		if (JSON.stringify(after.transcript) !== JSON.stringify(transcript)) return ["O1"];
		for (const x of expected) {
			const i = after.items.find(i => i.id === x.id),
				f = i && base(i.fate);
			if (!i || !f) return ["O1"];
			if (x.outcome === "record" && (!after.transcript.includes(i.id) || f.tag !== "history")) return ["O1"];
			if (x.outcome === "held" && (f.tag !== "held" || f.hold !== before.generation)) return ["O1"];
			if (x.outcome === "held" || x.outcome === "followUp") {
				if (f.tag === "history" || f.custody.type !== "queue" || f.custody.queue !== "followUp" || f.interruptMark)
					return ["O1"];
			}
			if (
				x.outcome === "preserve" &&
				(before.run?.streaming ? !after.queues.nextTurn.includes(i.id) : !after.transcript.includes(i.id))
			)
				return ["O1"];
		}
	}
	if (event.type === "turn-end-before-permission" && event.stopCause === "hold" && authority(before)) return ["A1"];
	if (event.type === "model-call-start" && event.target !== "side") {
		const request = after.requests.find(r => r.id === event.id);
		if (request) {
			const activeHistory = before.run?.detached ? [...(before.run.context ?? [])] : [...before.providerHistory];
			for (const id of activeProviderModes(before)) if (!activeHistory.includes(id)) activeHistory.push(id);
			const retry = before.conversation.noStartRetry;
			if (retry && retry.run === before.run?.id && retry.next === null)
				for (const id of before.requests.find(r => r.id === retry.request)?.context ?? [])
					if (retry.ids.includes(id) && !activeHistory.includes(id)) activeHistory.push(id);
			if (before.run?.detached)
				for (const id of event.ids) {
					const i = before.items.find(i => i.id === id)!,
						f = base(i.fate);
					if (
						!before.transcript.includes(id) ||
						f?.hold === null ||
						f?.hold === undefined ||
						i.carriedCount ||
						activeHistory.includes(id)
					)
						continue;
					const remaining = before.providerHistory.slice(before.providerHistory.indexOf(id) + 1),
						next = remaining.find(x => activeHistory.includes(x));
					activeHistory.splice(next ? activeHistory.indexOf(next) : activeHistory.length, 0, id);
				}
			const visible = activeHistory.filter(id => {
				const i = before.items.find(i => i.id === id)!,
					f = base(i.fate);
				return f?.hold !== null && f?.hold !== undefined && !i.carriedCount
					? event.ids.includes(id)
					: !event.ids.includes(id);
			});
			const expected = visible.concat(event.ids.filter(id => !visible.includes(id)));
			if (expected.join("\0") !== request.context.join("\0")) return ["P1"];
		}
	}
	if (event.type === "queue-operation" && event.call.type === "unpark") {
		const operation = event.call.id;
		const parked = before.items
			.filter(i => {
				const f = base(i.fate);
				return f?.tag !== "history" && f?.custody.type === "parked" && f.custody.operation === operation;
			})
			.sort((a, b) => {
				const x = base(a.fate),
					y = base(b.fate);
				return (
					(x && x.tag !== "history" && "order" in x.custody ? x.custody.order : 0) -
					(y && y.tag !== "history" && "order" in y.custody ? y.custody.order : 0)
				);
			});
		if (parked.length)
			for (const lane of ["steer", "followUp"] as const) {
				const prefix = parked
					.filter(i => {
						const f = base(i.fate);
						return f?.tag !== "history" && f?.origin?.queue === lane;
					})
					.map(i => i.id);
				const claimed = before.items
					.filter(i => {
						const f = base(i.fate);
						return f?.tag !== "history" && f?.custody.type === "claim" && f.custody.queue === lane;
					})
					.sort((a, b) => {
						const x = base(a.fate),
							y = base(b.fate);
						return (
							(x && x.tag !== "history" && "order" in x.custody ? x.custody.order : 0) -
							(y && y.tag !== "history" && "order" in y.custody ? y.custody.order : 0)
						);
					})
					.map(i => i.id);
				if (JSON.stringify(after.queues[lane]) !== JSON.stringify([...prefix, ...claimed, ...before.queues[lane]]))
					return ["O1"];
			}
	}
	if (event.type === "queue-operation") {
		const expected = expectedQueueEffects(before, event.call),
			actual = event.actual ?? after.proof.queueEffects;
		if (
			!actual ||
			Object.keys(expected).some(
				k =>
					JSON.stringify(expected[k as keyof typeof expected]) !==
					JSON.stringify(actual[k as keyof typeof expected]),
			)
		)
			return ["O1"];
		const get = (id: string) => after.items.find(i => i.id === id),
			fate = (id: string) => {
				const i = get(id);
				return i && base(i.fate);
			};
		for (const id of [...expected.dropped, ...expected.withdrawn]) {
			const old = before.items.find(i => i.id === id)!,
				next = get(id),
				f = base(old.fate),
				flight = f?.tag !== "history" && (f?.custody.type === "delivery" || f?.custody.type === "live");
			if (old.fate.tag === "reserved" || flight) {
				const n = next?.fate;
				if (!n || !("unaccepted" in n) || n.unaccepted !== "discard") return ["O1"];
			} else if (next?.fate.tag !== "vanished") return ["O1"];
		}
		for (const id of expected.extracted) {
			const f = fate(id);
			if (!f || f.tag === "history" || f.custody.type !== (event.call.type === "park" ? "parked" : "extracted"))
				return ["O1"];
		}
		for (const id of expected.marked) {
			const f = fate(id),
				old = base(before.items.find(i => i.id === id)!.fate),
				c = old && old.tag !== "history" ? old.custody : null,
				lane =
					c?.type === "delivery"
						? c.queue
						: c?.type === "live"
							? "steer"
							: old && old.tag !== "history"
								? old.origin?.queue
								: null;
			if (!f || f.tag === "history" || f.custody.type !== "queue" || f.custody.queue !== lane || !f.interruptMark)
				return ["O1"];
		}
		for (const id of expected.moved) {
			const f = fate(id);
			if (
				!f ||
				f.tag === "history" ||
				f.custody.type !== "queue" ||
				(event.call.type === "unpark"
					? f.custody.queue !==
						(base(before.items.find(i => i.id === id)!.fate) as { origin?: { queue: string } })?.origin?.queue
					: f.custody.queue !==
						(event.call.type === "prioritize" ||
						event.call.type === "promote" ||
						event.call.type === "promote-forced"
							? "steer"
							: "followUp"))
			)
				return ["O1"];
		}
		for (const old of before.items) {
			const x = base(old.fate),
				operation = x && x.tag !== "history" && x.custody.type === "delivery" ? x.custody.operation : null,
				linked =
					x &&
					x.tag !== "history" &&
					x.custody.type === "delivery" &&
					x.custody.member === "held-addition" &&
					expected.detached.some(id => {
						const source = base(before.items.find(i => i.id === id)!.fate);
						return (
							source &&
							source.tag !== "history" &&
							source.custody.type === "delivery" &&
							source.custody.operation === operation
						);
					}),
				prepared = old.provenance?.placement === "preparation" && expected.detached.includes(old.provenance.owner);
			if (linked || prepared) {
				const next = fate(old.id);
				if (!next || next.tag === "history" || next.custody.type !== (linked ? "host-return" : "suppressed"))
					return ["O1"];
			}
		}
		for (const id of expected.detached.filter(
			id => !expected.marked.includes(id) && !expected.dropped.includes(id) && !expected.withdrawn.includes(id),
		)) {
			const f = fate(id);
			if (!f || f.tag === "history" || f.custody.type !== "extracted") return ["O1"];
		}
	}
	if (event.type === "drain-complete") {
		const d = before.drains.find(d => d.id === event.drain);
		if (d && !d.complete) {
			const wanted = d.members.filter(id => {
				const f = base(before.items.find(i => i.id === id)!.fate);
				return f?.tag !== "history" && f?.custody.type === "drain" && f.custody.operation === d.id;
			});
			if (event.actual && event.actual.join("\0") !== wanted.join("\0")) return ["O1"];
			for (const lane of d.queue === "irc" ? (["interrupt", "aside"] as const) : [d.queue]) {
				const own = wanted.filter(id => {
					const f = base(before.items.find(i => i.id === id)!.fate);
					return f?.tag !== "history" && f?.origin?.queue === lane;
				});
				if (after.queues[lane].join("\0") !== [...own, ...before.queues[lane]].join("\0")) return ["O1"];
			}
		}
	}
	if (event.type === "turn-end-before-permission" && before.run?.refused)
		for (const id of before.run.boundary) {
			const i = before.items.find(i => i.id === id)!,
				f = base(i.fate);
			if (f && f.tag !== "history" && (f.origin?.queue === "aside" || f.origin?.queue === "interrupt")) {
				const n = after.items.find(i => i.id === id),
					g = n && base(n.fate);
				if (!g || g.tag === "history" || g.custody.type !== "irc-held" || g.custody.lane !== f.origin.queue)
					return ["O1"];
			}
		}
	if (event.type === "turn-end-before-permission" && before.run?.refused) {
		for (const lane of [
			"steer",
			"followUp",
			"nextTurn",
			"yield",
			"aside",
			"interrupt",
			"idleWake",
			"deferredWake",
		] as const) {
			const returned = before.run.prepared.filter(id => {
				const i = before.items.find(i => i.id === id)!,
					f = base(i.fate);
				return (
					!i.provenance && !i.deliveries && !i.recorded && f && f.tag !== "history" && f.origin?.queue === lane
				);
			});
			if (!returned.length) continue;
			const expected = [...returned, ...before.queues[lane].filter(id => !returned.includes(id))];
			if (after.queues[lane].join("\\0") !== expected.join("\\0")) return ["O1"];
		}
	}
	if (
		event.type === "abort" ||
		event.type === "run-end" ||
		event.type === "request-stop" ||
		event.type === "request-end"
	) {
		const active =
			event.type === "request-stop" || event.type === "request-end"
				? before.requests.find(r => r.id === event.request)
				: before.requests.find(r => r.id === before.run?.pending);
		const returns =
			event.type === "abort" || event.type === "run-end"
				? event.type !== "abort" || event.target !== "sides"
				: event.type === "request-stop" || event.outcome === "stopped" || event.outcome === "refused";
		if (returns) {
			const ordered = [
				...(active?.ids ?? []),
				...before.items
					.filter(i => {
						const f = base(i.fate);
						return f && f.tag !== "history" && "runId" in f.custody && f.custody.runId === before.run?.id;
					})
					.sort((a, b) => {
						const x = base(a.fate),
							y = base(b.fate);
						return (
							(x && x.tag !== "history" && "order" in x.custody ? x.custody.order : 0) -
							(y && y.tag !== "history" && "order" in y.custody ? y.custody.order : 0)
						);
					})
					.map(i => i.id),
			];
			const seen = new Set<string>(),
				head = new Map<string, string[]>();
			for (const id of ordered) {
				if (seen.has(id)) continue;
				seen.add(id);
				const i = before.items.find(i => i.id === id)!,
					f = base(i.fate),
					j = after.items.find(i => i.id === id),
					g = j && base(j.fate);
				if (
					i.provenance ||
					i.recorded ||
					!f ||
					f.tag === "history" ||
					!g ||
					g.tag === "history" ||
					g.custody.type !== "queue"
				)
					continue;
				if (i.fate.tag !== "reserved" && !("runId" in f.custody)) continue;
				const lane = g.custody.queue,
					list = head.get(lane) ?? [];
				list.push(id);
				head.set(lane, list);
			}
			for (const [lane, ids] of head) {
				for (const id of before.queues[lane as keyof State["queues"]]) {
					const i = before.items.find(i => i.id === id)!,
						f = base(i.fate);
					if (f?.hold !== null && f?.hold !== undefined && !ids.includes(id)) ids.push(id);
				}
				ids.sort(
					(a, b) =>
						(before.items.find(i => i.id === a)!.queueStamp ?? Number.MAX_SAFE_INTEGER) -
						(before.items.find(i => i.id === b)!.queueStamp ?? Number.MAX_SAFE_INTEGER),
				);
				const queue = after.queues[lane as keyof State["queues"]];
				if (ids.some((id, n) => queue[n] !== id)) return ["O1"];
			}
		}
	}
	for (const old of before.items) {
		if (!original(old)) continue;
		const next = after.items.find(i => i.id === old.id);
		if (!next) return ["C2"];
		const a = status(old),
			b = status(next);
		if (
			old.originKind !== next.originKind ||
			old.entryGeneration !== next.entryGeneration ||
			old.recordId !== next.recordId
		)
			return ["C2"];
		if (a.held !== b.held && b.held !== null && !mayAffect(before, event, old.id, "held")) return ["C2"];
		if (!a.recorded && b.recorded && !mayAffect(before, event, old.id, "recorded")) return ["C2"];
		if (!a.gone && b.gone && !mayAffect(before, event, old.id, "gone")) return ["C2"];
		if (!a.spent && b.spent && !mayAffect(before, event, old.id, "spent")) return ["C2"];
		const oldBase = base(old.fate),
			newBase = base(next.fate);
		const oldBound =
			(oldBase?.tag === "entry" && oldBase.lease !== "active") ||
			(oldBase?.tag === "history" && oldBase.source === "entry" && oldBase.lease === "live");
		const newBound =
			(newBase?.tag === "entry" && newBase.lease !== "active") ||
			(newBase?.tag === "history" && newBase.source === "entry" && newBase.lease === "live");
		if (
			oldBound &&
			!newBound &&
			!mayAffect(before, event, old.id, "recorded") &&
			!mayAffect(before, event, old.id, "held") &&
			!mayAffect(before, event, old.id, "gone") &&
			!mayAffect(before, event, old.id, "spent")
		)
			return ["C2"];
		if (
			a.held !== null &&
			b.held === null &&
			event.type !== "take" &&
			event.type !== "transcript-reset" &&
			!b.gone &&
			!b.spent
		)
			return ["C2"];
		if (a.recorded && !b.recorded && event.type !== "transcript-reset" && event.type !== "refused-batch-withhold")
			return ["C2"];
		if (
			event.type !== "queue-operation" &&
			!custodyMayChange(before, event, old) &&
			!["held", "recorded", "gone", "spent"].some(change =>
				mayAffect(before, event, old.id, change as "held" | "recorded" | "gone" | "spent"),
			)
		) {
			const x = oldBase?.tag !== "history" ? oldBase?.custody : null,
				y = newBase?.tag !== "history" ? newBase?.custody : null;
			if (JSON.stringify(x) !== JSON.stringify(y)) return ["C2"];
		}
		if (event.type === "queue-operation") {
			if (
				(event.call.type === "detach-undelivered" ||
					(event.call.type === "clear-editor" && event.call.forInterrupt)) &&
				oldBase &&
				oldBase.tag !== "history" &&
				(oldBase.custody.type === "delivery" || oldBase.custody.type === "live") &&
				oldBase.custody.sent
			) {
				const expected = { ...oldBase, keptAfterWithdrawal: true },
					fate = old.fate.tag === "reserved" ? { ...old.fate, from: expected } : expected;
				if (JSON.stringify(next.fate) !== JSON.stringify(fate)) return ["C2"];
				continue;
			}
			const permitted = permittedQueueChanges(before, event.call);
			const operation =
				oldBase && oldBase.tag !== "history" && oldBase.custody.type === "delivery"
					? oldBase.custody.operation
					: null;
			const linked =
				oldBase &&
				oldBase.tag !== "history" &&
				oldBase.custody.type === "delivery" &&
				oldBase.custody.member === "held-addition" &&
				expectedQueueEffects(before, event.call).detached.some(id => {
					const f = base(before.items.find(i => i.id === id)!.fate);
					return f && f.tag !== "history" && f.custody.type === "delivery" && f.custody.operation === operation;
				});
			if (
				!linked &&
				!permitted.gone.has(old.id) &&
				!permitted.moved.has(old.id) &&
				JSON.stringify(old.fate) !== JSON.stringify(next.fate)
			)
				return ["C2"];
		}
		if (
			old.deliveries !== next.deliveries &&
			((event.type !== "take" && event.type !== "live-accept") ||
				!(
					before.requests.find(r => r.id === event.request)?.ids.includes(old.id) ||
					before.conversation.acceptedEmissions?.some(p => p.request === event.request && p.ids.includes(old.id))
				))
		)
			return ["C2"];
	}
	return checkConversation(before, event, after);
}
