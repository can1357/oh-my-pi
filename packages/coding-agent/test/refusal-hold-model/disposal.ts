import { settle, type Event, type State, type Fate } from "./refusal-hold-model";
export const DISPOSED_REASON = "The session is shutting down: the message was not sent.";
export type PublicApi =
	| "prompt"
	| "promptCustomMessage"
	| "resume"
	| "steer"
	| "followUp"
	| "sendUserMessage"
	| "sendCustomMessage"
	| "retry"
	| "queueDeferredMessage"
	| "deliverIrcMessage"
	| "runEphemeralTurn"
	| "compact"
	| "navigateTree-summarize"
	| "branchFromBtw"
	| "generateTitle"
	| "yieldQueue.enqueueWithReceipt"
	| "joinActiveTurn";
export interface PublicEntry {
	api: PublicApi;
	text?: string;
	throwOnDrop?: boolean;
	synthetic?: boolean;
	deliverAs?: string;
	triggerTurn?: boolean;
	followUps?: unknown;
	form?: unknown;
	yieldKind?: string;
	mode?: string;
}
export interface EntryRefused {
	type: "entry-refused";
	call: string;
	completion:
		| { kind: "return"; value: true | false | null }
		| { kind: "return-void" }
		| { kind: "reject"; name: "PromptDroppedError" | "Error" | "CompactionCancelledError"; message?: string };
	handBack?: { text: string; reason: string; followUps?: unknown };
}
export type DisposeEvent =
	| { type: "dispose-begun" | "dispose-sealed"; call: string }
	| { type: "call-aborted"; request: string }
	| EntryRefused;
