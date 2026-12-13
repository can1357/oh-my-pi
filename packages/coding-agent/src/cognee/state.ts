import { logger, sanitizeText, truncate } from "@oh-my-pi/pi-utils";
import { type HindsightMessage, hasSubstantiveContent, stripMemoryTags } from "../hindsight/content";
import { extractMessages, retentionStart } from "../hindsight/transcript";
import type { MemoryWriteScope } from "../memory-backend/global-scope";
import { memoryNoticeErrorText } from "../memory-backend/messages";
import { findPersistedRecall, persistRecall } from "../memory-backend/recall-entry";
import { redactMemorySecrets } from "../memory-backend/redact";
import type { MemoryPromptPreparation } from "../memory-backend/types";
import recallPreamble from "../prompts/system/cognee-recall-preamble.md" with { type: "text" };
import type { AgentSession } from "../session/agent-session";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import { type CogneeClientApi, CogneeError, type CogneeQaEntry, type CogneeRememberFile } from "./client";
import type { CogneeConfig, CogneeDatasetScope } from "./config";
import { extractRecallContext, fitRecallContext } from "./recall-text";

export const COGNEE_NOTICE_SOURCE = "Cognee";

const MAX_QA_CHARS = 8000;
const MAX_RECALL_QUERY_CHARS = 2000;
const MAX_PENDING_ENTRIES = 200;
const DROPPED_ENTRY_STATUSES = new Set([400, 409, 413, 422]);

const kCogneeSessionState = Symbol("cognee.sessionState");

interface AgentSessionWithCogneeState extends AgentSession {
	[kCogneeSessionState]?: CogneeSessionState;
}

export interface CogneeParentMemory {
	readonly config: CogneeConfig;
	readonly scope: CogneeDatasetScope;
	readonly lastRecallSnippet: string | undefined;
}

export interface CogneeRetainItem {
	content: string;
	context?: string;
	scope?: MemoryWriteScope;
}

export interface CogneeContextBlock {
	datasetName: string;
	text: string;
}

export interface CogneeSessionStateOptions {
	session: AgentSession;
	sessionId: string;
	config: CogneeConfig;
	scope: CogneeDatasetScope;
	client: CogneeClientApi;
	alias?: { lastRecallSnippet: string | undefined };
}

interface ConversationTurn {
	question: string;
	answer: string;
	promptTime?: string;
	time?: string;
}

interface QueuedEntry {
	datasetName: string;
	sessionId: string;
	entry: CogneeQaEntry;
}

export function getCogneeSessionState(session: AgentSessionHandle | undefined): CogneeSessionState | undefined {
	if (!session) return undefined;
	const state: CogneeSessionState | undefined = Reflect.get(session, kCogneeSessionState);
	return state;
}

export function setCogneeSessionState(
	session: AgentSession,
	state: CogneeSessionState | undefined,
): CogneeSessionState | undefined {
	const typed = session as AgentSessionWithCogneeState;
	const previous = typed[kCogneeSessionState];
	if (state) typed[kCogneeSessionState] = state;
	else delete typed[kCogneeSessionState];
	return previous;
}

export function formatCogneeContext(blocks: readonly CogneeContextBlock[]): string {
	if (blocks.length === 0) return "";
	if (blocks.length === 1) return blocks[0].text;
	return blocks.map(block => `Dataset ${block.datasetName}:\n${block.text}`).join("\n\n");
}

function groupTurns(messages: HindsightMessage[]): ConversationTurn[] {
	const turns: ConversationTurn[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			turns.push({ question: message.content, answer: "", promptTime: message.timestamp });
		} else if (message.role === "assistant" && turns.length > 0) {
			const current = turns[turns.length - 1]!;
			current.answer = current.answer ? `${current.answer}\n\n${message.content}` : message.content;
			if (message.timestamp !== undefined) current.time = message.timestamp;
		}
	}
	return turns;
}

function cleanQaText(value: string): string {
	return truncate(redactMemorySecrets(sanitizeText(stripMemoryTags(value))).trim(), MAX_QA_CHARS);
}

