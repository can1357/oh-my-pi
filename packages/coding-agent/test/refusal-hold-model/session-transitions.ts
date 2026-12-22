import { finishedRewindReason } from "./rewind-history";
import { publicationIds } from "./side-publication";
import { expectedSideReset } from "./side-lifecycle";
import { rawItem, settle, type Event, type State, type Fate, type OpenFate, type Item } from "./refusal-hold-model";
import { projectEntries, type HistoryEntry } from "./entry-history";
export interface SessionIdentity {
	id: string;
	file: string | null;
	files: Record<string, boolean>;
	connected?: boolean;
}
export type SessionEvent =
	| { type: "session-file"; id: string; file: string; exists: boolean }
	| { type: "session-connection"; connected: boolean };
export type ResetEvent = Extract<Event, { type: "transcript-reset" }>;
export const sessionInitial = (): SessionIdentity => ({ id: "main", file: null, files: {} });
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
export function sessionReason(s: State, e: SessionEvent): string | undefined {
	if (e.type === "session-connection") return;
	if (!e.id || !e.file) return "Session file observation requires identity and file";
}
export function applySession(s: State, e: SessionEvent): void {
	if (e.type === "session-connection") {
		s.session.connected = e.connected;
		return;
	}
	s.session.files[e.file] = e.exists;
	if (s.session.id === e.id) s.session.file = e.file;
}
export function resetIsLive(s: State, e: ResetEvent): boolean {
	return !!s.run && (e.kind === "branch" || e.kind === "navigate-tree");
}
export function resetPreserves(i: Item, e: ResetEvent): boolean {
	const f = base(i.fate);
	if (!f || f.tag === "history") return false;
	const irc =
		f.custody.type === "irc-held" ||
		(f.custody.type === "queue" && ["interrupt", "aside", "idleWake", "deferredWake"].includes(f.custody.queue));
	return (
		(["branch", "navigate-tree", "btw"].includes(e.kind) && irc) ||
		(e.kind === "navigate-tree" && f.custody.type === "queue" && f.custody.queue === "nextTurn") ||
		(["rewind", "conversation"].includes(e.kind) && f.custody.type === "queue" && f.custody.queue === "yield") ||
		(e.kind === "conversation" && irc && !(f.custody.type === "queue" && f.custody.queue === "idleWake"))
	);
}
export function handbackReason(s: State, e: ResetEvent): string | undefined {
	if (e.target === undefined) return;
	const input = s.items.find(i => i.recordId === e.target || i.id === e.target);
	if (
		!["branch", "navigate-tree"].includes(e.kind) ||
		e.rollback ||
		!input ||
		input.provenance ||
		input.content !== "user" ||
		input.role !== "input" ||
		!s.conversation.recordCommits?.some(c => c.id === e.target) ||
		e.history.includes(input.id)
	)
		return "Reset history must belong to its current or returning session";
	return finishedRewindReason(s, e);
}
export function handbackGroup(s: State, e: ResetEvent): string[] {
	const input = e.target && s.items.find(i => i.recordId === e.target || i.id === e.target);
	if (!input || !s.run) return [];
	const request = s.requests.find(r => r.runId === s.run!.id && r.ids.includes(input.id));
	return request
		? request.ids.filter(id => id === input.id || s.items.find(i => i.id === id)?.provenance?.owner === input.id)
		: [];
}
export function resetReason(s: State, e: ResetEvent): string | undefined {
	const handback = handbackReason(s, e);
	if (handback) return handback;
	if (
		e.kind === "navigate-tree" &&
		s.wake.transitioning &&
		s.wake.transitionRecords.some(id => s.transcript.includes(id) && !e.history.includes(id))
	)
		return "Navigation context must include records written during its transition";
	if (e.kind === "conversation" && (s.run || e.history.length))
		return "Conversation reset requires idle empty replacement";
	if (e.kind === "rewind" && (s.run || JSON.stringify(e.history) !== JSON.stringify(s.transcript)))
		return "Rewind cleanup follows abort and preserves selected history";
	if (e.rollback && e.kind !== "switch") return "Only switch has a rollback observation";
	if (e.sessionId !== undefined && !e.sessionId) return "Session identity cannot be empty";
	if (new Set(e.keep).size !== e.keep.length || new Set(e.history).size !== e.history.length)
		return "Reset identities must be distinct";
	if (
		e.history
			.filter(id => !publicationIds(e).includes(id))
			.some(id => {
				const loaded = e.load?.find(x => x.id === id),
					i = s.items.find(i => i.id === (loaded?.from ?? id)),
					f = i && (base(i.fate) ?? (i.fate.tag === "vanished" ? i.fate.discardedHistory : null));
				return (
					!i ||
					!i.recorded ||
					!f ||
					f.tag !== "history" ||
					(!!f.parked && f.parked.id !== (e.sessionId ?? s.session.id))
				);
			})
	)
		return "Reset history must belong to its current or returning session";
}
function historyPath(s: State, ids: string[], prior: State): HistoryEntry[] {
	return ids.map(id => {
		const record = rawItem(s, id).recordId,
			old =
				prior.chronologicalEntryHistory?.find(e => e.recordId === record) ??
				prior.historyArchive.find(e => e.recordId === record);
		if (!old || old.type === "record") return { type: "record", id, recordId: record };
		const alias = (ref: string | null) => {
			const matched =
				ref === null ? undefined : ids.find(x => rawItem(s, x).recordId === rawItem(prior, ref).recordId);
			return matched !== undefined && ids.indexOf(matched) < ids.indexOf(id) ? matched : null;
		};
		return {
			...old,
			id,
			firstKept: alias(old.firstKept),
			coveredThrough: alias(old.coveredThrough),
			rollover: alias(old.rollover),
			replay: old.replay?.map(id => alias(id)).filter((id): id is string => id !== null),
		};
	});
}
export function applyReset(s: State, e: ResetEvent, prior: State): void {
	const live = resetIsLive(s, e),
		left = { id: s.session.id, file: s.session.file },
		switches = e.kind === "new" || e.kind === "switch",
		target = e.sessionId ?? (switches ? `${e.kind}:${s.transcriptGeneration + 1}` : s.session.id);
	if (e.rollback) return;
	s.conversation.saveEpoch = (s.conversation.saveEpoch ?? 0) + 1;
	if (!["navigate-tree", "dispose"].includes(e.kind)) s.nextTurnEpoch++;
	const protectedIds = new Set<string>();
	if (live && s.run) {
		for (const id of [
			...s.run.roots,
			...s.run.controls,
			...s.run.prepared,
			...s.run.boundary,
			...s.run.authority.map(a => a.id),
		])
			protectedIds.add(id);
		for (const id of s.conversation.runs.find(r => r.id === s.run!.id)?.chain ?? []) protectedIds.add(id);
		for (const r of s.requests.filter(r => r.runId === s.run!.id && r.status === "started"))
			for (const id of [...r.ids, ...r.context, ...r.controls]) protectedIds.add(id);
	}
	const kept = new Map(e.keep.map(id => [id, structuredClone(base(rawItem(s, id).fate)) as OpenFate]));
	if (switches) {
		s.session.id = target;
		s.session.file = e.sessionFile ?? null;
		if (e.sessionFile) s.session.files[e.sessionFile] = true;
	}
	s.transcriptGeneration++;
	for (const loaded of e.load ?? []) {
		const source = rawItem(s, loaded.from),
			f = base(source.fate),
			priorHistory =
				f?.tag === "history" ? f : source.fate.tag === "vanished" ? source.fate.discardedHistory : undefined,
			heldHistory =
				!!priorHistory &&
				!s.items.some(i => i.recordId === source.recordId && i.carriedCount > 0) &&
				((priorHistory.source === "held" && !source.carriedCount) || priorHistory.withdrawal !== null);
		if (s.items.some(i => i.id === loaded.id)) throw Error("Loaded identity reused");
		s.items.push({
			...source,
			id: loaded.id,
			originKind: "automatic",
			provenance: null,
			fate: heldHistory
				? { ...priorHistory!, parked: undefined, transcript: s.transcriptGeneration }
				: {
						tag: "history",
						source: "automatic",
						lease: "spent",
						transcript: s.transcriptGeneration,
						hold: null,
						withdrawal: null,
					},
			carriedCount: 0,
			touchedGenerations: heldHistory ? [...source.touchedGenerations] : [],
		});
	}
	for (const i of s.items) {
		if (publicationIds(e).includes(i.id)) {
			settle(s, [i.id], { type: "publish-side" });
			continue;
		}
		const f = base(i.fate);
		if (i.fate.tag === "spent" || i.fate.tag === "vanished") continue;
		if (f && f.tag !== "history" && f.custody.type === "provider-mode") {
			settle(s, [i.id], { type: "drop", reason: "mode-history-rebuild" });
			continue;
		}
		if (s.sides.some(op => op.roundPhase !== "finished" && op.owner === i.id)) continue;
		if (f && f.tag !== "history" && (f.phase === "cancelled-setup" || f.phase === "possibly-cancelled-setup")) {
			settle(s, [i.id], { type: "rebase-transcript" });
			continue;
		}
		if (f?.tag === "history" && f.parked) {
			if (e.kind === "dispose" || (switches && !s.session.files[f.parked.file]))
				settle(s, [i.id], { type: "drop", reason: "session-history-gone" });
			else if (e.history.includes(i.id) && f.parked.id === target) settle(s, [i.id], { type: "session-restore" });
			continue;
		}
		if (
			f &&
			f.tag !== "history" &&
			f.custody.type === "entered" &&
			f.triggerTurn === false &&
			i.source === "custom-message" &&
			f.setupGuard?.some(g => g === "S-wait" || g === "S-direct")
		) {
			settle(s, [i.id], { type: "rebase-transcript" });
			continue;
		}
		if (resetPreserves(i, e)) {
			settle(s, [i.id], { type: "rebase-transcript" });
			continue;
		}
		if (e.history.includes(i.id)) {
			settle(
				s,
				[i.id],
				live && i.fate.tag === "reserved" ? { type: "rebase-transcript" } : { type: "reset-history" },
			);
			continue;
		}
		if (
			live &&
			s.run &&
			f?.tag === "history" &&
			i.fate.tag !== "reserved" &&
			(s.run?.context?.includes(i.id) || s.conversation.runs.find(r => r.id === s.run!.id)?.chain.includes(i.id))
		) {
			settle(s, [i.id], { type: "retain-run-history", runId: s.run.id });
			continue;
		}
		if (
			live &&
			i.fate.tag === "reserved" &&
			f?.tag === "history" &&
			s.requests.some(
				r =>
					r.id === (i.fate as Extract<Fate, { tag: "reserved" }>).request &&
					r.status === "started" &&
					r.ids.includes(i.id),
			)
		) {
			settle(s, [i.id], { type: "retain-request-input" });
			continue;
		}
		if (
			live &&
			f?.tag !== "history" &&
			(protectedIds.has(i.id) || [...prior.queues.steer, ...prior.queues.followUp].includes(i.id))
		) {
			settle(s, [i.id], { type: "rebase-transcript" });
			continue;
		}
		if (e.keep.includes(i.id)) {
			settle(s, [i.id], { type: "reset-keep", from: kept.get(i.id)! });
			continue;
		}
		if (
			switches &&
			f?.tag === "history" &&
			!i.carriedCount &&
			(f.hold !== null || f.withdrawal !== null) &&
			left.file &&
			s.session.files[left.file]
		)
			settle(s, [i.id], { type: "session-park", session: left.id, file: left.file });
		else settle(s, [i.id], { type: "reset-drop" });
	}
	s.transcript = [...e.history];
	s.entryHistory = historyPath(s, e.history, prior);
	s.abortStranded = [];
	s.interruptWithdrawn = [];
	s.pendingWithhold = s.pendingWithhold.filter(id => e.history.includes(id));
	if (live && s.run) {
		s.run.detached = true;
		if (e.target !== undefined)
			s.run.handedBack = [...new Set([...(s.run.handedBack ?? []), ...handbackGroup(prior, e)])];
		for (const r of s.requests)
			if (r.runId === s.run.id && r.status === "started") r.transcriptGeneration = s.transcriptGeneration;
	} else s.run = null;
	if (e.kind === "dispose") {
		s.disposed = true;
		s.session.file = null;
	}
	s.providerHistory = projectEntries(s.entryHistory).provider;
}
export function checkSession(before: State, e: Event, after: State): string[] {
	if (e.type === "session-connection")
		return JSON.stringify(after.session) === JSON.stringify({ ...before.session, connected: e.connected })
			? []
			: ["S2"];
	if (e.type === "session-file") {
		const files = { ...before.session.files, [e.file]: e.exists };
		return JSON.stringify(after.session) ==
			JSON.stringify({
				...before.session,
				files,
				file: before.session.id === e.id ? e.file : before.session.file,
			}) && JSON.stringify(before.items) === JSON.stringify(after.items)
			? []
			: ["S2"];
	}
	if (e.type !== "transcript-reset") return [];
	if (e.rollback) {
		if (
			JSON.stringify(after.session) !== JSON.stringify(before.session) ||
			after.run ||
			after.nextTurnEpoch !== before.nextTurnEpoch ||
			after.transcriptGeneration !== before.transcriptGeneration
		)
			return ["S2"];
		for (const key of ["transcript", "entryHistory", "providerHistory"] as const)
			if (JSON.stringify(after[key]) !== JSON.stringify(before[key])) return ["S2"];
		for (const request of before.requests.filter(
			r =>
				r.status === "started" &&
				!(
					r.target === "side" &&
					before.sides.some(op => op.id === r.sideId && expectedSideReset(before, e, op) !== "cancel")
				),
		)) {
			const next = after.requests.find(r => r.id === request.id);
			if (!next || next.status !== "stopped" || !next.settled) return ["S2"];
		}
		for (const old of before.items) {
			if (publicationIds(e).includes(old.id)) continue;
			const next = after.items.find(i => i.id === old.id);
			if (
				!next ||
				next.entryGeneration !== old.entryGeneration ||
				next.deliveries !== old.deliveries ||
				next.carriedCount !== old.carriedCount
			)
				return ["S2"];
			const f = base(old.fate),
				g = base(next.fate);
			if (!f || f.tag === "history" || f.hold === null || old.deliveries || old.recorded) continue;
			const owned = old.fate.tag === "reserved" || ("runId" in f.custody && f.custody.runId === before.run?.id);
			if (!owned) {
				if (f.custody.type === "entered" && ["setup", "ready", "possibly-cancelled-setup"].includes(f.phase))
					continue;
				if (JSON.stringify(old.fate) !== JSON.stringify(next.fate)) return ["S2"];
				continue;
			}
			const discarded = (old.fate.tag === "reserved" ? old.fate.unaccepted : f.unaccepted) === "discard";
			if (discarded) {
				if (next.fate.tag !== "vanished") return ["S2"];
				continue;
			}
			const source =
				f.carry?.source ?? (f.origin ? { type: "queue", queue: f.origin.queue, order: f.origin.index } : null);
			if (source?.type === "queue") {
				if (
					!g ||
					g.tag === "history" ||
					g.hold !== f.hold ||
					g.custody.type !== "queue" ||
					g.custody.queue !== source.queue ||
					after.queues[source.queue].filter(id => id === old.id).length !== 1
				)
					return ["S2"];
			} else if (source?.type === "irc-held") {
				if (
					!g ||
					g.tag === "history" ||
					g.hold !== f.hold ||
					g.custody.type !== "irc-held" ||
					g.custody.lane !== source.lane
				)
					return ["S2"];
			} else if (!g || g.hold !== f.hold) return ["S2"];
		}
		return [];
	}
	const target =
			e.sessionId ??
			(e.kind === "new" || e.kind === "switch" ? `${e.kind}:${before.transcriptGeneration + 1}` : before.session.id),
		live = !!before.run && (e.kind === "branch" || e.kind === "navigate-tree");
	for (const i of before.items)
		if (resetPreserves(i, e)) {
			const n = after.items.find(x => x.id === i.id),
				f = base(i.fate);
			const expected =
				i.fate.tag === "reserved"
					? { ...i.fate, from: { ...f, transcript: after.transcriptGeneration } }
					: { ...f, transcript: after.transcriptGeneration };
			if (!n || !f || JSON.stringify(n.fate) !== JSON.stringify(expected)) return ["S2"];
		}
	if (after.nextTurnEpoch !== before.nextTurnEpoch + Number(!["navigate-tree", "dispose"].includes(e.kind)))
		return ["S2"];
	if (
		after.session.id !== target ||
		after.transcriptGeneration !== before.transcriptGeneration + 1 ||
		JSON.stringify(after.transcript) !== JSON.stringify(e.history)
	)
		return ["S2"];
	const handedBack =
		e.target !== undefined && live
			? [...new Set([...(before.run?.handedBack ?? []), ...handbackGroup(before, e)])]
			: before.run?.handedBack;
	if (live && JSON.stringify(after.run?.handedBack) !== JSON.stringify(handedBack)) return ["S2"];
	if (live)
		for (const r of before.requests.filter(r => r.status === "started" && r.runId === before.run!.id)) {
			const n = after.requests.find(n => n.id === r.id);
			if (JSON.stringify(n) !== JSON.stringify({ ...r, transcriptGeneration: after.transcriptGeneration }))
				return ["S2"];
			for (const id of [...r.ids, ...r.controls]) {
				const item = after.items.find(i => i.id === id);
				if (!item || item.fate.tag !== "reserved" || item.fate.request !== r.id) return ["S2"];
			}
		}
	if (
		live &&
		(after.run?.id !== before.run!.id ||
			after.run.pending !== before.run!.pending ||
			after.requests
				.filter(r => r.status === "started" && r.runId === before.run!.id)
				.some(r => r.transcriptGeneration !== after.transcriptGeneration))
	)
		return ["S2"];
	for (const old of before.items) {
		if (publicationIds(e).includes(old.id)) continue;
		const next = after.items.find(i => i.id === old.id);
		if (
			!next ||
			old.recordId !== next.recordId ||
			old.entryGeneration !== next.entryGeneration ||
			old.carriedCount !== next.carriedCount ||
			old.deliveries !== next.deliveries
		)
			return ["S2"];
		const f = base(old.fate),
			g = base(next.fate);
		if (f?.tag !== "history") continue;
		if (f.parked) {
			const gone =
				e.kind === "dispose" || ((e.kind === "new" || e.kind === "switch") && !after.session.files[f.parked.file]);
			if (
				gone
					? next.fate.tag !== "vanished"
					: e.history.includes(old.id) && f.parked.id === target
						? g?.tag !== "history" || !!g.parked
						: g?.tag !== "history" || JSON.stringify(g.parked) !== JSON.stringify(f.parked)
			)
				return ["S2"];
		} else if (
			(e.kind === "new" || e.kind === "switch") &&
			!e.history.includes(old.id) &&
			!old.carriedCount &&
			(f.hold !== null || f.withdrawal !== null) &&
			before.session.file &&
			after.session.files[before.session.file]
		) {
			if (
				g?.tag !== "history" ||
				g.parked?.id !== before.session.id ||
				g.parked.file !== before.session.file ||
				g.hold !== f.hold ||
				g.withdrawal !== f.withdrawal
			)
				return ["S2"];
		}
	}
	return [];
}
