/**
 * The harness of the Hindsight append retain tests: a fake bank that stores each retain under its
 * document id as Hindsight 1.2.0 does (replace or append, async operations and their replays, the
 * bank config, recall source facts) and can hold, refuse or lose a call; one omp process's
 * Hindsight state over a session manager; the test clock; and the session helpers. A test file
 * calls {@link cleanUp} after each test. The harness builds its config through settings and names
 * session entry types by their string values, so a test on a tree without the append mode fails
 * on an assertion, never on a load error.
 */
import { expect, setSystemTime, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { lookup as lookupSetting } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	BankProfileResponse,
	CreateBankOptions,
	HindsightBankConfig,
	HindsightOperationStatus,
	RecallOptions,
	RecallResponse,
	RecallResult,
	RetainEntity,
	RetainOptions,
	RetainResponse,
	UpdateMode,
} from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { HindsightApi, HindsightError } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { type HindsightConfig, loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isEnoent, TempDir } from "@oh-my-pi/pi-utils";
import bankConfigFixture from "./fixtures/hindsight-1.2.0/bank_config.json";
import bankConfigNoTextFixture from "./fixtures/hindsight-1.2.0/bank_config_no_text.json";
import bankConfigUnknownFixture from "./fixtures/hindsight-1.2.0/bank_config_unknown.json";
import bankCreateAlphaFixture from "./fixtures/hindsight-1.2.0/bank_create_alpha.json";
import operationDoneFixture from "./fixtures/hindsight-1.2.0/operation_done.json";
import operationNotFoundFixture from "./fixtures/hindsight-1.2.0/operation_not_found.json";
import operationPendingFixture from "./fixtures/hindsight-1.2.0/operation_pending.json";
import recallSourceFactsFixture from "./fixtures/hindsight-1.2.0/recall_source_facts.json";
import recallSourceFactsTruncatedFixture from "./fixtures/hindsight-1.2.0/recall_source_facts_truncated.json";
import retainAppendNoText400Fixture from "./fixtures/hindsight-1.2.0/retain_append_no_text_400.json";
import retainAsyncAnswerFixture from "./fixtures/hindsight-1.2.0/retain_async_answer.json";
import retainConflictOtherBankFixture from "./fixtures/hindsight-1.2.0/retain_conflict_other_bank.json";
import retainReplaySameFixture from "./fixtures/hindsight-1.2.0/retain_replay_same.json";

export const makeConfig = (overrides: Partial<HindsightConfig> = {}): HindsightConfig => ({
	hindsightApiUrl: "http://localhost:8888",
	hindsightApiToken: null,
	bankId: null,
	bankIdPrefix: "",
	scoping: "global",
	globalScope: false,
	bankMission: "",
	retainMission: null,
	autoRecall: false,
	autoRetain: true,
	retainMode: "last-turn",
	retainEveryNTurns: 1,
	retainOverlapTurns: 0,
	retainContext: "omp",
	conversationTags: [],
	recallBudget: "mid",
	recallMaxTokens: 1024,
	recallTypes: [],
	recallContextTurns: 1,
	recallMaxQueryChars: 800,
	recallPromptPreamble: "preamble",
	debug: false,
	requestTimeoutMs: 30_000,
	reflectTimeoutMs: 30_000,
	recallTimeoutMs: 30_000,
	retainTimeoutMs: 30_000,
	mentalModelsEnabled: false,
	mentalModelAutoSeed: false,
	mentalModelMaxRenderChars: 16_000,
	...overrides,
});

