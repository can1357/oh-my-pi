import { sideInputHeld, refilterSide } from "./side-held";
import { retryAbsent, retryProjectionMatches, pendingRetryRecords } from "./retry-view";
import { payloadRecords, sessionRecords } from "./provider-records";
import { selectedRecordContext } from "./request-records";
import type { State, Event, SideOperation } from "./refusal-hold-model";
export type SideStream = "history" | "turn-prefix" | "short-summary";
export interface CompactionScope {
	strategy: "text-windows" | "split-turn" | "local" | "native" | "handoff";
	summarized: string[];
	kept: string[];
	splitAt?: number;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const visible = (s: State, id: string) => {
	const i = s.items.find(i => i.id === id),
		f = i?.fate.tag === "reserved" ? i.fate.from : i?.fate;
	return !!i && !!f && f.tag !== "spent" && f.tag !== "vanished" && !sideInputHeld(s, id);
};
export function ephemeralInput(s: State): string[] {
	const claimed = new Set([...(s.run?.roots ?? []), ...(s.run?.prepared ?? []), ...(s.run?.boundary ?? [])]);
	const written = s.requests
		.filter(r => r.runId === s.run?.id && r.target !== "side")
		.flatMap(r =>
			r.ids.filter(
				id =>
					!s.conversation.summarized?.includes(id) &&
					(r.viewGeneration === s.transcriptGeneration || s.providerHistory.includes(id)),
			),
		);
	const provider = [...s.providerHistory];
	for (const id of written) if (!provider.includes(id)) provider.push(id);
	return provider.filter(id => {
		if (!visible(s, id)) return false;
		const i = s.items.find(i => i.id === id)!;
		return !claimed.has(id) || i.deliveries > 0 || written.includes(id);
	});
}
export function ephemeralRecords(s: State): string[] {
	const input = ephemeralInput(s),
		records = selectedRecordContext(s).filter(
			id =>
				!s.conversation.payloadOmitted?.includes(id) &&
				!retryAbsent(s, id) &&
				(!s.items.some(i => i.id === id) || input.includes(id)),
		);
	for (let n = 0; n < input.length; n++) {
		const id = input[n];
		if (records.includes(id)) continue;
		const later = input.slice(n + 1).find(id => records.includes(id)),
			at = later ? records.indexOf(later) : records.length;
		records.splice(at, 0, id);
	}
	return sessionRecords(s, records);
}
function sequence(ids: string[], source: string[]): boolean {
	let next = 0;
	for (const id of ids) {
		const at = source.indexOf(id, next);
		if (at < 0) return false;
		next = at + 1;
	}
	return true;
}
function scopeReason(s: State, c: CompactionScope, source: string[]): string | undefined {
	if (
		!["text-windows", "split-turn", "local", "native", "handoff"].includes(c.strategy) ||
		(c.strategy === "split-turn") !== (c.splitAt !== undefined) ||
		!same([...c.summarized, ...c.kept], source) ||
		new Set([...c.summarized, ...c.kept]).size !== c.summarized.length + c.kept.length ||
		c.summarized.some(id => !visible(s, id)) ||
		(c.splitAt !== undefined && (!Number.isInteger(c.splitAt) || c.splitAt < 0 || c.splitAt >= c.summarized.length))
	)
		return "Compaction scope needs its exact visible prefix and kept tail";
}
export function sideCreationReason(s: State, e: Extract<Event, { type: "side-call" }>): string | undefined {
	if (!e.phase && e.recordContext && e.kind !== "ephemeral-turn")
		return "Observed side records need an ephemeral capture";
	if (!e.phase && e.kind === "ephemeral-turn") {
		const expected = ephemeralRecords(s);
		if (pendingRetryRecords(s, expected).length && !e.recordContext)
			return "Pending retry side capture needs observed records";
		if (e.recordContext && !retryProjectionMatches(s, expected, e.recordContext))
			return "Side captured records differ from selected provider view";
	}
	if (e.phase === "scope") {
		const op = s.sides.find(op => op.id === e.id);
		if (
			!op ||
			op.kind !== "compaction" ||
			e.kind !== "compaction" ||
			op.compaction ||
			op.roundPhase === "finished" ||
			op.status !== "pending" ||
			s.requests.some(r => r.sideId === op.id) ||
			!e.compaction ||
			!op.compactionInput ||
			e.owner !== undefined ||
			e.compactionOwner !== undefined ||
			e.compactionRoute !== undefined ||
			e.branch !== undefined ||
			e.cacheRequest !== undefined ||
			e.multiRound !== undefined
		)
			return "Scope binding needs one active unscoped compaction before its requests";
		return scopeReason(s, e.compaction, op.compactionInput);
	}
	if (e.phase) return;
	if (e.compactionOwner && e.kind !== "compaction") return "Only compaction names its controller owner";
	if (e.compactionOwner === "manual" && e.compactionRoute === "speculative")
		return "Speculation has no manual controller owner";
	if (e.kind === "compaction" && e.compactionOwner === undefined) return "Compaction must name its controller owner";
	if (e.compaction) {
		if (e.kind !== "compaction") return "Only compaction names a source strategy";
		const invalid = scopeReason(s, e.compaction, s.providerHistory);
		if (invalid) return invalid;
	}
	if (
		e.branch &&
		(e.kind !== "branch-summary" ||
			!same(
				e.branch,
				s.transcript
					.filter(id => visible(s, id))
					.slice(s.transcript.filter(id => visible(s, id)).length - e.branch.length),
			) ||
			e.branch.some(id => !visible(s, id)))
	)
		return "Branch summary needs its abandoned visible branch";
	if (e.cacheRequest) {
		const r = s.requests.find(r => r.id === e.cacheRequest);
		if (
			e.kind !== "cache-warm" ||
			!r ||
			!["started", "accepted"].includes(r.status) ||
			r.context.some(id => !visible(s, id))
		)
			return "Cache warm needs its observed provider request";
	}
}
export function sideStartReason(s: State, e: Extract<Event, { type: "model-call-start" }>): string | undefined {
	if (e.target !== "side") return;
	const op = s.sides.find(op => op.id === e.sideId);
	if (!op) return "Unknown side operation";
	if (op.roundPhase === "finished") return "Finished side operation cannot start another request";
	if (op.retrospective) {
		if (
			e.startedDisposed !== false ||
			e.ids.length ||
			s.requests.some(r => r.sideId === op.id && r.status === "started")
		)
			return "Sequential side operation already owns a provider request";
		return;
	}
	if (op.kind === "compaction" && !op.compaction) return "Compaction request needs its observed source scope";
	if (
		op.kind === "ephemeral-turn" &&
		op.recordContext &&
		!same(
			e.recordContext ?? e.context,
			payloadRecords(s, refilterSide(s, op.recordContext), e.includeInterruptedThinking, false, e.staleToolResults),
		)
	)
		return "Ephemeral request needs its complete captured provider records";
	if (
		e.context.some(
			id =>
				!op.context?.includes(id) ||
				sideInputHeld(s, id) ||
				(!visible(s, id) && s.items.find(i => i.id === id)?.fate.tag !== "vanished"),
		)
	)
		return "Side request contains withheld or foreign input";
	const active = s.requests.filter(r => r.sideId === op.id && r.status === "started");
	if (op.compaction?.strategy === "local") return "Locally resolved compaction starts no provider request";
	if (op.compaction?.strategy === "handoff") {
		if (
			e.stream ||
			e.previousSummary ||
			active.length ||
			s.requests.some(r => r.sideId === op.id) ||
			!same(e.context, op.context)
		)
			return "Handoff needs its one captured visible request";
		return;
	}
	if (op.compaction?.strategy === "native") {
		if (active.length || s.requests.some(r => r.sideId === op.id))
			return "Sequential side operation already owns a provider request";
		if (e.stream || e.previousSummary || !same(e.context, op.context))
			return "Native compaction must carry its exact prefix and kept tail";
		return;
	}
	if (e.stream === "short-summary") {
		if (
			!op.compaction ||
			!["text-windows", "split-turn"].includes(op.compaction.strategy) ||
			active.length ||
			s.requests.some(r => r.sideId === op.id && r.stream === "short-summary")
		)
			return "Short summary needs its one non-remote completion slot";
		if (
			!summaryStreamsComplete(s, op) ||
			e.previousSummary !== mergedSummary(s, op) ||
			!same(
				e.context,
				op.compaction.kept.filter(id => visible(s, id)),
			)
		)
			return "Short summary needs kept visible input and its merged summary";
		return;
	}
	if (op.kind === "compaction" && op.compaction) {
		const stream = e.stream ?? "history",
			c = op.compaction;
		if (stream === "turn-prefix" && c.splitAt === undefined) return "Compaction stream was not declared";
		if (active.some(r => (r.stream ?? "history") === stream) || active.length >= (c.splitAt === undefined ? 1 : 2))
			return "Sequential side operation already owns a provider request";
		const source =
				stream === "history"
					? c.summarized.slice(0, c.splitAt ?? c.summarized.length)
					: c.summarized.slice(c.splitAt),
			rounds = s.requests.filter(r => r.sideId === op.id && (r.stream ?? "history") === stream),
			accepted = rounds.filter(r => r.status === "accepted"),
			offset = accepted.reduce((n, r) => n + r.context.length, 0),
			previous = accepted.at(-1)?.id;
		if (stream === "turn-prefix") {
			if (rounds.length || e.previousSummary || !same(e.context, source))
				return "Turn prefix is one whole request without windows or retry";
			return;
		}
		if (!source.length) return "Locally resolved empty summary starts no history request";
		const failed = rounds.at(-1),
			max = failed?.contextOverflow ? failed.context.length : source.length - offset;
		if (
			(!e.context.length && source.length) ||
			e.context.length > max ||
			!same(e.context, source.slice(offset, offset + e.context.length)) ||
			e.previousSummary !== previous
		)
			return "Compaction window must continue its stream with its own previous summary";
		return;
	}
	if (active.length) return "Sequential side operation already owns a provider request";
	if (e.stream || e.previousSummary) return "Only compaction windows name a fold stream";
	if (op.kind === "advisor") {
		if (!sequence(e.context, refilterSide(s, op.context ?? [])))
			return "Advisor context must preserve its captured primary order";
		return;
	}
	if (op.kind === "branch-summary") {
		const source = refilterSide(s, op.branch ?? op.context ?? []);
		if (!same(e.context, source.slice(source.length - e.context.length)))
			return "Branch summary context must be a newest abandoned suffix";
		return;
	}
	if (!same(e.context, refilterSide(s, op.context ?? []))) return "Side round must keep its captured context";
}
export function summaryStreamsComplete(s: State, op: SideOperation): boolean {
	return (
		!!op.compaction &&
		op.compaction.summarized.every(id =>
			s.requests.some(
				r =>
					r.sideId === op.id && r.stream !== "short-summary" && r.status === "accepted" && r.context.includes(id),
			),
		)
	);
}
export function mergedSummary(s: State, op: SideOperation): string | undefined {
	return (
		["history", ...(op.compaction?.strategy === "split-turn" ? ["turn-prefix"] : [])]
			.map(
				stream =>
					s.requests
						.filter(r => r.sideId === op.id && (r.stream ?? "history") === stream && r.status === "accepted")
						.at(-1)?.id,
			)
			.filter((id): id is string => !!id)
			.join("+") || undefined
	);
}
export function compactionComplete(s: State, op: SideOperation): boolean {
	if (!op.compaction) return op.kind !== "compaction";
	if (op.compaction.strategy === "local") return !s.requests.some(r => r.sideId === op.id);
	if (op.compaction.strategy === "handoff") return s.requests.some(r => r.sideId === op.id && r.status === "accepted");
	return (
		summaryStreamsComplete(s, op) &&
		(op.compaction.strategy === "native" ||
			s.requests.some(
				r =>
					r.sideId === op.id && r.stream === "short-summary" && (r.status === "accepted" || r.status === "failed"),
			))
	);
}
export function checkSideContext(s: State, e: Event, a: State): string[] {
	for (const old of s.sides) {
		const next = a.sides.find(op => op.id === old.id);
		if (!next || !same(old.compactionInput, next.compactionInput)) return ["P1"];
		if (!(e.type === "side-call" && e.phase === "scope" && e.id === old.id) && !same(old.compaction, next.compaction))
			return ["P1"];
	}
	if (e.type === "side-call" && e.phase === "scope") {
		const old = s.sides.find(op => op.id === e.id),
			next = a.sides.find(op => op.id === e.id);
		if (sideCreationReason(s, e) || !old || !same(next, { ...old, compaction: e.compaction })) return ["P1"];
	}
	if (e.type === "side-call" && !e.phase) {
		if (sideCreationReason(s, e)) return ["P1"];
		const op = a.sides.find(op => op.id === e.id);
		if (!op) return ["P1"];
		const written = s.requests
			.filter(r => r.runId === s.run?.id && r.target !== "side")
			.flatMap(r =>
				r.ids.filter(
					id =>
						!s.conversation.summarized?.includes(id) &&
						(s.providerHistory.includes(id) || r.viewGeneration === s.transcriptGeneration),
				),
			);
		const provider = e.kind === "ephemeral-turn" ? [...s.providerHistory] : s.providerHistory;
		if (e.kind === "ephemeral-turn") for (const id of written) if (!provider.includes(id)) provider.push(id);
		const raw = e.cacheRequest
			? (s.requests.find(r => r.id === e.cacheRequest)?.context ?? [])
			: e.kind === "cache-warm" || e.kind === "ttsr-judge"
				? []
				: (e.kind === "branch-summary" ? s.transcript : provider).filter(id => {
						if (!visible(s, id)) return false;
						if (e.kind !== "ephemeral-turn" || !s.run) return true;
						const i = s.items.find(i => i.id === id)!;
						return (
							i.deliveries > 0 ||
							![...s.run.roots, ...s.run.prepared, ...s.run.boundary].includes(id) ||
							written.includes(id)
						);
					});
		const recordContext =
			e.kind === "ephemeral-turn"
				? s.conversation.selected.filter(id => !s.items.some(i => i.id === id) || raw.includes(id))
				: undefined;
		if (recordContext)
			for (const output of s.conversation.liveOnly ?? []) {
				const at = output.after === null ? -1 : recordContext.indexOf(output.after);
				recordContext.splice(at + 1, 0, output.id);
			}
		if (recordContext) {
			const visibleRecords = recordContext.filter(
				id =>
					!s.conversation.summarized?.includes(id) &&
					!s.conversation.payloadOmitted?.includes(id) &&
					!retryAbsent(s, id),
			);
			recordContext.splice(0, recordContext.length, ...visibleRecords);
		}
		if (recordContext)
			for (const entry of s.entryHistory) {
				if (entry.type !== "compaction" || !entry.recordKept?.length) continue;
				const at = recordContext.indexOf(entry.id),
					first = entry.recordKept.find(id => recordContext.includes(id));
				if (at < 0 || !first) continue;
				recordContext.splice(at, 1);
				recordContext.splice(recordContext.indexOf(first), 0, entry.id);
			}
		if (recordContext)
			for (let n = 0; n < raw.length; n++) {
				const id = raw[n];
				if (recordContext.includes(id)) continue;
				const later = raw.slice(n + 1).find(id => recordContext.includes(id));
				recordContext.splice(later ? recordContext.indexOf(later) : recordContext.length, 0, id);
			}
		if (recordContext) recordContext.splice(0, recordContext.length, ...sessionRecords(s, recordContext));
		if (recordContext && e.recordContext) {
			if (!retryProjectionMatches(s, recordContext, e.recordContext)) return ["P1"];
			recordContext.splice(0, recordContext.length, ...e.recordContext);
		}
		if (
			op.startedDisposed !== e.startedDisposed ||
			!!op.retrospective !== (s.disposed && e.kind === "compaction" && e.startedDisposed === false) ||
			!same(op.context, raw) ||
			!same(op.recordContext, recordContext) ||
			!same(op.compaction, e.compaction) ||
			!same(op.branch, e.branch) ||
			!same(op.compactionInput, e.kind === "compaction" ? s.providerHistory : undefined)
		)
			return ["P1"];
	}
	if (e.type === "model-call-start" && e.target === "side") {
		const op = s.sides.find(op => op.id === e.sideId),
			r = a.requests.find(r => r.id === e.id);
		if (op?.retrospective)
			return r &&
				e.startedDisposed === false &&
				!e.ids.length &&
				same(r.context, e.context) &&
				same(r.stream, e.stream) &&
				same(r.previousSummary, e.previousSummary)
				? []
				: ["P1"];
		if (!op || !r || !same(r.stream, e.stream) || !same(r.previousSummary, e.previousSummary)) return ["P1"];
		if (op.kind === "compaction" && !op.compaction) return ["P1"];
		if (
			op.kind === "ephemeral-turn" &&
			!same(
				e.recordContext ?? e.context,
				payloadRecords(
					s,
					refilterSide(s, op.recordContext ?? []),
					e.includeInterruptedThinking,
					false,
					e.staleToolResults,
				),
			)
		)
			return ["P1"];
		if (
			e.context.some(
				id =>
					!op.context?.includes(id) ||
					sideInputHeld(s, id) ||
					(!visible(s, id) && s.items.find(i => i.id === id)?.fate.tag !== "vanished"),
			)
		)
			return ["P1"];
		if (op.compaction?.strategy === "local") return ["P1"];
		if (op.compaction?.strategy === "handoff") {
			if (e.stream || e.previousSummary || s.requests.some(q => q.sideId === op.id) || !same(e.context, op.context))
				return ["P1"];
		} else if (op.compaction?.strategy === "native") {
			if (e.stream || e.previousSummary || !same(e.context, op.context) || s.requests.some(q => q.sideId === op.id))
				return ["P1"];
		} else if (e.stream === "short-summary") {
			const compaction = op.compaction;
			const previous =
				["history", ...(compaction?.strategy === "split-turn" ? ["turn-prefix"] : [])]
					.map(
						stream =>
							s.requests
								.filter(
									q => q.sideId === op.id && (q.stream ?? "history") === stream && q.status === "accepted",
								)
								.at(-1)?.id,
					)
					.filter(Boolean)
					.join("+") || undefined;
			if (
				!compaction ||
				!["text-windows", "split-turn"].includes(compaction.strategy) ||
				s.requests.some(q => q.sideId === op.id && (q.status === "started" || q.stream === "short-summary")) ||
				compaction.summarized.some(
					id =>
						!s.requests.some(
							q =>
								q.sideId === op.id &&
								q.stream !== "short-summary" &&
								q.status === "accepted" &&
								q.context.includes(id),
						),
				) ||
				!same(
					e.context,
					compaction.kept.filter(id => visible(s, id)),
				) ||
				e.previousSummary !== previous
			)
				return ["P1"];
		} else if (op.compaction) {
			const stream = e.stream ?? "history",
				cut = op.compaction.splitAt ?? op.compaction.summarized.length;
			if (stream === "turn-prefix" && op.compaction.splitAt === undefined) return ["P1"];
			const domain =
					stream === "history" ? op.compaction.summarized.slice(0, cut) : op.compaction.summarized.slice(cut),
				prior = s.requests.filter(q => q.sideId === op.id && (q.stream ?? "history") === stream),
				done = prior.filter(q => q.status === "accepted"),
				count = done.reduce((n, q) => n + q.context.length, 0),
				last = prior.at(-1);
			if (!domain.length) return ["P1"];
			if (stream === "turn-prefix" && (prior.length || e.previousSummary || !same(e.context, domain))) return ["P1"];
			if (
				(!e.context.length && domain.length) ||
				!same(e.context, domain.slice(count, count + e.context.length)) ||
				count + e.context.length > domain.length ||
				(last?.contextOverflow && e.context.length > last.context.length) ||
				e.previousSummary !== done.at(-1)?.id
			)
				return ["P1"];
		} else if (op.kind === "advisor") {
			if (!sequence(e.context, refilterSide(s, op.context ?? []))) return ["P1"];
		} else if (op.kind === "branch-summary") {
			const branch = refilterSide(s, op.branch ?? op.context ?? []);
			if (!same(e.context, branch.slice(branch.length - e.context.length))) return ["P1"];
		} else if (!same(e.context, refilterSide(s, op.context ?? []))) return ["P1"];
	}
	if (e.type === "compact-history") {
		const op = s.sides.find(op => op.id === e.sideId);
		if (!op?.compaction || !same(e.summarized, op.compaction.summarized) || !same(e.kept, op.compaction.kept))
			return ["P1"];
		const summary = a.entryHistory.find(x => x.id === e.summary);
		if (summary?.type !== "compaction" || !same(summary.recordKept, e.recordKept)) return ["P1"];
		if (op.compaction.strategy === "local") {
			const n = a.entryHistory.find(x => x.id === e.summary);
			if (!same(e.archived, e.summarized) || n?.type !== "compaction" || !same(n.archived, e.summarized))
				return ["P1"];
		}
	}
	if (e.type === "request-end" && e.contextOverflow) {
		const r = s.requests.find(r => r.id === e.request),
			op = s.sides.find(op => op.id === r?.sideId);
		if (
			e.outcome !== "failed" ||
			op?.kind !== "compaction" ||
			!op.compaction ||
			!["text-windows", "split-turn"].includes(op.compaction.strategy) ||
			r?.stream === "turn-prefix"
		)
			return ["P1"];
		if (!a.requests.find(q => q.id === e.request)?.contextOverflow) return ["P1"];
	}
	return [];
}