function toIsoTimestamp(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

export class CogneeSessionState {
	readonly session: AgentSession;
	readonly config: CogneeConfig;
	readonly scope: CogneeDatasetScope;
	readonly client: CogneeClientApi;
	readonly isAlias: boolean;

	sessionId: string;
	lastRecallSnippet: string | undefined;
	hasRecalledForFirstTurn: boolean;

	#generation = 0;
	#capturedTurns = 0;
	#capturedTailChars = 0;
	#pendingQueue: QueuedEntry[] = [];
	#overflowWarned = false;
	#captureFailureStreak = false;
	#ensuredDatasets = new Set<string>();
	#sessionsWithEntries = new Set<string>();
	#unimprovedSessions = new Set<string>();
	#workChain: Promise<void> = Promise.resolve();
	#unsubscribe: (() => void) | undefined;

	constructor(options: CogneeSessionStateOptions) {
		this.session = options.session;
		this.sessionId = options.sessionId;
		this.config = options.config;
		this.scope = options.scope;
		this.client = options.client;
		this.isAlias = options.alias !== undefined;
		this.hasRecalledForFirstTurn = this.isAlias;
		this.lastRecallSnippet = options.alias?.lastRecallSnippet;
		this.#setCaptureBaseline();
	}

	get cogneeSessionId(): string {
		return `omp_${this.scope.datasetName}_${this.sessionId}`;
	}

	get pendingEntries(): number {
		return this.#pendingQueue.length;
	}

	attachSessionListeners(): void {
		this.#unsubscribe?.();
		this.#unsubscribe = this.session.subscribe(event => {
			if (event.type === "agent_end" || (event.type === "agent_pause" && event.yielded)) {
				this.captureNow();
				void this.flushCaptured();
			}
		});
	}

	dispose(): void {
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		this.#generation++;
	}

	captureNow(): void {
		this.#collect();
	}

	async flushCaptured(signal?: AbortSignal): Promise<void> {
		return this.#enqueueWork(async () => {
			while (this.#pendingQueue.length > 0) {
				if (signal?.aborted) return;
				const item = this.#pendingQueue[0]!;
				try {
					if (!this.#ensuredDatasets.has(item.datasetName)) {
						await this.client.ensureDataset(item.datasetName, { signal });
						this.#ensuredDatasets.add(item.datasetName);
					}
					await this.client.rememberEntry(
						{ datasetName: item.datasetName, sessionId: item.sessionId, entry: item.entry },
						{ signal },
					);
					this.#pendingQueue.shift();
					if (this.#pendingQueue.length < MAX_PENDING_ENTRIES) this.#overflowWarned = false;
					this.#sessionsWithEntries.add(item.sessionId);
					this.#unimprovedSessions.add(item.sessionId);
					this.#captureFailureStreak = false;
				} catch (err) {
					if (signal?.aborted) return;
					if (err instanceof CogneeError && err.statusCode !== undefined) {
						if (DROPPED_ENTRY_STATUSES.has(err.statusCode)) {
							this.#pendingQueue.shift();
							if (this.#pendingQueue.length < MAX_PENDING_ENTRIES) this.#overflowWarned = false;
							logger.warn("Cognee: dropping permanently rejected capture entry", {
								datasetName: item.datasetName,
								sessionId: item.sessionId,
								statusCode: err.statusCode,
								error: err.message,
							});
							continue;
						}
						if (err.statusCode === 404) {
							this.#ensuredDatasets.delete(item.datasetName);
						}
					}
					const msg = err instanceof Error ? err.message : String(err);
					logger.warn("Cognee: capture flush failed", {
						datasetName: item.datasetName,
						sessionId: item.sessionId,
						error: msg,
					});
					if (!this.#captureFailureStreak) {
						this.#captureFailureStreak = true;
						this.session.emitNotice(
							"warning",
							`Cognee capture failed: ${memoryNoticeErrorText(msg)}. Unsent turns are retried after the next turn.`,
							COGNEE_NOTICE_SOURCE,
						);
					}
					return;
				}
			}
		});
	}

	async improveSession(options?: { force?: boolean; signal?: AbortSignal }): Promise<boolean> {
		return this.#enqueueWork(async () => {
			const id = this.cogneeSessionId;
			if (!options?.force && !this.#unimprovedSessions.has(id)) return false;
			await this.client.improve(
				{
					datasetName: this.scope.datasetName,
					sessionIds: this.#sessionsWithEntries.has(id) ? [id] : undefined,
				},
				{ signal: options?.signal },
			);
			this.#unimprovedSessions.delete(id);
			return true;
		});
	}

	setSessionId(sid: string): void {
		if (sid === this.sessionId) return;
		const oldId = this.cogneeSessionId;
		this.sessionId = sid;
		this.#generation++;
		if (!this.isAlias && this.config.improveOnSessionEnd) {
			void this.#enqueueWork(async () => {
				if (!this.#unimprovedSessions.has(oldId)) return;
				try {
					await this.client.improve({ datasetName: this.scope.datasetName, sessionIds: [oldId] });
					this.#unimprovedSessions.delete(oldId);
				} catch (err) {
					logger.warn("Cognee: improve on session switch failed", {
						datasetName: this.scope.datasetName,
						sessionId: oldId,
						error: String(err),
					});
				}
			});
		}
	}

	resetConversationTracking(): void {
		this.#generation++;
		this.hasRecalledForFirstTurn = false;
		this.lastRecallSnippet = undefined;
		this.#setCaptureBaseline();
	}

	clearRecallCache(): void {
		this.#generation++;
		this.lastRecallSnippet = undefined;
		this.hasRecalledForFirstTurn = true;
	}

	async recallContext(
		query: string,
		options?: { signal?: AbortSignal; timeoutMs?: number; limit?: number },
	): Promise<CogneeContextBlock[]> {
		const responses = await Promise.all(
			this.scope.recallDatasetNames.map(async dataset => {
				const items = await this.client.recall(
					{
						query,
						dataset,
						searchType: this.config.searchType,
						topK: options?.limit ?? this.config.topK,
						onlyContext: true,
					},
					{ signal: options?.signal, timeoutMs: options?.timeoutMs },
				);
				return { dataset, items };
			}),
		);

		const blocks: CogneeContextBlock[] = [];
		let remaining = this.config.recallMaxChars;
		for (const { dataset, items } of responses) {
			if (remaining < 1) break;
			const extracted: string[] = [];
			for (const item of items) {
				if (item.source !== "graph") continue;
				const text = extractRecallContext(item.text, query);
				if (hasSubstantiveContent(text)) extracted.push(text);
			}
			if (extracted.length === 0) continue;
			const fitted = fitRecallContext(extracted.join("\n---\n"), remaining);
			if (!hasSubstantiveContent(fitted)) continue;
			blocks.push({ datasetName: dataset, text: fitted });
			remaining -= fitted.length;
		}
		return blocks;
	}

	async beforeAgentStartPrompt(
		promptText: string,
		signal?: AbortSignal,
	): Promise<MemoryPromptPreparation | undefined> {
		if (!this.config.autoRecall || this.hasRecalledForFirstTurn) return undefined;
		const trimmed = promptText.trim();
		if (!trimmed) return undefined;

		const generation = ++this.#generation;
		const scopeKey = this.#recallScope();
		const persisted = findPersistedRecall(this.session.sessionManager, scopeKey);
		if (persisted !== undefined) {
			return {
				context: persisted.text || undefined,
				commit: () => this.#commit(generation, persisted.text, false),
			};
		}

		const query = truncate(trimmed, MAX_RECALL_QUERY_CHARS);
		let blocks: CogneeContextBlock[];
		try {
			blocks = await this.recallContext(query, { signal });
		} catch (err) {
			if (signal?.aborted) return undefined;
			const msg = err instanceof Error ? err.message : String(err);
			logger.warn("Cognee: first-turn recall failed", { error: msg });
			if (this.#generation === generation) {
				this.session.emitNotice(
					"warning",
					`Memory recall failed: ${memoryNoticeErrorText(msg)}`,
					COGNEE_NOTICE_SOURCE,
				);
			}
			return { context: undefined, commit: () => this.#commit(generation, "", false) };
		}

		if (signal?.aborted) return undefined;
		const block = blocks.length === 0 ? "" : this.#formatMemoriesBlock(blocks);
		return {
			context: block || undefined,
			commit: () => this.#commit(generation, block, true),
		};
	}

	async recallForCompaction(query: string, signal?: AbortSignal): Promise<string | undefined> {
		const trimmed = query.trim();
		if (!trimmed) return undefined;
		try {
			const blocks = await this.recallContext(truncate(trimmed, MAX_RECALL_QUERY_CHARS), { signal });
			return blocks.length === 0 ? undefined : this.#formatMemoriesBlock(blocks);
		} catch (err) {
			logger.warn("Cognee: compaction recall failed", { error: String(err) });
			return undefined;
		}
	}

	async reflect(question: string, signal?: AbortSignal): Promise<string> {
		const responses = await Promise.all(
			this.scope.recallDatasetNames.map(async dataset => {
				const items = await this.client.recall(
					{
						query: question,
						dataset,
						topK: this.config.topK,
						onlyContext: false,
					},
					{ signal, timeoutMs: this.config.reflectTimeoutMs },
				);
				return { dataset, items };
			}),
		);

		const blocks: CogneeContextBlock[] = [];
		for (const { dataset, items } of responses) {
			const answers: string[] = [];
			for (const item of items) {
				if (item.source !== "graph") continue;
				const text = item.text.trim();
				if (hasSubstantiveContent(text)) answers.push(text);
			}
			if (answers.length > 0) {
				blocks.push({ datasetName: dataset, text: answers.join("\n\n") });
			}
		}
		return formatCogneeContext(blocks);
	}

	isGlobalRetainAvailable(): boolean {
		return this.scope.globalDatasetName !== undefined;
	}

	assertGlobalRetainAvailable(): void {
		if (!this.isGlobalRetainAvailable()) {
			throw new Error("Cognee global scope requires global or per-project-tagged scoping (cognee.scoping).");
		}
	}

	async retain(
		items: readonly CogneeRetainItem[],
		source: "retain" | "learn" | "save",
		signal?: AbortSignal,
	): Promise<{ count: number; datasetNames: string[] }> {
		if (items.some(item => item.scope === "global")) {
			this.assertGlobalRetainAvailable();
		}

		const groups = new Map<string, CogneeRememberFile[]>();
		let totalFiles = 0;
		for (const item of items) {
			const combined = item.context ? `${item.content}\n\nContext: ${item.context}` : item.content;
			const text = redactMemorySecrets(sanitizeText(stripMemoryTags(combined))).trim();
			if (!hasSubstantiveContent(text)) continue;

			const targetDataset =
				item.scope === "global" && this.scope.globalDatasetName !== undefined
					? this.scope.globalDatasetName
					: this.scope.datasetName;
			const name = `omp-${source}-${Bun.hash(text).toString(16)}.txt`;
			const bucket = groups.get(targetDataset);
			if (bucket) bucket.push({ name, text });
			else groups.set(targetDataset, [{ name, text }]);
			totalFiles++;
		}

		if (totalFiles === 0) {
			throw new Error("Nothing to retain: every item was empty after redaction.");
		}

		let storedCount = 0;
		const datasetNames: string[] = [];
		for (const [datasetName, files] of groups) {
			try {
				await this.client.remember({ datasetName, files }, { signal });
				storedCount += files.length;
				datasetNames.push(datasetName);
			} catch (err) {
				const reason = err instanceof Error ? err.message : String(err);
				const partial =
					storedCount > 0 ? ` Already queued: ${storedCount} item(s) in ${datasetNames.join(", ")}.` : "";
				throw new Error(
					`Cognee did not store ${files.length} item(s) for dataset ${datasetName}: ${reason}.${partial}`,
					{
						cause: err,
					},
				);
			}
		}

		return { count: storedCount, datasetNames };
	}

	async close(options: { capture: boolean; improve: boolean; signal?: AbortSignal }): Promise<void> {
		this.dispose();
		if (this.isAlias) return;
		if (options.capture) this.captureNow();
		await this.flushCaptured(options.signal);
		if (options.improve && this.config.improveOnSessionEnd) {
			await this.#enqueueWork(async () => {
				for (const id of this.#unimprovedSessions) {
					if (options.signal?.aborted) return;
					try {
						await this.client.improve(
							{ datasetName: this.scope.datasetName, sessionIds: [id] },
							{ signal: options.signal },
						);
						this.#unimprovedSessions.delete(id);
					} catch (err) {
						if (options.signal?.aborted) return;
						logger.warn("Cognee: improve on session close failed", {
							datasetName: this.scope.datasetName,
							sessionId: id,
							error: String(err),
						});
					}
				}
			});
		}
	}

	toParentMemory(): CogneeParentMemory {
		return {
			config: { ...this.config },
			scope: {
				datasetName: this.scope.datasetName,
				globalDatasetName: this.scope.globalDatasetName,
				recallDatasetNames: [...this.scope.recallDatasetNames],
			},
			lastRecallSnippet: this.lastRecallSnippet,
		};
	}

	#currentTurns(): ConversationTurn[] {
		const manager = this.session.sessionManager;
		const entries = manager.getEntries();
		const messages = extractMessages(entries, retentionStart(entries, manager.getHeader?.()));
		return groupTurns(messages);
	}

	#setCaptureBaseline(): void {
		const turns = this.#currentTurns();
		this.#capturedTurns = turns.length;
		this.#capturedTailChars = turns.length > 0 ? turns[turns.length - 1]!.answer.length : 0;
	}

	#collect(): void {
		if (this.isAlias || !this.config.autoCapture) return;
		const turns = this.#currentTurns();
		if (turns.length < this.#capturedTurns) {
			this.#capturedTurns = turns.length;
			this.#capturedTailChars = turns.length > 0 ? turns[turns.length - 1]!.answer.length : 0;
			return;
		}

		const payloads: ConversationTurn[] = [];
		if (this.#capturedTurns > 0) {
			const prevTail = turns[this.#capturedTurns - 1]!;
			if (prevTail.answer.length > this.#capturedTailChars) {
				payloads.push({
					question: prevTail.question,
					answer: prevTail.answer.slice(this.#capturedTailChars),
					promptTime: prevTail.promptTime,
					time: prevTail.time,
				});
			}
		}
		for (let i = this.#capturedTurns; i < turns.length; i++) {
			payloads.push(turns[i]!);
		}

		this.#capturedTurns = turns.length;
		this.#capturedTailChars = turns.length > 0 ? turns[turns.length - 1]!.answer.length : 0;

		const datasetName = this.scope.datasetName;
		const sessionId = this.cogneeSessionId;
		for (const payload of payloads) {
			const question = cleanQaText(payload.question);
			const answer = cleanQaText(payload.answer);
			if (!hasSubstantiveContent(question) || !hasSubstantiveContent(answer)) continue;

			const entry: CogneeQaEntry = {
				type: "qa",
				question,
				answer,
				context: "",
			};
			const promptTime = toIsoTimestamp(payload.promptTime);
			if (promptTime !== undefined) entry.prompt_time = promptTime;
			const time = toIsoTimestamp(payload.time);
			if (time !== undefined) entry.time = time;

			if (this.#pendingQueue.length >= MAX_PENDING_ENTRIES) {
				this.#pendingQueue.shift();
				if (!this.#overflowWarned) {
					this.#overflowWarned = true;
					logger.warn("Cognee: capture queue overflow; dropping oldest unsent turn(s)", {
						datasetName,
						maxPendingEntries: MAX_PENDING_ENTRIES,
					});
				}
			}
			this.#pendingQueue.push({ datasetName, sessionId, entry });
		}
	}

	#enqueueWork<T>(task: () => Promise<T>): Promise<T> {
		const next = this.#workChain.then(task);
		this.#workChain = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	#recallScope(): string {
		return JSON.stringify([
			"cognee",
			this.config.apiUrl,
			Bun.hash(this.config.apiKey ?? "").toString(16),
			this.scope.recallDatasetNames,
		]);
	}

	#formatMemoriesBlock(blocks: readonly CogneeContextBlock[]): string {
		return `<memories>\n${recallPreamble.trim()}\n\n${formatCogneeContext(blocks)}\n</memories>`;
	}

	#commit(generation: number, text: string, persist: boolean): boolean {
		if (this.#generation !== generation) return false;
		this.hasRecalledForFirstTurn = true;
		this.lastRecallSnippet = text || undefined;
		if (persist) persistRecall(this.session.sessionManager, this.#recallScope(), { text, memories: [] });
		return true;
	}
}