/** Isolated settings configured for append mode; a setting or a value the registry does not accept is left out, so the config takes its default. */
export function appendSettings(overrides: Readonly<Record<string, unknown>> = {}): Settings {
	const requested: Record<string, unknown> = {
		"memory.backend": "hindsight",
		"hindsight.apiUrl": "http://localhost:8888",
		"hindsight.scoping": "global",
		"hindsight.autoRecall": false,
		"hindsight.autoRetain": true,
		"hindsight.retainMode": "append",
		"hindsight.retainEveryNTurns": 1,
		"hindsight.retainOverlapTurns": 0,
		"hindsight.retainContext": "omp",
		"hindsight.recallBudget": "mid",
		"hindsight.recallMaxTokens": 1024,
		"hindsight.recallTypes": [],
		"hindsight.recallContextTurns": 1,
		"hindsight.recallMaxQueryChars": 800,
		"hindsight.mentalModelsEnabled": false,
		"hindsight.mentalModelAutoSeed": false,
		...overrides,
	};
	// Settings.isolated throws on a key the registry does not know: leave out each key or value
	// the registry does not accept, so loadHindsightConfig falls back to its default (e.g.
	// full-session) and a test on a tree whose registry lacks the setting fails on an assertion.
	const accepted: Record<string, unknown> = {};
	for (const [id, value] of Object.entries(requested)) {
		const setting = lookupSetting(id);
		if (!setting || !setting.accepts(value)) continue;
		accepted[id] = value;
	}
	return Settings.isolated(accepted);
}

/** Resolved Hindsight config loaded through {@link loadHindsightConfig} and {@link Settings.isolated}. */
export function appendConfig(overrides: Readonly<Record<string, unknown>> = {}): HindsightConfig {
	return loadHindsightConfig(appendSettings(overrides));
}

/** The custom entry a `last-turn` retain appends after the bank answers. */
export const RETAIN_MARKER = "hindsight_retain";
/** The custom entry a `last-turn` retain appends before it sends: the window it is about to send. */
export const RETAIN_PENDING = "hindsight_retain_pending";
/** The custom entry an append-mode retain appends after the bank answers. */
export const APPEND_MARKER = "hindsight_append";

/** Matches a UUID string (any version/variant). */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Matches an append-mode document id: `<header id>-a-<32 hex>`. */
export const APPEND_DOC_ID_RE = /^(.+)-a-([0-9a-f]{32})$/;
/** The instant each test of a block with the controlled clock starts at. */
const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);

export function startClock(): void {
	setSystemTime(new Date(T0));
}

export function stopClock(): void {
	setSystemTime();
}

/**
 * One second on, before each call that can start a retain, so each send reads its own
 * millisecond: a document id built from the clock alone would otherwise repeat in a test.
 */
function tick(): void {
	setSystemTime(new Date(Date.now() + 1000));
}

/** One `retain` call as the bank received it. */
export interface BankRequest {
	seq: number;
	bankId: string;
	documentId?: string;
	content: string;
	context?: string;
	timestamp?: Date | string;
	updateMode?: UpdateMode;
	operationId?: string;
	async?: boolean;
	tags?: string[];
	metadata?: Record<string, string>;
	entities?: RetainEntity[];
}

/** One `recall` call as the bank received it. */
export interface BankRecallRequest {
	seq: number;
	bankId: string;
	query: string;
	include?: RecallOptions["include"];
}

/** State of a tracked async operation in {@link FakeBank}. */
type BankOperationState = "pending" | "processing" | "completed" | "failed" | "cancelled";

/** One logged `getOperation` call. */
export interface BankOperationRead {
	seq: number;
	bankId: string;
	operationId: string;
	status: BankOperationState | "not_found";
}

/** One logged `getBankConfig` call. */
export interface BankConfigRead {
	seq: number;
	bankId: string;
	status: number;
	storeDocumentText?: boolean;
}

/** One logged `createBank` call. */
export interface BankCreateCall {
	seq: number;
	bankId: string;
}

/** Source fact returned inside `RecallResponse.source_facts`. */
export interface FakeSourceFact {
	id: string;
	text: string;
	type?: string | null;
	mentioned_at?: string | null;
	document_id?: string | null;
	metadata?: Record<string, unknown> | null;
	[key: string]: unknown;
}

/** Recall answer configured on {@link FakeBank.recallResponse}. */
export interface FakeRecallAnswer {
	results: (RecallResult & {
		metadata?: Record<string, unknown> | null;
		source_fact_ids?: string[] | null;
	})[];
	source_facts?: Record<string, FakeSourceFact> | null;
	source_facts_truncated?: boolean;
}

