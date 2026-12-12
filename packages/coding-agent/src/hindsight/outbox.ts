import * as path from "node:path";
import type { MemoryWriteScope } from "../memory-backend/global-scope";
import {
	cleanOutboxText,
	MemoryOutbox,
	type MemoryOutboxEvent,
	MemoryOutboxQueue,
	type MemoryOutboxQueueOptions,
	outboxEventId,
	type SnapshotReceipt,
	sendFailure,
} from "../memory-backend/outbox";
import { type HindsightClientApi, HindsightError } from "./client";

const BATCH_SIZE = 16;

export interface RetainInput {
	content: string;
	context?: string;
	scope?: MemoryWriteScope;
}

/**
 * A Hindsight outbox event (`<agentDir>/hindsight-outbox/<destination>/omp-retain-*.json`); its `id` is
 * also the server `document_id` unless `documentId` overrides it, so a resend replaces instead of
 * duplicating. A remaining-turn transcript records the `documentId` its direct send used, so a replay
 * after an aborted send overwrites that document instead of adding a second copy of the same turns.
 */
export interface OutboxEvent extends MemoryOutboxEvent {
	scope: MemoryWriteScope;
	tags: string[];
	timestamp: string;
	content: string;
	context: string;
	sessionId: string;
}

export interface RetainCall {
	sessionId: string;
	toolCallId: string;
	/** Context for items without their own. */
	context: string;
	/** Tags of project-scoped items; global items are retained untagged. */
	tags: string[] | undefined;
}

/**
 * A remaining-turn transcript persisted before its direct delivery. The event is keyed by
 * `(sessionId, documentId)`, independently of its content: one pending snapshot per document,
 * which a newer snapshot for the same document replaces.
 */
export interface TranscriptRetain {
	sessionId: string;
	/** Server document the direct attempt writes; a replay must replace this same document. */
	documentId: string;
	content: string;
	context: string;
	tags: string[];
	timestamp: Date | string;
}

export interface HindsightOutboxOptions {
	agentDir: string;
	apiUrl: string;
	bankId: string;
	client: HindsightClientApi;
	ensureBank: () => Promise<void>;
}

/** Tool-initiated retains for one bank; see {@link MemoryOutbox}. */
export function createHindsightOutbox(options: HindsightOutboxOptions): MemoryOutbox<OutboxEvent> {
	return new MemoryOutbox<OutboxEvent>({
		root: path.join(options.agentDir, "hindsight-outbox"),
		apiUrl: options.apiUrl,
		container: options.bankId,
		label: "Hindsight",
		batchSize: BATCH_SIZE,
		// Hindsight unions a request's item tags onto its document(s): one request per tag set, so
		// untagged global memories never share a request with project-tagged ones.
		groupKey: event => JSON.stringify(event.tags.toSorted()),
		prepare: options.ensureBank,
		isEvent: event =>
			(event.scope === "project" || event.scope === "global") &&
			Array.isArray(event.tags) &&
			event.tags.every(tag => typeof tag === "string") &&
			Number.isFinite(Date.parse(event.timestamp)) &&
			typeof event.content === "string" &&
			typeof event.context === "string" &&
			typeof event.sessionId === "string",
		send: async batch => {
			try {
				await options.client.retainBatch(
					options.bankId,
					batch.map(event => ({
						content: event.content,
						context: event.context,
						timestamp: new Date(event.timestamp),
						metadata: { session_id: event.sessionId },
						tags: event.tags.length > 0 ? event.tags : undefined,
						documentId: event.documentId ?? event.id,
						updateMode: "replace",
					})),
					{ async: true },
				);
				return "accepted";
			} catch (error) {
				return sendFailure(error, error instanceof HindsightError ? error.statusCode : undefined);
			}
		},
	});
}

/** One tool call's events, stripped of terminal controls, `apiToken`, and recognizable secrets. */
export function hindsightRetainEvents(call: RetainCall, items: RetainInput[], apiToken: string | null): OutboxEvent[] {
	if (!call.sessionId || !call.toolCallId) throw new Error("Hindsight retain requires a session and tool call id.");
	return items.map((item, index) => {
		const scope = item.scope ?? "project";
		const context = cleanOutboxText(item.context ?? call.context, apiToken);
		const content = cleanOutboxText(item.content, apiToken);
		return {
			version: 1,
			// Tool call ids are not guaranteed unique, so the persisted fields are part of the
			// identity: a reused id with new content is a new document, not a replacement.
			id: outboxEventId([call.sessionId, call.toolCallId, index, scope, context, content]),
			scope,
			tags: scope === "global" ? [] : (call.tags ?? []).map(tag => cleanOutboxText(tag, apiToken)),
			timestamp: new Date().toISOString(),
			content,
			context,
			sessionId: cleanOutboxText(call.sessionId, apiToken),
		};
	});
}

/**
 * Tool-initiated retains plus session-end transcript snapshots, which the session persists
 * before their direct send so a shutdown deadline can abort the send without losing the turns.
 */
export class HindsightRetainQueue extends MemoryOutboxQueue<OutboxEvent, RetainInput> {
	readonly #apiToken: () => string | null;

	constructor(options: MemoryOutboxQueueOptions<OutboxEvent, RetainInput>, apiToken: () => string | null) {
		super(options);
		this.#apiToken = apiToken;
	}

	/**
	 * Persists one remaining-turn transcript, replacing a pending snapshot of the same document:
	 * the newest snapshot supersedes a stale one, and a replay addresses the document the direct
	 * attempt wrote.
	 */
	async persistTranscript(retain: TranscriptRetain): Promise<SnapshotReceipt> {
		if (!retain.sessionId || !retain.documentId) {
			throw new Error("Hindsight transcript retain requires a session and document id.");
		}
		const apiToken = this.#apiToken();
		return this.persistSnapshot({
			version: 1,
			id: transcriptEventId(retain.sessionId, retain.documentId),
			// Never sanitized: it must stay byte-identical to the direct send's document_id, or a
			// replay would add a second document instead of replacing that one.
			documentId: retain.documentId,
			scope: "project",
			tags: retain.tags.map(tag => cleanOutboxText(tag, apiToken)),
			timestamp: typeof retain.timestamp === "string" ? retain.timestamp : retain.timestamp.toISOString(),
			content: cleanOutboxText(retain.content, apiToken),
			context: cleanOutboxText(retain.context, apiToken),
			sessionId: cleanOutboxText(retain.sessionId, apiToken),
		});
	}

	/**
	 * Removes the pending transcript snapshot of `(sessionId, documentId)` whatever it holds. A direct
	 * `full-session` send of the live transcript supersedes any snapshot of that document.
	 */
	discardDocument(sessionId: string, documentId: string): Promise<void> {
		return this.discardEvent(transcriptEventId(sessionId, documentId));
	}
}

function transcriptEventId(sessionId: string, documentId: string): string {
	return outboxEventId([sessionId, "transcript", documentId]);
}
