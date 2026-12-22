import { syncPersistence, type PersistenceOrder } from "./persistence-order";
import { syncChainRepair, checkChainRepair, type PendingChainRepair, type RedrawWindow } from "./chain-repair";
import { syncRequestMoves, checkRequestMoves, type RequestWrite } from "./request-moves";
import {
	syncAcceptanceRestoration,
	checkAcceptanceRestoration,
	acceptanceRestorationReason,
	type PendingRestoration,
} from "./acceptance-restoration";
import { pathCompaction, type SavedCompaction } from "./path-compaction";
import { syncLoopAssistant, checkLoopAssistant, type LoopAssistant } from "./loop-assistant";
import { rebuiltToolProjection, checkRebuiltTools, rebuildPath } from "./rebuilt-tools";
import { syncAutoContinue } from "./auto-continue";
import { syncNoStartRetry, type NoStartRetry } from "./no-start-retry";
import { syncBinding } from "./entry-binding";
import { movedInputReason, syncMovedInput } from "./moved-input";
import { syncChronology } from "./physical-chronology";
import { syncEmitted, type EmittedInput } from "./input-emitted";
import { syncAcceptedEmissions, checkAcceptedEmissions, type AcceptedEmission } from "./accepted-emission";
import { syncAppend, type AppendedEntry } from "./rewind-history";
import {
	canonicalRecord,
	journalReason,
	type JournalEntry,
	type SelectedEntry,
	type RecordHold,
} from "./journal-entries";
import { rebuildOmitted, rebuiltRecordReason, selectedSaveLeaf } from "./rebuild-records";
import { syncRefusalIdentity, type RefusalIdentity } from "./refusal-row";
import { classifierReason, syncClassifier, type RefusedResult } from "./classifier-results";
import {
	callEvidenceReason,
	isPendingSave,
	syncCallEvidence,
	boundSaves,
	type PendingSave,
	type FoldEvidence,
} from "./call-evidence";
import { restoredRecords, hasRestoration, type RestoredRecord } from "./record-restoration";
import { savedDescriptionReason, sideSavedProvenance, type SavedDescription } from "./saved-record";
import { retryAbsent, type RetryView } from "./retry-view";
import { savedOutput } from "./provider-records";
import { terminalOutputs } from "./terminal-records";
import { answeredRecords, plannedRecordSource, selectedRecordContext } from "./request-records";
import { providerOnlyMode } from "./provider-mode";
import type { State, Event } from "./refusal-hold-model";
import { syncUsage, type UsageEvidence } from "./usage-provenance";
export interface OutputRecord {
	id: string;
	request: string | null;
	runId: number;
	role: "assistant" | "toolResult" | "tool-context" | "custom";
	toolCalls?: string[];
	nonToolContent?: boolean;
	toolCall?: string;
	nonblankText?: boolean;
	outcome?: "aborted" | "error" | "length";
	text?: boolean;
	meaningful?: boolean;
	userInterrupted?: boolean;
	requestControls?: boolean;
	strippedEmpty?: boolean;
	recovery?: "recovered" | "superseded";
	refusal?: string;
	customType?: "interrupted-thinking";
	saved?: true;
}
export interface ConversationRecords {
	journal?: JournalEntry[];
	selectedEntries?: SelectedEntry[];
	recordHolds?: RecordHold[];
	records: OutputRecord[];
	selected: string[];
	runs: { id: number; chain: string[] }[];
	requests: { id: string; chain: string[] }[];
	customSaveEpoch?: number;
	outputEmissions?: { id: string; epoch: number; customEpoch: number }[];
	saveEpoch?: number;
	inputEmissions?: { id: string; request: string | null; epoch: number; runId: number; pending?: boolean }[];
	recordCommits?: { id: string; leaf: string | null; generation: number }[];
	summarized?: string[];
	compactions?: SavedCompaction[];
	payloadOmitted?: string[];
	retryViews?: RetryView[];
	restored?: RestoredRecord[];
	pendingSaves?: PendingSave[];
	folded?: FoldEvidence[];
	refusals?: RefusalIdentity[];
	closedCalls?: string[];
	entries?: AppendedEntry[];
	acceptedEmissions?: AcceptedEmission[];
	emittedInputs?: EmittedInput[];
	branchPath?: string[];
	chronologicalRecords?: string[];
	movedInputCommits?: { id: string; request: string }[];
	noStartRetry?: NoStartRetry;
	droppedAutoContinue?: string[];
	refusedResults?: RefusedResult[];
	rebuiltToolCalls?: { id: string; calls: string[] }[];
	rebuiltInFlightToolCallIds?: string[];
	loopAssistants?: LoopAssistant[];
	liveOnly?: { id: string; after: string | null }[];
	acceptanceRestorations?: PendingRestoration[];
	recordGeneration?: number;
	pendingTranscriptRedraw?: RedrawWindow | null;
	pendingChainRepairs?: PendingChainRepair[];
	historyMoves?: number;
	requestWrites?: RequestWrite[];
	movedInputMarks?: string[];
	persistence?: PersistenceOrder;
	usageEvidence?: UsageEvidence[];
}
export type ToolRecordEvent = {
	type: "tool-record";
	request: string;
	id: string;
	toolCall: string;
	nonblankText?: boolean;
	refused?: true;
};
export type RecordSavedEvent = {
	type: "record-saved";
	id: string;
	leaf: string | null;
	entry?: string;
	leafEntry?: string | null;
	record?: SavedDescription;
	call?: string;
	sideId?: string;
	movedInput?: boolean;
	acceptRequest?: string;
	endRequest?: string;
	deferred?: boolean;
	restoredFor?: string;
};
export function recordSavedReason(s: State, e: RecordSavedEvent): string | undefined {
	const selectedLeaf = selectedSaveLeaf(s, e);
	if (e.restoredFor) return acceptanceRestorationReason(s, e) ?? journalReason(s, e);
	if (e.movedInput) {
		const reason = movedInputReason(s, e);
		if (reason) return reason;
		return journalReason(s, e);
	}
	if (journalReason(s, e)) return journalReason(s, e);
	if (s.conversation.refusedResults?.some(r => r.id === e.id))
		return "Classifier results are not saved conversation records";
	if (e.call) {
		const reason = callEvidenceReason(s, e);
		if (reason || isPendingSave(s, e)) return reason;
	}
	if (e.record) return savedDescriptionReason(s, e);
	const output = s.conversation.records.find(o => o.id === e.id);
	if (output) {
		const emission = s.conversation.outputEmissions?.find(x => x.id === e.id);
		const emptyError = output.role === "assistant" && output.outcome === "error" && !output.meaningful;
		if (
			emission &&
			((!emptyError &&
				!hasRestoration(s, e.id) &&
				!s.conversation.pendingChainRepairs?.some(
					p => p.record === e.id && p.generation === (s.conversation.recordGeneration ?? 0),
				) &&
				emission.epoch !== (s.conversation.saveEpoch ?? 0)) ||
				(output.role === "custom" && emission.customEpoch !== (s.conversation.customSaveEpoch ?? 0)))
		)
			return "Selected conversation record path needs its exact input projection and known output records";
		const saved = s.conversation.selected.includes(e.id),
			at = s.conversation.selected.indexOf(e.id);
		const anchor = s.conversation.liveOnly?.find(o => o.id === e.id);
		const pendingChain = s.conversation.pendingChainRepairs?.find(
			p => p.record === e.id && p.generation === (s.conversation.recordGeneration ?? 0),
		);
		const chain = pendingChain ? s.conversation.runs.find(run => run.id === pendingChain.run)?.chain : undefined;
		const expected = saved
			? (s.conversation.selected[at - 1] ?? null)
			: chain?.includes(e.id)
				? (chain[chain.indexOf(e.id) - 1] ?? null)
				: anchor
					? anchor.after
					: (s.conversation.selected.at(-1) ?? null);
		if (
			(expected === null ? null : (s.items.find(i => i.id === expected)?.recordId ?? expected)) !== selectedLeaf ||
			(s.conversation.recordCommits?.some(c => c.id === e.id && c.generation === s.transcriptGeneration) &&
				!hasRestoration(s, e.id))
		)
			return "Selected conversation record path needs its exact input projection and known output records";
		return;
	}
	const input = s.items.find(i => i.recordId === e.id || i.id === e.id);
	const request =
		input &&
		s.requests.find(
			r =>
				r.target !== "side" &&
				r.ids.includes(input.id) &&
				(r.status === "accepted" || r.viewGeneration === s.transcriptGeneration),
		);
	const at = input ? s.conversation.selected.indexOf(input.id) : -1;
	const emission = input && s.conversation.inputEmissions?.find(e => e.id === input.id);
	const folded =
		!!input &&
		s.conversation.folded?.some(
			f => f.id === input.id && f.generation === s.transcriptGeneration && (!e.call || f.call === e.call),
		);
	const replayInput =
		s.session.connected === false &&
		s.abortBarrier?.runId !== null &&
		!!request &&
		request.runId === s.abortBarrier?.runId &&
		!input?.deliveries;
	const side = !!input && sideSavedProvenance(s, input.id);
	if (
		!input ||
		(!request && !emission && !side && !folded) ||
		(!input.recorded && !replayInput) ||
		(at < 0 && !replayInput) ||
		(!!(
			request &&
			s.conversation.inputEmissions?.length &&
			(!emission || emission.epoch !== (s.conversation.saveEpoch ?? 0))
		) &&
			!side &&
			!folded &&
			!replayInput &&
			!hasRestoration(s, input.id) &&
			!e.movedInput) ||
		(selectedLeaf !== null &&
			!s.conversation.selected
				.slice(0, at)
				.some(id => (s.items.find(i => i.id === id)?.recordId ?? id) === selectedLeaf)) ||
		(at < 0
			? (s.items.find(i => i.id === s.conversation.selected.at(-1))?.recordId ??
				s.conversation.selected.at(-1) ??
				null)
			: (s.items.find(i => i.id === s.conversation.selected[at - 1])?.recordId ??
				s.conversation.selected[at - 1] ??
				null)) !== selectedLeaf ||
		(s.conversation.recordCommits?.some(c => c.id === e.id && c.generation === s.transcriptGeneration) &&
			!hasRestoration(s, input.id) &&
			!e.movedInput)
	)
		return "Selected conversation record path needs its exact input projection and known output records";
}
export type ToolContextEvent = { type: "tool-context"; request: string; id: string };
export function toolContextReason(s: State, e: ToolContextEvent): string | undefined {
	const r = s.requests.find(r => r.id === e.request);
	if (
		!r ||
		r.target !== "run" ||
		r.status !== "accepted" ||
		s.run?.id !== r.runId ||
		s.run.refused ||
		r.refusalGeneration !== null ||
		s.items.some(i => i.id === e.id) ||
		s.conversation.records.some(o => o.id === e.id) ||
		!s.conversation.records.some(o => o.request === r.id && o.role === "toolResult")
	)
		return "Tool context needs its current run tool results and fresh record identity";
}
export type ChainPruneEvent = { type: "chain-prune"; cause: "rewind" | "turn-recovery" };
export function chainPruneReason(s: State): string | undefined {
	if (!s.run) return "Chain pruning needs its still-running owner";
}
export function summarizedRecordReason(s: State, e: Extract<Event, { type: "compact-history" }>): string | undefined {
	const selected = s.conversation.selected.filter(
		id => !s.conversation.summarized?.includes(id) && !retryAbsent(s, id),
	);
	const kept = e.recordKept?.[0] ?? e.kept.find(id => !providerOnlyMode(s.items.find(i => i.id === id)!));
	const boundary = kept ? selected.indexOf(kept) : selected.length;
	const expected = selected.slice(0, boundary),
		ids = e.recordSummarized ?? e.summarized.filter(id => !providerOnlyMode(s.items.find(i => i.id === id)!));
	if (
		boundary < 0 ||
		JSON.stringify(ids) !== JSON.stringify(expected) ||
		ids.filter(id => s.items.some(i => i.id === id)).join("\0") !==
			e.summarized.filter(id => !providerOnlyMode(s.items.find(i => i.id === id)!)).join("\0") ||
		(e.recordKept !== undefined && JSON.stringify(e.recordKept) !== JSON.stringify(selected.slice(boundary)))
	)
		return "Compaction record prefix needs its ordered observed input projection";
}
export const initialConversation = (): ConversationRecords => ({ records: [], selected: [], runs: [], requests: [] });
function leafTerminal(record: OutputRecord | undefined): record is OutputRecord {
	return record?.role === "assistant" && (record.outcome === "aborted" || record.outcome === "error");
}
export function conversationResetReason(s: State, e: Extract<Event, { type: "transcript-reset" }>): string | undefined {
	const rebuild = rebuiltRecordReason(s, e);
	if (rebuild) return rebuild;
	if (!e.recordHistory) return;
	if (
		new Set(e.recordHistory).size !== e.recordHistory.length ||
		e.recordHistory.some(id => !e.history.includes(id) && !s.conversation.records.some(o => o.id === id)) ||
		e.recordHistory.filter(id => s.items.some(i => i.id === id) || e.load?.some(x => x.id === id)).join("\0") !==
			e.history.join("\0")
	)
		return "Selected conversation record path needs its exact input projection and known output records";
	for (const id of e.recordHistory) {
		const record = s.conversation.records.find(o => o.id === id);
		if (record && !savedOutput(record)) return "Selected history cannot load a live-only output";
		const call =
			record?.role === "toolResult"
				? s.conversation.records.find(
						o =>
							o.request === record.request && o.role === "assistant" && o.toolCalls?.includes(record.toolCall!),
					)
				: undefined;
		const terminalLeaf = leafTerminal(record) || leafTerminal(call);
		const savedId = (value: string) =>
			s.items.find(i => i.id === (e.load?.find(x => x.id === value)?.from ?? value))?.recordId ?? value;
		const selected = (e.recordHistory ?? []).map(savedId);
		const chain = record?.request ? (s.conversation.requests.find(q => q.id === record.request)?.chain ?? []) : [];
		const ownIndex = chain.indexOf(id),
			predecessors = (ownIndex < 0 ? chain : chain.slice(0, ownIndex)).map(savedId);
		if (
			!terminalLeaf &&
			predecessors.some(
				previous =>
					previous !== savedId(id) &&
					!rebuildOmitted(s, previous) &&
					!s.conversation.summarized?.some(x => savedId(x) === previous) &&
					(!selected.includes(previous) || selected.indexOf(previous) >= selected.indexOf(savedId(id))),
			)
		)
			return "Selected output needs its preceding answered chain";
		if (record?.role === "tool-context") {
			const results = s.conversation.records.filter(o => o.request === record.request && o.role === "toolResult");
			if (
				results.some(
					o => !e.recordHistory!.includes(o.id) || e.recordHistory!.indexOf(o.id) >= e.recordHistory!.indexOf(id),
				)
			)
				return "Tool context needs its preceding tool result records";
		}
		const output = s.conversation.records.find(o => o.id === id && o.role === "toolResult");
		if (!output) continue;
		if (call && rebuildOmitted(s, call.id) && !e.recordHistory.includes(call.id)) continue;
		if (call) {
			const atOutput = s.conversation.records.indexOf(output);
			const earlier = s.conversation.records
				.slice(0, atOutput)
				.filter(o => o.role === "toolResult" && o.request === call.request && call.toolCalls?.includes(o.toolCall!))
				.map(o => o.id);
			const at = e.recordHistory.indexOf(call.id),
				group = [call.id, ...earlier, output.id];
			if (JSON.stringify(e.recordHistory.slice(at, at + group.length)) !== JSON.stringify(group))
				return "Selected tool result needs its preceding assistant call";
		}
		if (
			!call ||
			!e.recordHistory.includes(call.id) ||
			e.recordHistory.indexOf(call.id) >= e.recordHistory.indexOf(id)
		)
			return "Selected tool result needs its preceding assistant call";
	}
}
export function toolRecordReason(s: State, e: ToolRecordEvent): string | undefined {
	if (e.refused) return classifierReason(s, e);
	const r = s.requests.find(r => r.id === e.request);
	const call = s.conversation.records.find(
		o => o.request === e.request && o.role === "assistant" && o.toolCalls?.includes(e.toolCall),
	);
	if (leafTerminal(call)) {
		const earlier = s.conversation.records
			.filter(o => o.role === "toolResult" && o.request === call.request && call.toolCalls?.includes(o.toolCall!))
			.map(o => o.id);
		const group = [call.id, ...earlier];
		if (JSON.stringify(s.conversation.selected.slice(-group.length)) !== JSON.stringify(group))
			return "Tool record needs its accepted run assistant call and fresh result identity";
	}
	if (
		!r ||
		r.target !== "run" ||
		((!(s.run?.id === r.runId && !s.run.refused) || r.status !== "accepted") &&
			!s.conversation.records.some(o => o.request === r.id && o.role === "assistant" && o.outcome !== undefined)) ||
		r.refusalGeneration !== null ||
		s.items.some(i => i.id === e.id) ||
		s.conversation.records.some(o => o.id === e.id) ||
		!s.conversation.records.some(
			o => o.request === r.id && o.role === "assistant" && o.toolCalls?.includes(e.toolCall),
		) ||
		s.conversation.records.some(o => o.request === r.id && o.role === "toolResult" && o.toolCall === e.toolCall)
	)
		return "Tool record needs its accepted run assistant call and fresh result identity";
}
function runChain(s: State, id: number): string[] {
	let r = s.conversation.runs.find(r => r.id === id);
	if (!r) {
		r = { id, chain: [] };
		s.conversation.runs.push(r);
	}
	return r.chain;
}
export function appendOutput(s: State, o: OutputRecord, persist = true): void {
	s.conversation.records.push(o);
	(s.conversation.outputEmissions ??= []).push({
		id: o.id,
		epoch: s.conversation.saveEpoch ?? 0,
		customEpoch: s.conversation.customSaveEpoch ?? 0,
	});
	if (persist) s.conversation.selected.push(o.id);
	runChain(s, o.runId).push(o.id);
}
export function syncConversation(s: State, e: Event, before: State): void {
	const c = s.conversation;
	{
		const ids = restoredRecords(before, e);
		if (ids.length) (c.restored ??= []).push(...ids.map(id => ({ id, generation: s.transcriptGeneration })));
	}
	syncRefusalIdentity(s, e);
	syncLoopAssistant(s, e, before);
	if (e.type === "transcript-reset" && !e.rollback) c.customSaveEpoch = (c.customSaveEpoch ?? 0) + 1;
	if (e.type === "model-call-start" && e.target === "run")
		for (const emission of c.inputEmissions ?? [])
			if (emission.pending && emission.runId === before.run?.id) delete emission.pending;
	if (e.type === "abort-requested" || e.type === "run-end" || (e.type === "abort" && e.target !== "sides"))
		for (const emission of c.inputEmissions ?? [])
			if (emission.pending && emission.runId === before.run?.id) {
				emission.request = null;
				delete emission.pending;
			}
	if (e.type === "record-saved" && !isPendingSave(before, e)) {
		(c.recordCommits ??= []).push({ id: e.id, leaf: e.leaf, generation: s.transcriptGeneration });
		const output = c.records.find(o => o.id === e.id);
		if (output && !c.selected.includes(e.id)) {
			output.saved = true;
			if (!e.restoredFor) {
				const anchor = c.liveOnly?.find(o => o.id === e.id);
				c.selected.splice(
					anchor ? (anchor.after === null ? 0 : c.selected.indexOf(anchor.after) + 1) : c.selected.length,
					0,
					e.id,
				);
				c.liveOnly = c.liveOnly?.filter(o => o.id !== e.id);
			}
		}
	}
	syncCallEvidence(s, e, before);
	syncAppend(s, e);
	syncUsage(s, e, before);
	syncAcceptedEmissions(s, e);
	syncEmitted(s, e, before);
	syncBinding(s, e);
	syncChronology(s, e);
	syncMovedInput(s, e);
	syncAutoContinue(s, e);
	syncNoStartRetry(s, e, before);
	syncClassifier(s, e);
	if (e.type === "model-call-start") {
		const r = s.requests.find(r => r.id === e.id)!;
		if (r.target !== "side") c.requests.push({ id: r.id, chain: [] });
	}
	if (e.type === "take" || e.type === "live-accept") {
		const r = s.requests.find(r => r.id === e.request)!;
		if (r.target !== "side") {
			const chain = runChain(s, r.runId!);
			const next = answeredRecords(s, r);
			chain.splice(0, chain.length, ...next);
			const q = c.requests.find(q => q.id === r.id);
			if (q) q.chain = [...chain];
		}
	}
	if ((e.type === "tool-record" && !e.refused) || e.type === "tool-context") {
		const request = s.requests.find(r => r.id === e.request)!,
			chain = runChain(s, request.runId!),
			covered = new Set(s.conversation.summarized ?? []);
		const terminal =
			e.type === "tool-record" &&
			c.records.some(o => leafTerminal(o) && o.request === request.id && o.toolCalls?.includes(e.toolCall));
		const persist =
			terminal ||
			chain.every(
				id => c.selected.some(shown => canonicalRecord(s, shown) === canonicalRecord(s, id)) || covered.has(id),
			);
		appendOutput(
			s,
			{
				id: e.id,
				request: e.request,
				runId: s.requests.find(r => r.id === e.request)!.runId!,
				role: e.type === "tool-record" ? "toolResult" : "tool-context",
				...(e.type === "tool-record" ? { toolCall: e.toolCall } : {}),
				...(e.type === "tool-record" && e.nonblankText !== undefined ? { nonblankText: e.nonblankText } : {}),
			},
			persist,
		);
	}
	if (e.type === "transcript-reset" && !e.rollback) c.selected = [...(e.recordHistory ?? e.history)];
	else c.selected = c.selected.filter(id => s.transcript.includes(id) || c.records.some(o => o.id === id));
	for (const id of s.transcript) if (!c.selected.includes(id)) c.selected.push(id);
	for (const o of terminalOutputs(s, e)) {
		c.records.push(o);
		if (savedOutput(o)) c.selected.push(o.id);
		else (c.liveOnly ??= []).push({ id: o.id, after: selectedRecordContext(s).at(-1) ?? null });
		(c.outputEmissions ??= []).push({ id: o.id, epoch: c.saveEpoch ?? 0, customEpoch: c.customSaveEpoch ?? 0 });
	}
	if (e.type === "retry-recovered") c.records.find(o => o.id === e.record)!.recovery = e.status;
	if (e.type === "retry-scheduled") {
		c.retryViews = (c.retryViews ?? []).filter(view => view.record !== e.record);
		c.retryViews.push({
			record: e.record,
			preserveFailedTurn: e.preserveFailedTurn,
			state: e.preserveFailedTurn ? "present" : "pending",
		});
	}
	if (e.type === "wake-gate" && e.source === "retry") {
		const failed = [...c.selected]
			.reverse()
			.find(id => c.records.some(o => o.id === id && o.role === "assistant" && o.outcome !== undefined));
		if (failed) {
			c.retryViews = (c.retryViews ?? []).filter(v => v.record !== failed);
			c.retryViews.push({ record: failed, preserveFailedTurn: false, state: "pending" });
		}
	}
	if (
		(e.type === "model-call-start" && e.target !== "side") ||
		(e.type === "side-call" && !e.phase && e.recordContext)
	) {
		const actual = e.recordContext ?? (e.type === "model-call-start" ? e.context : []);
		const captured =
			e.type === "model-call-start"
				? plannedRecordSource(before, e.context)
				: [...c.selected, ...(c.liveOnly ?? []).map(output => output.id)].filter(
						id => !c.summarized?.includes(id) && !c.payloadOmitted?.includes(id),
					);
		for (const view of c.retryViews ?? [])
			if (view.state === "pending" && captured.includes(view.record) && !actual.includes(view.record))
				view.state = "absent";
	}
	if (
		(e.type === "transcript-reset" && !e.rollback && !["rewind", "dispose"].includes(e.kind)) ||
		e.type === "compact-history"
	)
		c.payloadOmitted = [
			...new Set([
				...(c.payloadOmitted ?? []),
				...c.records
					.filter(
						o =>
							!savedOutput(o) ||
							rebuildOmitted(
								before,
								o.id,
								rebuildPath(before, e),
								e.type === "transcript-reset" ? (e.inFlightToolCallIds ?? []) : [],
								false,
							),
					)
					.map(o => o.id),
			]),
		];
	if ((e.type === "transcript-reset" && !e.rollback) || e.type === "compact-history") {
		const tools = rebuiltToolProjection(before, e);
		if (tools) c.rebuiltToolCalls = tools;
		if (before.conversation.records.some(o => o.toolCalls?.length))
			c.rebuiltInFlightToolCallIds = e.type === "transcript-reset" ? [...(e.inFlightToolCallIds ?? [])] : [];
	}
	if ((e.type === "transcript-reset" && !e.rollback) || e.type === "compact-history") c.liveOnly = [];
	if (e.type === "compact-history") {
		const excluded = e.recordSummarized ?? e.summarized;
		(c.compactions ??= []).push({ summary: e.summary, recordSummarized: [...excluded] });
		c.summarized = [...new Set([...(c.summarized ?? []), ...excluded])];
		for (const r of c.runs) r.chain = r.chain.filter(id => !excluded.includes(id));
		for (const r of c.requests) r.chain = r.chain.filter(id => !excluded.includes(id));
		c.selected = c.selected.filter(id => !rebuildOmitted(before, id));
	}
	if (e.type === "transcript-reset" && !e.rollback && e.branchEntries) {
		const summarized = pathCompaction(before, e.branchEntries, e.load)?.recordSummarized;
		if (summarized || c.summarized) c.summarized = [...(summarized ?? [])];
	}
	if ((e.type === "transcript-reset" && !e.rollback) || e.type === "compact-history")
		c.retryViews = (c.retryViews ?? [])
			.filter(
				view =>
					c.selected.includes(view.record) &&
					!c.payloadOmitted?.includes(view.record) &&
					!c.summarized?.includes(view.record),
			)
			.map(view => ({ ...view, state: view.preserveFailedTurn ? "present" : "pending" }));
	if (e.type === "chain-prune" || (e.type === "transcript-reset" && !e.rollback && e.kind === "rewind")) {
		for (const r of c.runs) r.chain = r.chain.filter(id => c.selected.includes(id));
		for (const r of c.requests) r.chain = r.chain.filter(id => c.selected.includes(id));
	}
	syncAcceptanceRestoration(s, e, before);
	syncChainRepair(s, e, before);
	syncRequestMoves(s, e, before);
	syncPersistence(s, e, before);
}
export function checkConversation(before: State, e: Event, after: State): string[] {
	const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
	const b = before.conversation,
		a = after.conversation;
	if (checkAcceptedEmissions(before, e, after).length) return ["X2"];
	if (checkAcceptanceRestoration(before, e, after).length) return ["R5"];
	if (checkChainRepair(before, e, after).length) return ["R5"];
	if (checkRequestMoves(before, e, after).length) return ["R5"];
	if (checkRebuiltTools(before, e, after).length) return ["R5"];
	if (checkLoopAssistant(before, e, after).length) return ["K2"];
	const restored = restoredRecords(before, e);
	const expectedRestored = restored.length
		? [...(b.restored ?? []), ...restored.map(id => ({ id, generation: before.transcriptGeneration }))]
		: b.restored;
	if (!same(a.restored, expectedRestored)) return ["R5"];
	const commits =
		e.type === "record-saved" && !isPendingSave(before, e)
			? [...(b.recordCommits ?? []), { id: e.id, leaf: e.leaf, generation: before.transcriptGeneration }]
			: boundSaves(before, e).length
				? [
						...(b.recordCommits ?? []),
						...boundSaves(before, e).map(p => ({ id: p.id, leaf: p.leaf, generation: p.generation })),
					]
				: b.recordCommits;
	if (!same(a.recordCommits, commits) || (e.type === "record-saved" && recordSavedReason(before, e))) return ["R5"];
	const saveEpoch = e.type === "transcript-reset" && !e.rollback ? (b.saveEpoch ?? 0) + 1 : b.saveEpoch;
	if (!same(a.saveEpoch, saveEpoch)) return ["R5"];
	const customEpoch = e.type === "transcript-reset" && !e.rollback ? (b.customSaveEpoch ?? 0) + 1 : b.customSaveEpoch;
	if (!same(a.customSaveEpoch, customEpoch)) return ["R5"];
	const emittedId =
		e.type === "terminal-record" || e.type === "reply-record" || (e.type === "record-saved" && !!e.record)
			? e.type === "record-saved"
				? e.id
				: e.record!.id
			: (e.type === "tool-record" && !e.refused) || e.type === "tool-context"
				? e.id
				: null;
	const outputEmissions = emittedId
		? [...(b.outputEmissions ?? []), { id: emittedId, epoch: b.saveEpoch ?? 0, customEpoch: b.customSaveEpoch ?? 0 }]
		: b.outputEmissions;
	if (!same(a.outputEmissions, outputEmissions)) return ["R5"];
	let emissions = structuredClone(b.inputEmissions);
	if (e.type === "input-settled")
		for (const id of e.ids) {
			emissions ??= [];
			const origin = e.origins?.find(o => o.id === id)?.originRequest;
			const unobserved = origin === undefined;
			const detached = unobserved && before.abortBarrier?.runId === before.run!.id;
			const update = {
				id,
				request: origin ?? null,
				epoch: b.saveEpoch ?? 0,
				runId: before.run!.id,
				...(unobserved && !detached ? { pending: true } : {}),
			};
			const prior = emissions.find(x => x.id === id);
			if (prior) Object.assign(prior, update);
			else emissions.push(update);
		}
	if (e.type === "model-call-start" && e.target === "run")
		for (const emitted of emissions ?? [])
			if (emitted.pending && emitted.runId === before.run?.id) delete emitted.pending;
	if (e.type === "abort-requested" || e.type === "run-end" || (e.type === "abort" && e.target !== "sides"))
		for (const emitted of emissions ?? [])
			if (emitted.pending && emitted.runId === before.run?.id) {
				emitted.request = null;
				delete emitted.pending;
			}
	if (!same(a.inputEmissions, emissions)) return ["R5"];
	if (
		new Set(a.selected).size !== a.selected.length ||
		a.selected.some(id => !after.transcript.includes(id) && !a.records.some(o => o.id === id))
	)
		return ["R5"];
	if (a.selected.filter(id => after.items.some(i => i.id === id)).join("\0") !== after.transcript.join("\0"))
		return ["R5"];
	const output =
		e.type === "reply-record"
			? {
					id: e.record.id,
					request: e.request,
					runId: before.run?.id,
					role: "assistant",
					...(e.record.toolCalls ? { toolCalls: e.record.toolCalls } : {}),
					...(e.record.text === undefined ? {} : { text: e.record.text }),
					...(e.record.meaningful === undefined ? {} : { meaningful: e.record.meaningful }),
					...(e.record.nonToolContent === undefined ? {} : { nonToolContent: e.record.nonToolContent }),
				}
			: (e.type === "tool-record" && !e.refused) || e.type === "tool-context"
				? {
						id: e.id,
						request: e.request,
						runId: before.requests.find(r => r.id === e.request)?.runId,
						role: e.type === "tool-record" ? "toolResult" : "tool-context",
						...(e.type === "tool-record" ? { toolCall: e.toolCall } : {}),
						...(e.type === "tool-record" && e.nonblankText !== undefined ? { nonblankText: e.nonblankText } : {}),
					}
				: undefined;
	if (
		JSON.stringify(a.records) !==
		JSON.stringify([
			...b.records.map(o =>
				e.type === "retry-recovered" && o.id === e.record
					? { ...o, recovery: e.status }
					: e.type === "record-saved" && o.id === e.id && !b.selected.includes(e.id)
						? { ...o, saved: true }
						: o,
			),
			...(output ? [output] : []),
			...terminalOutputs(before, e),
		])
	)
		return ["R5"];
	if (e.type === "tool-record" && toolRecordReason(before, e)) return ["R5"];
	const summarized =
		e.type === "compact-history"
			? [...new Set([...(b.summarized ?? []), ...(e.recordSummarized ?? e.summarized)])]
			: e.type === "transcript-reset" &&
				  !e.rollback &&
				  e.branchEntries &&
				  (b.summarized || pathCompaction(before, e.branchEntries, e.load))
				? [...(pathCompaction(before, e.branchEntries, e.load)?.recordSummarized ?? [])]
				: b.summarized;
	if (!same(a.summarized, summarized)) return ["R5"];
	const compactions =
		e.type === "compact-history"
			? [
					...(b.compactions ?? []),
					{ summary: e.summary, recordSummarized: [...(e.recordSummarized ?? e.summarized)] },
				]
			: b.compactions;
	if (!same(a.compactions, compactions)) return ["R5"];
	const omitted =
		(e.type === "transcript-reset" && !e.rollback && !["rewind", "dispose"].includes(e.kind)) ||
		e.type === "compact-history"
			? [
					...new Set([
						...(b.payloadOmitted ?? []),
						...b.records
							.filter(
								o =>
									!savedOutput(o) ||
									rebuildOmitted(
										before,
										o.id,
										rebuildPath(before, e),
										e.type === "transcript-reset" ? (e.inFlightToolCallIds ?? []) : [],
										false,
									),
							)
							.map(o => o.id),
					]),
				]
			: b.payloadOmitted;
	if (!same(a.payloadOmitted, omitted)) return ["R5"];
	const rebuilt = (e.type === "transcript-reset" && !e.rollback) || e.type === "compact-history";
	const retryViews = rebuilt
		? (b.retryViews ?? [])
				.filter(
					view =>
						a.selected.includes(view.record) &&
						!omitted?.includes(view.record) &&
						!summarized?.includes(view.record),
				)
				.map(view => ({ ...view, state: view.preserveFailedTurn ? ("present" as const) : ("pending" as const) }))
		: structuredClone(b.retryViews);
	if (e.type === "wake-gate" && e.source === "retry") {
		const failed = [...b.selected]
			.reverse()
			.find(id => b.records.some(o => o.id === id && o.role === "assistant" && o.outcome !== undefined));
		if (failed) {
			const expected = [
				...(retryViews ?? []).filter(v => v.record !== failed),
				{ record: failed, preserveFailedTurn: false, state: "pending" },
			];
			return same(a.retryViews, expected) ? [] : ["R5"];
		}
	}
	if (e.type === "retry-scheduled") {
		const expected = [
			...(retryViews ?? []).filter(view => view.record !== e.record),
			{
				record: e.record,
				preserveFailedTurn: e.preserveFailedTurn,
				state: e.preserveFailedTurn ? "present" : "pending",
			},
		];
		if (!same(a.retryViews, expected)) return ["R5"];
	} else {
		if (
			(e.type === "model-call-start" && e.target !== "side") ||
			(e.type === "side-call" && !e.phase && e.recordContext)
		) {
			const actual = e.recordContext ?? (e.type === "model-call-start" ? e.context : []);
			const observable =
				e.type === "model-call-start"
					? plannedRecordSource(before, e.context)
					: [...before.conversation.selected, ...(before.conversation.liveOnly ?? []).map(o => o.id)].filter(
							id => !b.summarized?.includes(id) && !b.payloadOmitted?.includes(id),
						);
			for (const view of retryViews ?? [])
				if (view.state === "pending" && observable.includes(view.record) && !actual.includes(view.record))
					view.state = "absent";
		}
		if (!same(a.retryViews, retryViews)) return ["R5"];
	}
	const liveOnly = [...(rebuilt ? [] : (b.liveOnly ?? []))].filter(o => e.type !== "record-saved" || o.id !== e.id);
	const selectedBeforeTerminal = b.selected.filter(
		id => after.transcript.includes(id) || a.records.some(o => o.id === id),
	);
	for (const id of after.transcript) if (!selectedBeforeTerminal.includes(id)) selectedBeforeTerminal.push(id);
	for (const earlier of b.liveOnly ?? []) {
		const at = earlier.after === null ? -1 : selectedBeforeTerminal.indexOf(earlier.after);
		selectedBeforeTerminal.splice(at + 1, 0, earlier.id);
	}
	let terminalPrevious =
		selectedBeforeTerminal.filter(id => !summarized?.includes(id) && !retryAbsent(before, id)).at(-1) ?? null;
	for (const output of terminalOutputs(before, e)) {
		if (savedOutput(output)) terminalPrevious = output.id;
		else {
			liveOnly.push({ id: output.id, after: terminalPrevious });
			terminalPrevious = output.id;
		}
	}
	if ((b.liveOnly !== undefined || liveOnly.length || rebuilt) && !same(a.liveOnly, liveOnly)) return ["R5"];
	const expectedRuns = b.runs.map(r => ({ id: r.id, chain: [...r.chain] }));
	const chainFor = (id: number) => {
		let r = expectedRuns.find(r => r.id === id);
		if (!r) {
			r = { id, chain: [] };
			expectedRuns.push(r);
		}
		return r.chain;
	};
	const expectedRequests = b.requests.map(r => ({ id: r.id, chain: [...r.chain] }));
	if (e.type === "model-call-start") {
		const r = after.requests.find(r => r.id === e.id)!;
		if (r.target !== "side") expectedRequests.push({ id: r.id, chain: [] });
	}
	if (e.type === "take" || e.type === "live-accept") {
		const r = before.requests.find(r => r.id === e.request)!;
		if (e.type === "take" && r.target === "run" && r.status !== "accepted")
			for (const id of r.ids) {
				const next = after.items.find(i => i.id === id);
				if (
					!next ||
					(!providerOnlyMode(next) &&
						(!next.recorded || !after.transcript.includes(id) || !a.selected.includes(id)))
				)
					return ["R5"];
			}
		if (r.target !== "side") {
			const chain = chainFor(r.runId!);
			const accepted = before.requests
				.filter(q => q.runId === r.runId && q.target !== "side" && q.status === "accepted")
				.flatMap(q => q.ids);
			const owned = new Set([...chain, ...accepted, ...r.ids]);
			const ordered = (r.recordContext ?? r.context).filter(
				id =>
					!b.summarized?.includes(id) &&
					(before.items.some(i => i.id === id)
						? owned.has(id) && !providerOnlyMode(before.items.find(i => i.id === id)!)
						: b.records.some(o => o.id === id && o.runId === r.runId)),
			);
			chain.splice(0, chain.length, ...ordered);
			const q = expectedRequests.find(q => q.id === r.id);
			if (q) q.chain = [...chain];
		}
	}
	if (output) chainFor(output.runId!).push(output.id);
	if (e.type === "compact-history") {
		const excluded = e.recordSummarized ?? e.summarized;
		for (const r of expectedRuns) r.chain = r.chain.filter(id => !excluded.includes(id));
		for (const r of expectedRequests) r.chain = r.chain.filter(id => !excluded.includes(id));
	}
	if (e.type === "chain-prune" || (e.type === "transcript-reset" && !e.rollback && e.kind === "rewind")) {
		for (const r of expectedRuns) r.chain = r.chain.filter(id => a.selected.includes(id));
		for (const r of expectedRequests) r.chain = r.chain.filter(id => a.selected.includes(id));
	}
	if (!same(a.runs, expectedRuns) || !same(a.requests, expectedRequests)) return ["R5"];
	if (e.type !== "reply-record" && e.type !== "acceptance-restored" && e.type !== "chain-repaired") {
		const selected =
			e.type === "transcript-reset" && !e.rollback
				? [...(e.recordHistory ?? e.history)]
				: b.selected.filter(id => after.transcript.includes(id) || a.records.some(o => o.id === id));
		if (e.type === "driven-call-end" && before.disposal?.sealed && before.disposal.call === e.call)
			selected.splice(0);
		if (
			((e.type === "tool-record" && !e.refused) || e.type === "tool-context") &&
			((e.type === "tool-record" &&
				b.records.some(
					call =>
						call.role === "assistant" &&
						(call.outcome === "aborted" || call.outcome === "error") &&
						call.request === e.request &&
						call.toolCalls?.includes(e.toolCall),
				)) ||
				(b.runs.find(r => r.id === before.requests.find(q => q.id === e.request)?.runId)?.chain ?? []).every(
					id =>
						b.selected.some(shown => canonicalRecord(before, shown) === canonicalRecord(before, id)) ||
						b.summarized?.includes(id),
				))
		)
			selected.push(e.id);
		for (const id of after.transcript) if (!selected.includes(id)) selected.push(id);
		if (
			e.type === "record-saved" &&
			!e.restoredFor &&
			b.records.some(o => o.id === e.id) &&
			!selected.includes(e.id)
		) {
			const anchor = b.liveOnly?.find(o => o.id === e.id);
			selected.splice(
				anchor ? (anchor.after === null ? 0 : selected.indexOf(anchor.after) + 1) : selected.length,
				0,
				e.id,
			);
		}
		for (const o of terminalOutputs(before, e)) if (savedOutput(o)) selected.push(o.id);
		if (e.type === "compact-history")
			for (let n = selected.length - 1; n >= 0; n--) if (rebuildOmitted(before, selected[n])) selected.splice(n, 1);
		if (!same(a.selected, selected)) return ["R5"];
	}
	return [];
}