/**
 * What the bank does with one coming retain call: `store-and-hold` keeps it and never answers,
 * `drop-and-hold` keeps nothing and never answers, `answer` answers at once, `fail-later` keeps
 * the operation pending with its text out of the document until {@link FakeBank.failOperation},
 * `pending-retry` keeps it pending until {@link FakeBank.runOperation}, and `status:<code>`
 * refuses it with that HTTP status.
 */
export type NextMode =
	| "store-and-hold"
	| "drop-and-hold"
	| "answer"
	| "fail-later"
	| "pending-retry"
	| `status:${number}`;

/**
 * A retain call that {@link FakeBank.next} names: held until it is released (a test that models
 * a stop never releases it), or refused at once.
 */
export interface HeldCall {
	/** Resolves when the call arrives. */
	readonly received: Promise<void>;
	/** The call, once it arrived. */
	readonly request: BankRequest | undefined;
}

class HeldRetain implements HeldCall {
	request: BankRequest | undefined;
	readonly #arrival = Promise.withResolvers<void>();
	readonly #gate = Promise.withResolvers<void>();

	/** `status`: the HTTP status the bank refuses this call with, at once; undefined for a held call. */
	constructor(
		readonly mode: NextMode,
		readonly stores: boolean,
		readonly holds: boolean,
		readonly status?: number,
	) {}

	get received(): Promise<void> {
		return this.#arrival.promise;
	}

	/** The call arrived: records it and resolves {@link received}. */
	arrive(request: BankRequest): void {
		this.request = request;
		this.#arrival.resolve();
	}

	/** The call arrived: resolves {@link received}, then waits for a release that never comes. */
	hold(request: BankRequest): Promise<void> {
		this.arrive(request);
		return this.#gate.promise;
	}
}

interface TrackedOperation {
	bankId: string;
	status: BankOperationState;
	request: BankRequest;
	applied: boolean;
}

/**
 * The bank: logs each retain call on arrival and stores its text under its document id (a second
 * store under one id replaces the first unless `update_mode: append` adds to it, as Hindsight
 * 1.2.0 does), tracks async operations (replay, 409 for another bank's id, fail-later,
 * pending-retry), serves the bank config and recall source facts in the shapes of the captured
 * Hindsight 1.2.0 answers, and holds or refuses calls as {@link next} says.
 */
export class FakeBank extends HindsightApi {
	/** Each retain call, logged on arrival: before its gate and before its outcome. */
	readonly requests: BankRequest[] = [];
	/** Each `recall` call, logged on arrival. */
	readonly recallRequests: BankRecallRequest[] = [];
	/** Each `getOperation` call, logged on arrival. */
	readonly operationReads: BankOperationRead[] = [];
	/** Each `getBankConfig` call, logged on arrival. */
	readonly bankConfigReads: BankConfigRead[] = [];
	/** Each `createBank` call, logged on arrival. */
	readonly bankCreates: BankCreateCall[] = [];
	/** The last text stored under each document id, in the order the ids were first stored. */
	readonly documents = new Map<string, string>();
	/** The metadata of the last store under each document id. */
	readonly documentMetadata = new Map<string, Record<string, string> | undefined>();
	/** The entities of the last store under each document id. */
	readonly documentEntities = new Map<string, RetainEntity[] | undefined>();
	/** The resolved `config.store_document_text` of every bank. */
	storeDocumentText = true;
	/** Configured answer for {@link recall}. */
	recallResponse: FakeRecallAnswer | undefined;
	/** Called at the start of each retain call. */
	onRequest: ((request: BankRequest) => void) | undefined;
	/** When set, any retain call for which this returns an HTTP status throws {@link HindsightError} with it. */
	refuseStatus: ((request: BankRequest) => number | undefined) | undefined;
	readonly #holds: HeldRetain[] = [];
	#nextHold = 0;
	#seq = 0;
	readonly #createdBanks = new Set<string>();
	readonly #operations = new Map<string, TrackedOperation>();

	constructor() {
		super({ baseUrl: "http://localhost" });
	}