export interface DisposeState {
	call: string;
	sealed: boolean;
	completed: boolean;
	abortedCalls: string[];
	refusedCalls: string[];
}
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export function expectedRefusal(p: PublicEntry): Pick<EntryRefused, "completion" | "handBack"> {
	const handBack = p.synthetic
		? undefined
		: { text: p.text ?? "", reason: DISPOSED_REASON, ...(p.followUps ? { followUps: p.followUps } : {}) };
	if (p.api === "prompt" || p.api === "promptCustomMessage")
		return {
			completion: p.throwOnDrop
				? { kind: "reject", name: "PromptDroppedError", message: "Prompt dropped before provider dispatch." }
				: { kind: "return", value: true },
			...(handBack ? { handBack } : {}),
		};
	if (p.api === "steer" || p.api === "followUp")
		return { completion: { kind: "return-void" }, handBack: { text: p.text ?? "", reason: DISPOSED_REASON } };
	if (["resume", "sendUserMessage", "sendCustomMessage"].includes(p.api))
		return {
			completion: {
				kind: "reject",
				name: "PromptDroppedError",
				message: "Prompt dropped before provider dispatch.",
			},
		};
	if (p.api === "retry" || p.api === "joinActiveTurn") return { completion: { kind: "return", value: false } };
	if (p.api === "generateTitle") return { completion: { kind: "return", value: null } };
	if (p.api === "queueDeferredMessage") return { completion: { kind: "return-void" } };
	return {
		completion: {
			kind: "reject",
			name: p.api === "compact" ? "CompactionCancelledError" : "Error",
			message: p.api === "deliverIrcMessage" ? "Recipient session is disposed." : "Session is disposed.",
		},
	};
}
function sideEvent(s: State, e: Event): boolean {
	return e.type === "model-call-start"
		? e.target === "side" && s.sides.some(o => o.id === e.sideId)
		: e.type === "side-call"
			? !!e.phase && s.sides.some(o => o.id === e.id)
			: "request" in e && typeof e.request === "string"
				? s.requests.some(r => r.id === e.request && r.target === "side")
				: false;
}
export function disposalReason(s: State, e: Event): string | undefined {
	const d = s.disposal;
	if (
		e.type === "side-call" &&
		!e.phase &&
		e.kind === "dispose-closing" &&
		(!s.disposed ||
			!d ||
			d.sealed ||
			d.completed ||
			e.call !== d.call ||
			!["hindsight-retain", "hindsight-remainder", "mnemopi", "sharpshooter", "autolearn-drain"].includes(
				e.closingSource ?? "",
			))
	)
		return "Dispose closing operation needs its owning open dispose";
	if (e.type === "dispose-begun") {
		const c = s.wake.calls?.find(c => c.call === e.call);
		if (d || !c?.open || c.kind !== "dispose") return "Dispose onset needs its unique open dispose call";
		return;
	}
	if (e.type === "dispose-sealed") {
		if (!d || d.call !== e.call || d.sealed || d.completed) return "Dispose seal needs its begun open writer";
		if (
			s.items.some(i => {
				const f = base(i.fate);
				return (
					i.source === "irc-peer" &&
					!i.provenance &&
					!i.recorded &&
					!i.deliveries &&
					f &&
					f.tag !== "history" &&
					f.hold === null &&
					(f.custody.type === "entered" || (f.custody.type === "queue" && f.custody.queue === "aside"))
				);
			})
		)
			return "Dispose seal waits for pending IRC records";
		return;
	}
	if (e.type === "side-call" && (e.phase === "disposed" || e.phase === "cancelled")) {
		if (e.kind === "branch-summary") {
			const op = s.sides.find(o => o.id === e.id);
			if (
				op?.kind !== "branch-summary" ||
				op.status !== "cancelled" ||
				e.message !== undefined ||
				op.summaryAbort !== e.phase ||
				op.summaryClosed ||
				e.call !== op.call ||
				s.requests.some(r => r.sideId === e.id && r.status === "started")
			)
				return "Disposed side ending needs its completed open request and exact readiness error";
			return;
		}
		if (e.phase === "cancelled")
			return "Disposed side ending needs its completed open request and exact readiness error";
		if (e.kind === "compaction") {
			const op = s.sides.find(o => o.id === e.id);
			if (
				!s.disposed ||
				!op?.retrospective ||
				e.message !== "Compaction cancelled" ||
				!s.requests.some(r => r.sideId === e.id) ||
				s.requests.some(r => r.sideId === e.id && r.status === "started")
			)
				return "Disposed compaction ending needs its retrospective cancelled stream";
			return;
		}
		const op = s.sides.find(o => o.id === e.id);
		if (
			!s.disposed ||
			e.kind !== "ephemeral-turn" ||
			op?.kind !== "ephemeral-turn" ||
			!(
				op.roundPhase === "between" ||
				(op.roundPhase === "finished" &&
					op.status === "sent" &&
					s.wake.calls?.some(c => c.call === op.call && c.kind === "btw"))
			) ||
			op.status !== "sent" ||
			!s.requests.some(r => r.sideId === op.id && r.status === "accepted") ||
			s.requests.some(r => r.sideId === op.id && r.status === "started") ||
			e.message !== "Session is disposed."
		)
			return "Disposed side ending needs its completed open request and exact readiness error";
		return;
	}
	if (e.type === "call-aborted") {
		const r = s.requests.find(r => r.id === e.request);
		if (
			!d ||
			d.sealed ||
			d.completed ||
			!r ||
			r.target !== "run" ||
			r.runId !== s.run?.id ||
			r.status !== "accepted" ||
			d.abortedCalls.includes(e.request)
		)
			return "Disposed provider abort needs its current started main call";
		return;
	}
	if (e.type === "entry-refused") {
		const c = s.wake.calls?.find(c => c.call === e.call),
			p = c?.publicEntry;
		if (!s.disposed || !c?.open || !p || d?.refusedCalls.includes(e.call))
			return "Disposed entry needs its exact public refusal outcome";
		if (p.api === "yieldQueue.enqueueWithReceipt")
			return !p.yieldKind ||
				e.handBack ||
				e.completion.kind !== "reject" ||
				e.completion.name !== "Error" ||
				!["Session is disposed.", `Yield queue entry became stale: ${p.yieldKind}`].includes(
					e.completion.message ?? "",
				)
				? "Disposed yield receipt needs its source-exact rejection"
				: undefined;
		if (!same({ completion: e.completion, ...(e.handBack ? { handBack: e.handBack } : {}) }, expectedRefusal(p)))
			return "Disposed entry needs its exact public refusal outcome";
		return;
	}
	if (e.type === "driven-call-start" && e.publicEntry && !e.publicEntry.api)
		return "Public descriptor needs its actual API";
	if (e.type === "driven-call-end" && d?.call === e.call && (!d.sealed || d.completed))
		return "Dispose completion needs its sealed writer";
	if (
		e.type === "driven-call-end" &&
		s.disposed &&
		s.wake.calls?.find(c => c.call === e.call)?.publicEntry &&
		!d?.refusedCalls.includes(e.call)
	)
		return "Disposed public call ended without its refusal";
	if (d?.sealed && ["entry-appended", "record-saved"].includes(e.type))
		return "Sealed session writer cannot append or save";
	if (e.type === "transcript-reset" && e.kind === "dispose")
		return "Dispose uses onset and seal, never an atomic transcript reset";
	if (!s.disposed) return;
	if (e.type === "refusal" && e.target === "none" && ["cost-cap", "usage-preflight", "memory"].includes(e.source))
		return "Disposed setup cannot report a new preflight refusal";
	if (
		(e.type === "entry-appended" && ["compaction", "branch_summary"].includes(e.row.type)) ||
		e.type === "compact-history"
	)
		return "Disposed session cannot publish a compaction entry";
	if (e.type === "side-call" && e.phase === "scope" && s.sides.some(o => o.id === e.id && o.retrospective))
		return "Retrospective compaction cannot acquire a publication scope";
	if (
		e.type === "transcript-reset" &&
		e.kind === "navigate-tree" &&
		e.call &&
		s.wake.calls?.some(c => c.call === e.call && c.open) &&
		s.sides.some(o => o.kind === "branch-summary" && o.call === e.call && o.status === "cancelled")
	)
		return "Disposed summary navigation cannot commit its cancelled call";
	if (
		e.type === "transcript-reset" &&
		e.kind === "btw" &&
		(e.publish || s.wake.calls?.some(c => c.call === e.call && c.kind === "btw"))
	)
		return "Disposed summary navigation cannot commit its cancelled call";
	if (e.type === "entry") return "Disposed session refuses new public input at entry";
	if (e.type === "hidden-queue" && e.accepted !== false) return "Disposed session creates no hidden next-turn task";
	if (
		[
			"ready",
			"claim",
			"hidden-take",
			"derived",
			"setup-start-admitted",
			"prepare-claim",
			"prepare-live",
			"prepare-batch",
			"prepare-boundary",
			"prepare-deferred-live",
		].includes(e.type)
	)
		return "Disposed session cannot admit setup or run work";
	if (e.type === "enqueue") return "Disposed session cannot queue new run input";
	if (e.type === "yield-settle" && e.outcome !== "discard")
		return "Disposed idle yield delivery discards its whole batch";
	if (e.type === "side-call" && !e.phase) {
		if (
			e.kind === "compaction" &&
			e.startedDisposed === false &&
			!e.owner &&
			!e.compaction &&
			e.compactionOwner === "manual" &&
			e.compactionRoute === "direct"
		)
			return;
		if (
			e.kind === "dispose-closing" &&
			d &&
			!d.sealed &&
			!d.completed &&
			e.call === d.call &&
			["hindsight-retain", "hindsight-remainder", "mnemopi", "sharpshooter", "autolearn-drain"].includes(
				e.closingSource ?? "",
			)
		)
			return;
		return "Disposed session refuses new side operations";
	}
	if (["model-call-start", "resend"].includes(e.type) && sideEvent(s, e)) {
		if (
			e.type === "model-call-start" &&
			e.target === "side" &&
			e.startedDisposed === false &&
			s.sides.some(o => o.id === e.sideId && o.retrospective)
		)
			return;
		const op =
			e.type === "model-call-start"
				? s.sides.find(o => o.id === e.sideId)
				: "request" in e
					? s.sides.find(o => o.id === s.requests.find(r => r.id === e.request)?.sideId)
					: undefined;
		if (op?.kind !== "dispose-closing") return "Disposed session cannot start another caller-owned side request";
		if (!d || d.sealed || d.completed || op.call !== d.call)
			return "Dispose closing side work needs its live unsealed call";
	}
	if (["model-call-start", "resend", "take", "live-accept", "request-written"].includes(e.type) && !sideEvent(s, e))
		return "Disposed session cannot make model-call events";
	if (e.type === "model-call-start" && e.target === "side") {
		const op = s.sides.find(o => o.id === e.sideId);
		if (op?.kind === "dispose-closing" && (!d || d.sealed || d.completed || op.call !== d.call))
			return "Dispose closing side work needs its live unsealed call";
	}
}
export function applyDisposal(s: State, e: Event): void {
	if (e.type === "dispose-begun") {
		s.disposed = true;
		s.disposal = { call: e.call, sealed: false, completed: false, abortedCalls: [], refusedCalls: [] };
		s.nextTurnEpoch++;
		s.hiddenScheduled = false;
		for (const h of s.hiddenNextTurn)
			if (h.status === "pending") {
				h.status = "discarded";
				h.restoreBlocked = true;
			}
		for (const i of s.items)
			if (i.provenance && !i.recorded && !i.deliveries) {
				const owner = s.items.find(o => o.id === i.provenance!.owner),
					f = owner && base(owner.fate);
				if (f && f.tag !== "history" && f.custody.type === "entered" && !s.run?.roots.includes(owner!.id))
					settle(s, [i.id], { type: "drop", reason: "setup-cancelled" });
			}
		const dropped: string[] = [];
		for (const i of s.items) {
			const f = base(i.fate);
			if (!f || f.tag === "history") continue;
			const c = f.custody;
			if ((c.type === "queue" && ["steer", "followUp", "nextTurn", "yield"].includes(c.queue)) || c.type === "claim")
				dropped.push(i.id);
			else if (c.type === "delivery" || c.type === "live") {
				if (!c.sent) settle(s, [i.id], { type: "cancel-delivery", outcome: "discard" });
			} else if (
				c.type === "entered" &&
				!s.run?.roots.includes(i.id) &&
				!(i.source === "irc-peer" && !i.provenance && !i.recorded && !i.deliveries && f.hold === null) &&
				!s.sides.some(o => o.owner === i.id && o.roundPhase !== "finished")
			)
				settle(s, [i.id], { type: "cancel-setup", possible: false });
		}
		for (const o of s.sides)
			if (o.roundPhase !== "finished") {
				if (["compaction", "advisor", "cache-warm", "setup", "branch-summary"].includes(o.kind)) {
					if (o.kind === "branch-summary") o.summaryAbort ??= "disposed";
					o.status = "cancelled";
					o.roundPhase = "finished";
					for (const r of s.requests)
						if (o.kind !== "branch-summary" && r.sideId === o.id && r.status === "started") {
							r.status = "stopped";
							r.settled = true;
						}
					if (o.owner) {
						const role = s.items.find(i => i.id === o.owner)?.role;
						if (role === "control" || role === "side") settle(s, [o.owner], { type: "spend" });
						else settle(s, [o.owner], { type: "cancel-setup" });
					}
				} else if (o.kind === "ttsr-judge") o.discardOutput = true;
			}
		settle(s, dropped, { type: "drop", reason: "dispose-queue-clear" });
		for (const p of s.preparations) if (p.status === "claimed") p.status = "released";
		for (const c of s.continuations) if (c.status === "preparing") c.status = "ended";
	} else if (e.type === "dispose-sealed") s.disposal!.sealed = true;
	else if (e.type === "call-aborted") s.disposal!.abortedCalls.push(e.request);
	else if (e.type === "entry-refused") s.disposal!.refusedCalls.push(e.call);
	else if (e.type === "driven-call-end" && s.disposal?.call === e.call) {
		s.disposal.completed = true;
		const ids = s.items
			.filter(i => {
				const f = base(i.fate);
				return !!f && (f.tag === "history" || i.fate.tag === "reserved" || f.custody.type === "queue");
			})
			.map(i => i.id);
		settle(s, ids, { type: "reset-drop" });
		s.run = null;
		s.transcript = [];
		s.providerHistory = [];
		s.entryHistory = [];
		s.chronologicalEntryHistory = [];
		s.pendingWithhold = [];
		for (const q of Object.keys(s.queues) as (keyof State["queues"])[]) s.queues[q] = [];
		s.conversation.selected = [];
		s.conversation.selectedEntries = [];
		s.conversation.branchPath = [];
		s.conversation.chronologicalRecords = [];
	}
}
export function checkDisposal(s: State, e: Event, a: State): string[] {
	if (disposalReason(s, e)) return ["D1"];
	const d = s.disposal;
	let expected = d ? structuredClone(d) : undefined;
	if (e.type === "dispose-begun")
		expected = { call: e.call, sealed: false, completed: false, abortedCalls: [], refusedCalls: [] };
	else if (e.type === "dispose-sealed") expected!.sealed = true;
	else if (e.type === "call-aborted") expected!.abortedCalls.push(e.request);
	else if (e.type === "entry-refused") expected!.refusedCalls.push(e.call);
	else if (e.type === "driven-call-end" && expected?.call === e.call) expected.completed = true;
	if (!same(a.disposal, expected) || a.disposed !== (s.disposed || e.type === "dispose-begun")) return ["D1"];
	if (["dispose-begun", "dispose-sealed", "call-aborted", "entry-refused"].includes(e.type)) {
		if (
			a.generation !== s.generation ||
			a.holding !== s.holding ||
			a.items.some((i, n) => i.deliveries !== s.items[n]?.deliveries || i.carriedCount !== s.items[n]?.carriedCount)
		)
			return ["D1"];
		if (e.type === "dispose-begun") {
			for (const i of s.items) {
				const f = base(i.fate),
					n = a.items.find(x => x.id === i.id)!;
				if (!n) return ["D1"];
				if (i.provenance && !i.deliveries && !i.recorded) {
					const owner = s.items.find(o => o.id === i.provenance!.owner),
						of = owner && base(owner.fate);
					if (
						of &&
						of.tag !== "history" &&
						of.custody.type === "entered" &&
						!s.run?.roots.includes(owner!.id) &&
						n.fate.tag !== "vanished"
					)
						return ["D1"];
				}
				if (
					i.source === "irc-peer" &&
					!i.provenance &&
					!i.recorded &&
					!i.deliveries &&
					f &&
					f.tag !== "history" &&
					f.hold === null &&
					(f.custody.type === "entered" || (f.custody.type === "queue" && f.custody.queue === "aside")) &&
					!same(i.fate, n.fate)
				)
					return ["D1"];
				if (
					f &&
					f.tag !== "history" &&
					f.custody.type === "entered" &&
					!s.run?.roots.includes(i.id) &&
					!(i.source === "irc-peer" && !i.recorded && !i.deliveries && f.hold === null) &&
					!s.sides.some(o => o.owner === i.id && o.roundPhase !== "finished") &&
					!i.provenance
				) {
					const g = base(n.fate);
					if (
						i.role === "control"
							? n.fate.tag !== "spent"
							: !g || g.tag === "history" || g.phase !== "cancelled-setup"
					)
						return ["D1"];
				}
			}
			if (
				a.run?.id !== s.run?.id ||
				a.nextTurnEpoch !== s.nextTurnEpoch + 1 ||
				a.hiddenScheduled ||
				a.hiddenNextTurn.some(
					h => s.hiddenNextTurn.find(x => x.id === h.id)?.status === "pending" && h.status !== "discarded",
				)
			)
				return ["D1"];
			for (const i of s.items) {
				const f = base(i.fate),
					n = a.items.find(x => x.id === i.id)!;
				if (
					f &&
					f.tag !== "history" &&
					f.custody.type === "queue" &&
					["steer", "followUp", "nextTurn", "yield"].includes(f.custody.queue) &&
					n.fate.tag !== "vanished"
				)
					return ["D1"];
			}
			for (const o of s.sides) {
				const n = a.sides.find(n => n.id === o.id);
				if (!n) return ["D1"];
				const cancelled =
						o.roundPhase !== "finished" &&
						["compaction", "advisor", "cache-warm", "setup", "branch-summary"].includes(o.kind),
					expected = {
						...o,
						...(cancelled
							? {
									status: "cancelled",
									roundPhase: "finished",
									...(o.kind === "branch-summary" ? { summaryAbort: o.summaryAbort ?? "disposed" } : {}),
								}
							: o.roundPhase !== "finished" && o.kind === "ttsr-judge"
								? { discardOutput: true }
								: {}),
					};
				if (!same(n, expected)) return ["D1"];
			}
		} else if (!same(a.items, s.items) || !same(a.run, s.run) || !same(a.queues, s.queues)) return ["D1"];
	}
	if (e.type === "side-call" && (e.phase === "disposed" || e.phase === "cancelled")) {
		if (e.kind === "compaction") {
			const old = s.sides.find(o => o.id === e.id),
				next = a.sides.find(o => o.id === e.id);
			if (
				!old ||
				!next ||
				!same(next, { ...old, status: "cancelled", roundPhase: "finished", retrospective: false })
			)
				return ["D1"];
			return [];
		}
		const op = s.sides.find(o => o.id === e.id),
			next = a.sides.find(o => o.id === e.id);
		if (
			!op ||
			!next ||
			!same(next, {
				...op,
				status: "cancelled",
				roundPhase: "finished",
				...(op.kind === "branch-summary" ? { summaryClosed: true } : {}),
			}) ||
			(op.owner && a.items.find(i => i.id === op.owner)?.fate.tag !== "spent")
		)
			return ["D1"];
	}
	if (e.type === "fold" && e.disposition === "record" && e.route === "disposed-wake") {
		if (
			a.run ||
			a.requests.length !== s.requests.length ||
			e.ids.some(id => {
				const old = s.items.find(i => i.id === id),
					next = a.items.find(i => i.id === id);
				return (
					!old ||
					!next ||
					!next.recorded ||
					next.fate.tag !== "history" ||
					next.deliveries !== old.deliveries ||
					!a.transcript.includes(id)
				);
			})
		)
			return ["D1"];
	}
	if (e.type === "driven-call-end" && d?.call === e.call && !same(a.sides, s.sides)) return ["D1"];
	if (
		e.type === "driven-call-end" &&
		d?.call === e.call &&
		(a.run ||
			a.transcript.length ||
			a.providerHistory.length ||
			a.conversation.selected.length ||
			Object.values(a.queues).some(q => q.length) ||
			a.holding !== s.holding)
	)
		return ["D1"];
	return [];
}