	override async createBank(bankId: string, _options?: CreateBankOptions): Promise<BankProfileResponse> {
		this.bankCreates.push({ seq: ++this.#seq, bankId });
		this.#createdBanks.add(bankId);
		return { ...bankCreateAlphaFixture.response, bank_id: bankId, name: bankId };
	}

	override async retain(bankId: string, content: string, options?: RetainOptions): Promise<RetainResponse> {
		const request: BankRequest = {
			seq: ++this.#seq,
			bankId,
			documentId: options?.documentId,
			content,
			context: options?.context,
			timestamp: options?.timestamp,
			updateMode: options?.updateMode,
			operationId: options?.operationId,
			async: options?.async,
			tags: options?.tags,
			metadata: options?.metadata,
			entities: options?.entities,
		};
		this.requests.push(request);
		this.onRequest?.(request);
		const hold = this.#holds.at(this.#nextHold);
		if (hold) this.#nextHold++;
		if (hold?.status !== undefined) {
			hold.arrive(request);
			if (hold.status === 409) throw this.#conflict(request);
			throw new HindsightError(`retain failed: HTTP ${hold.status}`, hold.status);
		}
		const refusedStatus = this.refuseStatus?.(request);
		if (refusedStatus !== undefined) {
			hold?.arrive(request);
			throw new HindsightError(`retain failed: HTTP ${refusedStatus}`, refusedStatus);
		}
		// Hindsight 1.2.0 checks `update_mode: append` against `store_document_text` before it looks up a replay.
		if (request.updateMode === "append" && !this.storeDocumentText) {
			hold?.arrive(request);
			throw new HindsightError(retainAppendNoText400Fixture.response.detail, retainAppendNoText400Fixture.status);
		}
		const async = request.async === true && request.operationId !== undefined;
		// An async request whose operation id the bank knows is a replay: it changes nothing, and
		// its answer names no state. A synchronous request's operation id is ignored.
		const existing = async && request.operationId ? this.#operations.get(request.operationId) : undefined;
		if (existing) {
			if (existing.bankId !== bankId) {
				hold?.arrive(request);
				throw this.#conflict(request);
			}
			if (hold?.holds) await hold.hold(request);
			else hold?.arrive(request);
			return { ...retainReplaySameFixture.response, bank_id: bankId, operation_id: request.operationId };
		}
		const track = (status: BankOperationState, applied: boolean) => {
			if (async && request.operationId) {
				this.#operations.set(request.operationId, { bankId, status, request, applied });
			}
		};
		if (hold?.mode === "fail-later" || hold?.mode === "pending-retry") {
			track("pending", false);
			if (hold.holds) await hold.hold(request);
			else hold.arrive(request);
		} else if (hold?.holds) {
			if (hold.stores) {
				this.#keep(request);
				track("completed", true);
			}
			await hold.hold(request);
		} else {
			hold?.arrive(request);
			this.#keep(request);
			track("completed", true);
		}
		if (!async) return {};
		return { ...retainAsyncAnswerFixture.response, bank_id: bankId, operation_id: request.operationId };
	}

	override async recall(bankId: string, query: string, options?: RecallOptions): Promise<RecallResponse> {
		this.recallRequests.push({ seq: ++this.#seq, bankId, query, include: options?.include });
		const base = recallSourceFactsFixture.response;
		if (!this.recallResponse) return { ...base, results: [], source_facts: null, source_facts_truncated: false };
		const sourceFactsOption = options?.include?.source_facts;
		if (!sourceFactsOption) {
			return { ...base, results: this.recallResponse.results, source_facts: null, source_facts_truncated: false };
		}
		// Hindsight's default source-fact budget is 4,096 tokens; `max_tokens: -1` lifts it.
		const maxTokens = sourceFactsOption.max_tokens ?? 4096;
		let sourceFacts = this.recallResponse.source_facts ?? null;
		let truncated = this.recallResponse.source_facts_truncated ?? false;
		if (!truncated && maxTokens !== -1 && sourceFacts) {
			const kept: Record<string, FakeSourceFact> = {};
			let usedTokens = 0;
			for (const [id, fact] of Object.entries(sourceFacts)) {
				const tokens = Math.max(1, Math.ceil(fact.text.length / 4));
				if (usedTokens + tokens > maxTokens) {
					truncated = true;
					continue;
				}
				usedTokens += tokens;
				kept[id] = fact;
			}
			sourceFacts = Object.keys(kept).length > 0 ? kept : null;
		}
		return {
			...(truncated ? recallSourceFactsTruncatedFixture.response : base),
			results: this.recallResponse.results,
			source_facts: sourceFacts,
			source_facts_truncated: truncated,
		};
	}

	override async getOperation(bankId: string, operationId: string): Promise<HindsightOperationStatus> {
		const operation = this.#operations.get(operationId);
		if (!operation || operation.bankId !== bankId) {
			this.operationReads.push({ seq: ++this.#seq, bankId, operationId, status: "not_found" });
			return { ...operationNotFoundFixture.response, operation_id: operationId, id: operationId };
		}
		this.operationReads.push({ seq: ++this.#seq, bankId, operationId, status: operation.status });
		if (operation.status === "pending" || operation.status === "processing") {
			return {
				...operationPendingFixture.response,
				operation_id: operationId,
				id: operationId,
				status: operation.status,
			};
		}
		return {
			...operationDoneFixture.response,
			operation_id: operationId,
			id: operationId,
			status: operation.status,
			completed_at: operation.status === "completed" ? operationDoneFixture.response.completed_at : null,
			error_message: operation.status === "failed" ? "retain failed" : null,
		};
	}

	/** Hindsight 1.2.0 answers 404 for the config of a bank that does not exist yet. */
	override async getBankConfig(bankId: string): Promise<HindsightBankConfig> {
		if (!this.#createdBanks.has(bankId)) {
			this.bankConfigReads.push({ seq: ++this.#seq, bankId, status: bankConfigUnknownFixture.status });
			const detail = bankConfigUnknownFixture.response.detail.replace("delta-unknown", bankId);
			throw new HindsightError(detail, bankConfigUnknownFixture.status);
		}
		const storeText = this.storeDocumentText;
		this.bankConfigReads.push({ seq: ++this.#seq, bankId, status: 200, storeDocumentText: storeText });
		const base = storeText ? bankConfigFixture.response : bankConfigNoTextFixture.response;
		return {
			...base,
			bank_id: bankId,
			config: { ...base.config, store_document_text: storeText },
			overrides: storeText ? {} : { store_document_text: false },
		};
	}

	/** The coming retain calls, one for each `next`, go as `mode` says; each later call is answered. Pass `{ hold: true }` with `fail-later` or `pending-retry` to hold the answer after the bank keeps the pending operation. */
	next(mode: NextMode, options?: { hold?: boolean }): HeldCall {
		const status = mode.startsWith("status:") ? Number(mode.slice("status:".length)) : undefined;
		const holds = mode === "store-and-hold" || mode === "drop-and-hold" || options?.hold === true;
		const hold = new HeldRetain(mode, mode === "store-and-hold", holds, status);
		this.#holds.push(hold);
		return hold;
	}

	/** Marks a kept operation `failed` without applying its text to the document. */
	failOperation(operationId: string): void {
		const operation = this.#operations.get(operationId);
		if (!operation) throw new Error(`FakeBank has no operation ${operationId}`);
		operation.status = "failed";
	}

	/** Runs a `pending-retry` operation now, applying its item to the document after any later writes, and marks it `completed`. */
	runOperation(operationId: string): void {
		const operation = this.#operations.get(operationId);
		if (!operation) throw new Error(`FakeBank has no operation ${operationId}`);
		if (!operation.applied) {
			this.#keep(operation.request);
			operation.applied = true;
		}
		operation.status = "completed";
	}

	/** Whether the bank keeps an async operation with `operationId`. */
	hasOperation(operationId: string): boolean {
		return this.#operations.has(operationId);
	}

	/** Stores `content` under `documentId`, replacing what that id held. */
	store(documentId: string, content: string, metadata?: Record<string, string>, entities?: RetainEntity[]): void {
		this.documents.set(documentId, content);
		this.documentMetadata.set(documentId, metadata);
		this.documentEntities.set(documentId, entities);
	}

	/** The message texts of each stored document, in the order its id was first stored. */
	documentTexts(): string[][] {
		return [...this.documents.values()].map(messageTexts);
	}

	/** Hindsight 1.2.0's answer to an operation id another bank holds. */
	#conflict(request: BankRequest): HindsightError {
		const detail = retainConflictOtherBankFixture.response.detail.replace(
			"11111111-1111-4111-8111-111111111111",
			request.operationId ?? "unknown",
		);
		return new HindsightError(detail, retainConflictOtherBankFixture.status);
	}

	#keep(request: BankRequest): void {
		const documentId = request.documentId ?? `no document id ${request.seq}`;
		const existing = this.documents.get(documentId);
		const content = request.updateMode === "append" && existing ? `${existing}\n${request.content}` : request.content;
		this.store(documentId, content, request.metadata, request.entities);
	}
}

/** The `[role: x]` blocks of a retained transcript, in order: each one's role and text, without its timestamp line. */
export function transcriptBlocks(transcript: string): { role: string; text: string }[] {
	const blocks: { role: string; text: string }[] = [];
	for (const match of transcript.matchAll(/\[role: (\w+)\]\n(?:\[timestamp: [^\]\n]*\]\n)?([\s\S]*?)\n\[\1:end\]/g)) {
		blocks.push({ role: match[1], text: match[2] });
	}
	return blocks;
}

/** The message texts a retained transcript holds (`[role: x]`, optional timestamp line, text, `[x:end]`). */
export function messageTexts(transcript: string): string[] {
	return transcriptBlocks(transcript).map(block => block.text);
}

/** An assistant message of `content` from the test model, which stopped for `stopReason`. */
export function assistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

/** A transcript in the client's format, for a document a test puts in the bank or a record by hand. */
export function transcriptOf(messages: [role: string, text: string][]): string {
	return messages.map(([role, text]) => `[role: ${role}]\n${text}\n[${role}:end]`).join("\n\n");
}

/** The state's `maybeRetainOnAgentEnd()`, the call its `agent_end` listener makes, where the state has one. */
interface AgentEndRetain {
	maybeRetainOnAgentEnd?(): Promise<void>;
}

/** Optional routing and settings overrides for {@link Process}. */
interface ProcessOptions {
	retainTags?: string[];
	settings?: Settings;
}

/** One omp process's Hindsight state over `sessionManager`, with its listener on turn ends. */
export class Process {
	readonly state: HindsightSessionState;
	readonly #listeners = new Set<(event: AgentSessionEvent) => void>();

	constructor(
		readonly sessionManager: SessionManager,
		readonly bank: FakeBank,
		config: Partial<HindsightConfig> = {},
		options: ProcessOptions = {},
	) {
		const session = {
			sessionManager,
			settings: options.settings ?? Settings.isolated(),
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				this.#listeners.add(listener);
				return () => this.#listeners.delete(listener);
			},
			emitNotice: () => {},
		} as object as AgentSession;
		this.state = new HindsightSessionState({
			sessionId: sessionManager.getSessionId(),
			client: bank,
			bankId: "bank",
			retainTags: options.retainTags,
			config: makeConfig(config),
			session,
			banksSet: new Set<string>(),
		});
		// Tool retains are not under test; keep their queue off the bank.
		this.state.retainQueue.flush = async () => {};
		this.state.attachSessionListeners();
	}

	userTurn(text: string): void {
		this.sessionManager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
		this.reply(`reply to ${text}`);
	}

	/** A turn a notification card starts: a custom message, no user message, then the reply. */
	cardTurn(card: string): void {
		this.sessionManager.appendCustomMessageEntry("notification-card", card, true);
		this.reply(`reply to ${card}`);
	}

	reply(text: string): void {
		this.sessionManager.appendMessage(assistantMessage([{ type: "text", text }], "stop"));
	}

	/**
	 * The run's `agent_end`, and the retain it starts run to completion: the state's own
	 * agent-end retain where it has one, so a retain that awaits the session's flush has ended.
	 */
	async endTurn(): Promise<void> {
		tick();
		const state: AgentEndRetain = this.state;
		if (state.maybeRetainOnAgentEnd) {
			await state.maybeRetainOnAgentEnd();
			return;
		}
		this.#emitEnd();
		await settle();
	}

	/** The run's `agent_end` alone: the retain it starts goes on while the caller does not wait. */
	emitEnd(): void {
		tick();
		this.#emitEnd();
	}

	/** Waits for the retain in flight and the one queued behind it. */
	async retainsSettled(): Promise<void> {
		tick();
		const state: AgentEndRetain = this.state;
		if (state.maybeRetainOnAgentEnd) await state.maybeRetainOnAgentEnd();
		else await settle();
	}

	/** `/memory enqueue`. */
	enqueue(): Promise<void> {
		tick();
		return this.state.forceRetainCurrentSession();
	}

	/** What the session does on `/clear`: a new provider session id, reset counters, a reset boundary. */
	clear(providerSessionId: string): void {
		this.state.setSessionId(providerSessionId);
		this.state.resetConversationTracking();
		this.sessionManager.appendResetBoundary();
	}

	/** Ends the process: the session file is written and closed. */
	async exit(): Promise<void> {
		this.state.dispose();
		await this.sessionManager.flush();
		await this.sessionManager.close();
	}

	/** Ends the process as SIGTERM does while a retain is held: the held call is never answered. */
	async stop(): Promise<void> {
		this.state.dispose();
		await this.sessionManager.close();
	}

	#emitEnd(): void {
		for (const listener of this.#listeners) listener({ type: "agent_end", messages: [] });
	}
}

/**
 * Listeners start retains without exposing a promise; each `Bun.sleep(0)` drains every
 * microtask the fake bank chains, and five bound the wait.
 */
async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) await Bun.sleep(0);
}

/** How long a test waits for a held call: a client that never makes it fails the test on an assertion. */
const ARRIVAL_BOUND_MS = 2_000;

/**
 * Waits for `call` to arrive, bounded, so that a call that never comes fails the test on an
 * assertion. The bound is real time: the call comes from the state's own async work, which no
 * fake clock drives, and the test goes on as soon as the call arrives.
 */
export async function arrival(call: HeldCall, what: string): Promise<void> {
	const arrived = await Promise.race([call.received.then(() => true), Bun.sleep(ARRIVAL_BOUND_MS).then(() => false)]);
	expect(arrived ? what : `${what} never arrived`).toBe(what);
}

/** The request `call` held; the test waited for its {@link arrival} first. */
export function heldRequest(call: HeldCall): BankRequest {
	if (!call.request) throw new Error("the held retain never arrived");
	return call.request;
}

const dirs: TempDir[] = [];

/** After each test: restores every spy and timer and removes the test's temporary directories. */
export async function cleanUp(): Promise<void> {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) await dir.remove();
}

export function tempDir(): TempDir {
	const dir = TempDir.createSync("@hindsight-append-retain-");
	dirs.push(dir);
	return dir;
}

export function newSession(dir: TempDir): SessionManager {
	return SessionManager.create(dir.path(), dir.join("sessions"));
}

export async function reopen(dir: TempDir, sessionFile: string): Promise<SessionManager> {
	return SessionManager.open(sessionFile, dir.join("sessions"));
}

export function sessionFileOf(sessionManager: SessionManager): string {
	const file = sessionManager.getSessionFile();
	if (!file) throw new Error("session was not persisted");
	return file;
}

/** The messages of the user turn `question <n>`: the question and its reply. */
export function turn(n: string): string[] {
	return [`question ${n}`, `reply to question ${n}`];
}

/** Each of `messages` is in exactly one of the bank's documents, and the bank holds no other message. */
export function expectEachOnce(bank: FakeBank, messages: string[]): void {
	expect(bank.documentTexts().flat().sort()).toEqual([...messages].sort());
}

/** UTF-16 code units of `text`, the form in which a record keeps an id or a scope. */
export function codesOf(text: string): number[] {
	const codes: number[] = [];
	for (let index = 0; index < text.length; index++) codes.push(text.charCodeAt(index));
	return codes;
}

/** The `data` of `entry` when it is a custom entry of `customType`; undefined otherwise. */
export function customData(entry: unknown, customType: string): unknown {
	if (typeof entry !== "object" || entry === null) return undefined;
	if (!("type" in entry) || entry.type !== "custom") return undefined;
	if (!("customType" in entry) || entry.customType !== customType) return undefined;
	return "data" in entry ? entry.data : undefined;
}

/** The scope a state of {@link Process} retains to: the server, the bank and the retain tags. */
export function retainScope(): string {
	return JSON.stringify(["hindsight", makeConfig().hindsightApiUrl, "bank", []]);
}

/** Id of the message entry whose text is `text`. */
export function entryIdOf(sessionManager: SessionManager, text: string): string {
	for (const entry of sessionManager.getEntries()) {
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "user" && message.content === text) return entry.id;
		if (message.role === "assistant" && message.content.some(block => block.type === "text" && block.text === text)) {
			return entry.id;
		}
	}
	throw new Error(`no message entry holds "${text}"`);
}

/** The entries of a session file: one JSON value on each line. */
export async function fileEntries(file: string): Promise<unknown[]> {
	let text: string;
	try {
		text = await Bun.file(file).text();
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}
	return text
		.split("\n")
		.filter(line => line.trim() !== "")
		.map((line): unknown => JSON.parse(line));
}

/** `question`'s turn, its retain held as `mode` says, then a stop: the bank received the call and never answers. */
export async function holdAndStop(
	omp: Process,
	question: string,
	mode: NextMode = "store-and-hold",
	options?: { hold?: boolean },
): Promise<{ request: BankRequest; file: string }> {
	const held = omp.bank.next(mode, options);
	omp.userTurn(question);
	omp.emitEnd();
	await arrival(held, `the retain of ${question}`);
	const file = sessionFileOf(omp.sessionManager);
	await omp.stop();
	return { request: heldRequest(held), file };
}

/** Another session in `dir`, with one answered turn, written and closed. Its own bank keeps it out of the test's. */
export async function otherSession(dir: TempDir, config: Partial<HindsightConfig> = {}): Promise<string> {
	const other = new Process(newSession(dir), new FakeBank(), config);
	other.userTurn("other question");
	await other.endTurn();
	const file = sessionFileOf(other.sessionManager);
	await other.exit();
	return file;
}

/** The next flush of `sessionManager` flushes, then switches it to `otherFile`: a session switch during that flush. */
export function switchDuringNextFlush(sessionManager: SessionManager, otherFile: string): void {
	const flush = sessionManager.flush.bind(sessionManager);
	vi.spyOn(sessionManager, "flush").mockImplementationOnce(async () => {
		await flush();
		await sessionManager.setSessionFile(otherFile);
	});
}

/** A session switch to `file`: flush, switch, and the state takes the session's id and resets its counters. */
export async function switchTo(omp: Process, file: string): Promise<void> {
	await omp.sessionManager.flush();
	await omp.sessionManager.setSessionFile(file);
	omp.state.setSessionId(omp.sessionManager.getSessionId());
	omp.state.resetConversationTracking();
}

/** The requests made while `sessionManager` points at `otherFile`. */
export function requestsWhileOn(bank: FakeBank, sessionManager: SessionManager, otherFile: string): BankRequest[] {
	const requests: BankRequest[] = [];
	bank.onRequest = request => {
		if (sessionManager.getSessionFile() === otherFile) requests.push(request);
	};
	return requests;
}

/** `createBranchedSession(entryId)` on `omp`'s session manager, which makes the copy its current session, then `exit()`: the copy's file. */
export async function branchAt(omp: Process, entryId: string): Promise<string> {
	const copyFile = omp.sessionManager.createBranchedSession(entryId);
	if (!copyFile) throw new Error("the branch made no file");
	await omp.exit();
	return copyFile;
}
