/**
 * A `last-turn` transcript retain sends each message of a session once. The session keeps
 * the position of its last retain as a custom entry, so a session resumed in a new process,
 * cleared with `/clear`, forked or switched to does not send again what an earlier retain
 * sent, and a turn that no user message started (a custom message such as a notification
 * card) reaches the bank in the next retain instead of being skipped. When a retain runs is
 * unchanged: at a turn's end, once `retainEveryNTurns` user turns have passed.
 *
 * A process can stop between a retain's send and its marker. The session records the window
 * (`hindsight_retain_pending`) before the send, so the next retain sends that window again
 * under the same document id, which the bank replaces, and no message lands in two documents.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type {
	BankProfileResponse,
	CreateBankOptions,
	RetainOptions,
	RetainResponse,
} from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { HindsightApi, HindsightError } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import type { HindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { type SessionEntry, TAN_FORK_BOUNDARY_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { isEnoent, logger, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

/** `hindsight.recallCooldownMs`, spread so that a config type without the field still accepts it. */
const RECALL_COOLDOWN = { recallCooldownMs: 60_000 };

const makeConfig = (overrides: Partial<HindsightConfig> = {}): HindsightConfig => ({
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
	...RECALL_COOLDOWN,
	...overrides,
});

/** The custom entry a retain appends after the bank answers. */
const RETAIN_MARKER = "hindsight_retain";
/** The custom entry a retain appends before it sends: the window it is about to send. */
const RETAIN_PENDING = "hindsight_retain_pending";

/** The instant each row of a block with the controlled clock starts at. */
const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
/** Whether the harness moves the clock on before a call that can start a retain; off in a row that sets the clock itself. */
let clockTicks = true;

function startClock(): void {
	clockTicks = true;
	setSystemTime(new Date(T0));
}

function stopClock(): void {
	clockTicks = true;
	setSystemTime();
}

/**
 * One second on, before each call that can start a retain, so each send reads its own
 * millisecond: a document id built from the clock alone would otherwise repeat in a row.
 */
function tick(): void {
	if (clockTicks) setSystemTime(new Date(Date.now() + 1000));
}

/** One `retain` call as the bank received it. */
interface BankRequest {
	documentId?: string;
	transcript: string;
	context?: string;
	timestamp?: Date | string;
	tags?: string[];
	metadata?: Record<string, string>;
}

/** What the bank does with a held call before it waits: keep the document, or lose it. */
type HoldMode = "store-and-hold" | "drop-and-hold";

/** What the bank does with one coming retain call. */
type NextMode = HoldMode | `status:${number}`;

/** A retain call that {@link FakeBank.next} names: held until it is released, or refused at once. */
interface HeldCall {
	/** Resolves when the call arrives. */
	readonly received: Promise<void>;
	/** The call, once it arrived. */
	readonly request: BankRequest | undefined;
	/** Answers this call alone. */
	release(): void;
}

class HeldRetain implements HeldCall {
	request: BankRequest | undefined;
	readonly #arrival = Promise.withResolvers<void>();
	readonly #gate = Promise.withResolvers<void>();

	/** `status`: the HTTP status the bank refuses this call with, at once; undefined for a held call. */
	constructor(
		readonly stores: boolean,
		readonly status?: number,
	) {}

	get received(): Promise<void> {
		return this.#arrival.promise;
	}

	release(): void {
		this.#gate.resolve();
	}

	/** The call arrived: records it and resolves {@link received}. */
	arrive(request: BankRequest): void {
		this.request = request;
		this.#arrival.resolve();
	}

	/** The call arrived: resolves {@link received}, then waits for {@link release}. */
	hold(request: BankRequest): Promise<void> {
		this.arrive(request);
		return this.#gate.promise;
	}
}

/**
 * The bank: logs each retain call on arrival, stores its transcript under its document id (a
 * second store under one id replaces the first, as Hindsight does), and can fail, hold each
 * retain until released, or hold or refuse one call as {@link next} says.
 */
class FakeBank extends HindsightApi {
	/** Each answered retain, after its gate. */
	retains: { transcript: string; options?: RetainOptions }[] = [];
	/** Each retain call, logged on arrival: before its gate and before its outcome. */
	readonly requests: BankRequest[] = [];
	/** The last transcript stored under each document id, in the order the ids were first stored. */
	readonly documents = new Map<string, string>();
	/** The metadata of the last store under each document id. */
	readonly documentMetadata = new Map<string, Record<string, string> | undefined>();
	/** Awaited at the start of each retain call. */
	onRequest: ((request: BankRequest) => void | Promise<void>) | undefined;
	/** When set, any retain call for which this returns an HTTP status throws {@link HindsightError} with it. */
	refuseStatus: ((request: BankRequest) => number | undefined) | undefined;
	failing = false;
	blocking = false;
	inFlight = 0;
	maxInFlight = 0;
	#gates: PromiseWithResolvers<void>[] = [];
	readonly #holds: HeldRetain[] = [];
	#nextHold = 0;

	constructor() {
		super({ baseUrl: "http://localhost" });
	}

	override async createBank(_bankId: string, _options?: CreateBankOptions): Promise<BankProfileResponse> {
		return {};
	}

	override async retain(_bankId: string, transcript: string, options?: RetainOptions): Promise<RetainResponse> {
		const request: BankRequest = {
			documentId: options?.documentId,
			transcript,
			context: options?.context,
			timestamp: options?.timestamp,
			tags: options?.tags,
			metadata: options?.metadata,
		};
		this.requests.push(request);
		await this.onRequest?.(request);
		if (this.failing) throw new Error("bank unavailable");
		const hold = this.#holds.at(this.#nextHold);
		if (hold) this.#nextHold++;
		if (hold?.status !== undefined) {
			hold.arrive(request);
			throw new HindsightError(`retain failed: HTTP ${hold.status}`, hold.status);
		}
		const refusedStatus = this.refuseStatus?.(request);
		if (refusedStatus !== undefined) {
			hold?.arrive(request);
			throw new HindsightError(`retain failed: HTTP ${refusedStatus}`, refusedStatus);
		}
		this.inFlight++;
		this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
		try {
			if (hold) {
				if (hold.stores) this.#keep(request);
				await hold.hold(request);
			} else {
				if (this.blocking) {
					const gate = Promise.withResolvers<void>();
					this.#gates.push(gate);
					await gate.promise;
				}
				this.#keep(request);
			}
			this.retains.push({ transcript, options });
			return {};
		} finally {
			this.inFlight--;
		}
	}

	/** The coming retain calls, one for each `next`, are held or refused; each later call is answered. */
	next(mode: NextMode): HeldCall {
		const status = mode.startsWith("status:") ? Number(mode.slice("status:".length)) : undefined;
		const hold = new HeldRetain(mode === "store-and-hold", status);
		this.#holds.push(hold);
		return hold;
	}

	/** Resolves when the next held call arrives (at once when every held call has). */
	get received(): Promise<void> {
		const hold = this.#holds.find(candidate => candidate.request === undefined) ?? this.#holds.at(-1);
		if (!hold) throw new Error("no retain is held");
		return hold.received;
	}

	/** Opens every gate: the blocked retains and every held call. */
	release(): void {
		for (const gate of this.#gates.splice(0)) gate.resolve();
		for (const hold of this.#holds) hold.release();
	}

	/** Stores `transcript` under `documentId`, replacing what that id held. */
	store(documentId: string, transcript: string, metadata?: Record<string, string>): void {
		this.documents.set(documentId, transcript);
		this.documentMetadata.set(documentId, metadata);
	}

	/** The message texts of each retain, in order. */
	sent(): string[][] {
		return this.retains.map(retain => messageTexts(retain.transcript));
	}

	/** The message texts of each stored document, in the order its id was first stored. */
	documentTexts(): string[][] {
		return [...this.documents.values()].map(messageTexts);
	}

	#keep(request: BankRequest): void {
		const documentId = request.documentId ?? `no document id ${this.requests.indexOf(request)}`;
		this.store(documentId, request.transcript, request.metadata);
	}
}

/** The message texts a retained transcript holds (`[role: x]`, optional timestamp line, text, `[x:end]`). */
function messageTexts(transcript: string): string[] {
	const texts: string[] = [];
	for (const match of transcript.matchAll(/\[role: (\w+)\]\n(?:\[timestamp: [^\]\n]*\]\n)?([\s\S]*?)\n\[\1:end\]/g)) {
		texts.push(match[2]);
	}
	return texts;
}

/** A transcript in the client's format, for a document a row puts in the bank by hand. */
function transcriptOf(messages: [role: string, text: string][]): string {
	return messages.map(([role, text]) => `[role: ${role}]\n${text}\n[${role}:end]`).join("\n\n");
}

/** The state's `maybeRetainOnAgentEnd()`, the call its `agent_end` listener makes, where the state has one. */
interface AgentEndRetain {
	readonly sessionId: string;
	maybeRetainOnAgentEnd?(): Promise<void>;
}

/** One omp process's Hindsight state over `sessionManager`, with its listener on turn ends. */
class Process {
	readonly state: HindsightSessionState;
	readonly #listeners = new Set<(event: AgentSessionEvent) => void>();

	constructor(
		readonly sessionManager: SessionManager,
		readonly bank: FakeBank,
		config: Partial<HindsightConfig> = {},
	) {
		const session = {
			sessionManager,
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
		this.sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text }],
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
			stopReason: "stop",
			timestamp: Date.now(),
		});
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

/** How long a row waits for a held call: a tree without the change may never make it. */
const ARRIVAL_BOUND_MS = 2_000;

/**
 * Waits for `call` to arrive, bounded, so that a call that never comes fails the row on an
 * assertion. The bound is real time: the call comes from the state's own async work, which no
 * fake clock drives, and the row ends as soon as the call arrives.
 */
async function arrival(call: HeldCall, what: string): Promise<void> {
	const arrived = await Promise.race([call.received.then(() => true), Bun.sleep(ARRIVAL_BOUND_MS).then(() => false)]);
	expect(arrived ? what : `${what} never arrived`).toBe(what);
}

/** The request `call` held; the row waited for its {@link arrival} first. */
function heldRequest(call: HeldCall): BankRequest {
	if (!call.request) throw new Error("the held retain never arrived");
	return call.request;
}

const dirs: TempDir[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) await dir.remove();
});

function tempDir(): TempDir {
	const dir = TempDir.createSync("@hindsight-retain-position-");
	dirs.push(dir);
	return dir;
}

function newSession(dir: TempDir): SessionManager {
	return SessionManager.create(dir.path(), dir.join("sessions"));
}

async function reopen(dir: TempDir, sessionFile: string): Promise<SessionManager> {
	return SessionManager.open(sessionFile, dir.join("sessions"));
}

function sessionFileOf(sessionManager: SessionManager): string {
	const file = sessionManager.getSessionFile();
	if (!file) throw new Error("session was not persisted");
	return file;
}

/** The messages of the user turn `question <n>`: the question and its reply. */
function turn(n: string): string[] {
	return [`question ${n}`, `reply to question ${n}`];
}

/** Each of `messages` is in exactly one of the bank's documents, and the bank holds no other message. */
function expectEachOnce(bank: FakeBank, messages: string[]): void {
	expect(bank.documentTexts().flat().sort()).toEqual([...messages].sort());
}

/** The bank holds `mustHold` (and nothing else), each in one document unless `mayRepeat` names it. */
function assertLifecycle({ bank, mustHold, mayRepeat }: Lifecycle): void {
	const documents = bank.documentTexts();
	const held = [...new Set(documents.flat())];
	expect([...held].sort()).toEqual([...new Set(mustHold)].sort());
	const repeated = held.filter(
		text => !mayRepeat.includes(text) && documents.filter(document => document.includes(text)).length > 1,
	);
	expect(repeated).toEqual([]);
}

/** UTF-16 code units of `text`, the form in which a pending record keeps an id or a scope. */
function codesOf(text: string): number[] {
	const codes: number[] = [];
	for (let index = 0; index < text.length; index++) codes.push(text.charCodeAt(index));
	return codes;
}

/** A pending record's `data`, as the session file holds it. */
interface PendingRecord {
	version: number;
	scopeCodes: number[];
	firstEntryCodes: number[];
	lastEntryCodes: number[];
	transcript?: string;
	transcriptParts?: string[];
	documentTime: number;
	sourceTime: number;
	sessionIdCodes: number[];
}

function isCodes(value: unknown): value is number[] {
	return Array.isArray(value) && value.every(code => typeof code === "number");
}

function isTexts(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(text => typeof text === "string");
}

function isPendingRecord(data: unknown): data is PendingRecord {
	return (
		typeof data === "object" &&
		data !== null &&
		"version" in data &&
		typeof data.version === "number" &&
		"scopeCodes" in data &&
		isCodes(data.scopeCodes) &&
		"firstEntryCodes" in data &&
		isCodes(data.firstEntryCodes) &&
		"lastEntryCodes" in data &&
		isCodes(data.lastEntryCodes) &&
		(("transcriptParts" in data && isTexts(data.transcriptParts)) ||
			("transcript" in data && typeof data.transcript === "string")) &&
		"documentTime" in data &&
		typeof data.documentTime === "number" &&
		"sourceTime" in data &&
		typeof data.sourceTime === "number" &&
		"sessionIdCodes" in data &&
		isCodes(data.sessionIdCodes)
	);
}

/** The document id a pending record's numbers and code units give. */
function documentIdOf(record: PendingRecord): string {
	return `${String.fromCharCode(...record.sessionIdCodes)}-r-${record.documentTime}`;
}

/** The `data` of `entry` when it is a custom entry of `customType`; undefined otherwise. */
function customData(entry: unknown, customType: string): unknown {
	if (typeof entry !== "object" || entry === null) return undefined;
	if (!("type" in entry) || entry.type !== "custom") return undefined;
	if (!("customType" in entry) || entry.customType !== customType) return undefined;
	return "data" in entry ? entry.data : undefined;
}

/** The pending records among `entries`, in file order. */
function pendingRecords(entries: readonly unknown[]): PendingRecord[] {
	return entries.flatMap(entry => {
		const data = customData(entry, RETAIN_PENDING);
		return isPendingRecord(data) ? [data] : [];
	});
}

/** The `documentTime` of a marker's or a record's `data`, if it has one. */
function documentTimeOf(data: unknown): number | undefined {
	return typeof data === "object" && data !== null && "documentTime" in data && typeof data.documentTime === "number"
		? data.documentTime
		: undefined;
}

/** The number of markers the session holds. */
function markersIn(sessionManager: SessionManager): number {
	return sessionManager.getEntries().filter(entry => customData(entry, RETAIN_MARKER) !== undefined).length;
}

/** The scope string of the newest marker the state wrote, or the test state's scope when the tree writes no markers. */
function markerScope(sessionManager: SessionManager): string {
	for (const entry of sessionManager.getEntries().reverse()) {
		const data = customData(entry, RETAIN_MARKER);
		if (typeof data === "object" && data !== null && "scope" in data && typeof data.scope === "string") {
			return data.scope;
		}
	}
	return retainScope();
}

/** The scope a state of {@link Process} with `config` retains to, built as the state's `#retainScope()` builds it. */
function retainScope(config: Partial<HindsightConfig> = {}): string {
	return JSON.stringify(["hindsight", makeConfig(config).hindsightApiUrl, "bank", []]);
}

/** The number that ends a document id (`<session>-r-<n>`, or `<session>-<n>` from a release without the change). */
function documentNumber(documentId: string | undefined): number | undefined {
	const match = documentId === undefined ? null : /-(\d+)$/.exec(documentId);
	return match ? Number(match[1]) : undefined;
}

/** Whether `documentId` has the shape of a new window's id: `<session>-r-<number>`. */
function isWindowId(sessionId: string, documentId: string | undefined): boolean {
	const prefix = `${sessionId}-r-`;
	return documentId !== undefined && documentId.startsWith(prefix) && /^\d+$/.test(documentId.slice(prefix.length));
}

/** Id of the message entry whose text is `text`. */
function entryIdOf(sessionManager: SessionManager, text: string): string {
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

/** Changes the text of the reply `from` to `to` in place, under the same entry id, as a pass that rewrites entries does. */
function rewriteReply(sessionManager: SessionManager, from: string, to: string): void {
	for (const entry of sessionManager.getEntries()) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		for (const block of entry.message.content) {
			if (block.type === "text" && block.text === from) block.text = to;
		}
	}
}

/** The text of `file`, or "" when nothing wrote it yet. */
async function textOf(file: string): Promise<string> {
	try {
		return await Bun.file(file).text();
	} catch (err) {
		if (isEnoent(err)) return "";
		throw err;
	}
}

/** The entries of a session file's text: one JSON value on each line. */
function jsonLines(text: string): unknown[] {
	return text
		.split("\n")
		.filter(line => line.trim() !== "")
		.map((line): unknown => JSON.parse(line));
}

/** `question`'s turn, its retain held as `mode` says, then a stop: the bank received the call and never answers. */
async function holdAndStop(
	omp: Process,
	question: string,
	mode: HoldMode = "store-and-hold",
): Promise<{ request: BankRequest; file: string }> {
	const held = omp.bank.next(mode);
	omp.userTurn(question);
	omp.emitEnd();
	await arrival(held, `the retain of ${question}`);
	const file = sessionFileOf(omp.sessionManager);
	await omp.stop();
	return { request: heldRequest(held), file };
}

/** Another session in `dir`, with one answered turn, written and closed. Its own bank keeps it out of the row's. */
async function otherSession(dir: TempDir): Promise<string> {
	const other = new Process(newSession(dir), new FakeBank());
	other.userTurn("other question");
	await other.endTurn();
	const file = sessionFileOf(other.sessionManager);
	await other.exit();
	return file;
}

/** The next flush of `sessionManager` flushes, then switches it to `otherFile`: a session switch during that flush. */
function switchDuringNextFlush(sessionManager: SessionManager, otherFile: string): void {
	const flush = sessionManager.flush.bind(sessionManager);
	vi.spyOn(sessionManager, "flush").mockImplementationOnce(async () => {
		await flush();
		await sessionManager.setSessionFile(otherFile);
	});
}

/** A session switch to `file`: flush, switch, and the state takes the session's id and resets its counters. */
async function switchTo(omp: Process, file: string): Promise<void> {
	await omp.sessionManager.flush();
	await omp.sessionManager.setSessionFile(file);
	omp.state.setSessionId(omp.sessionManager.getSessionId());
	omp.state.resetConversationTracking();
}

/** The requests made while `sessionManager` points at `otherFile`. */
function requestsWhileOn(bank: FakeBank, sessionManager: SessionManager, otherFile: string): BankRequest[] {
	const requests: BankRequest[] = [];
	bank.onRequest = request => {
		if (sessionManager.getSessionFile() === otherFile) requests.push(request);
	};
	return requests;
}

/** How a way of going on ends: the bank, the messages it must hold, and those it may hold twice. */
interface Lifecycle {
	bank: FakeBank;
	/** Every message this way of going on must send. */
	mustHold: string[];
	/** Messages it sends again on purpose (the overlap turn, enqueue's own window). */
	mayRepeat: string[];
}

interface StopRun extends Lifecycle {
	/** The session id the state sends under. */
	sessionId: string;
	/** The request the stop left held. */
	held: BankRequest;
	/** The requests after the resume, in order. */
	resumed: BankRequest[];
}

/** q1 answered; q2's retain held as `mode` says, and the process stopped; a new process reopens the file; q3. */
async function stopAfterSend(mode: HoldMode): Promise<StopRun> {
	const dir = tempDir();
	const bank = new FakeBank();
	const first = new Process(newSession(dir), bank);
	first.userTurn("question one");
	await first.endTurn();
	const { request: held, file } = await holdAndStop(first, "question two", mode);
	const resumedFrom = bank.requests.length;
	const second = new Process(await reopen(dir, file), bank);
	second.userTurn("question three");
	await second.endTurn();
	await second.exit();
	return {
		bank,
		sessionId: first.state.sessionId,
		held,
		resumed: bank.requests.slice(resumedFrom),
		mustHold: [...turn("one"), ...turn("two"), ...turn("three")],
		mayRepeat: [],
	};
}

/** q1 and q2 answered; a stop; a new process reopens the file; q3. */
async function stopAfterAnswer(): Promise<Lifecycle> {
	const dir = tempDir();
	const bank = new FakeBank();
	const first = new Process(newSession(dir), bank);
	first.userTurn("question one");
	await first.endTurn();
	first.userTurn("question two");
	await first.endTurn();
	const file = sessionFileOf(first.sessionManager);
	await first.stop();
	const second = new Process(await reopen(dir, file), bank);
	second.userTurn("question three");
	await second.endTurn();
	await second.exit();
	return { bank, mustHold: [...turn("one"), ...turn("two"), ...turn("three")], mayRepeat: [] };
}

interface FailedFlushRun extends Lifecycle {
	/** The requests made during q2's turn end, whose flush failed. */
	duringFailure: BankRequest[];
	/** The document id that q2's pending record gives, where the session holds one. */
	pendingId: string | undefined;
	/** The requests made during q3's turn end. */
	after: BankRequest[];
}

/** q1 answered; the session's flush fails once during q2's turn end; q3. */
async function failedFlush(): Promise<FailedFlushRun> {
	const bank = new FakeBank();
	const omp = new Process(newSession(tempDir()), bank);
	omp.userTurn("question one");
	await omp.endTurn();
	const flush = vi.spyOn(omp.sessionManager, "flush").mockRejectedValueOnce(new Error("disk"));
	const failedFrom = bank.requests.length;
	omp.userTurn("question two");
	await omp.endTurn();
	const duringFailure = bank.requests.slice(failedFrom);
	const pending = pendingRecords(omp.sessionManager.getEntries()).at(-1);
	const afterFrom = bank.requests.length;
	omp.userTurn("question three");
	await omp.endTurn();
	const after = bank.requests.slice(afterFrom);
	// A retain that never flushed leaves the failure unspent; the exit's flush is not under test.
	flush.mockRestore();
	await omp.exit();
	return {
		bank,
		duringFailure,
		pendingId: pending && documentIdOf(pending),
		after,
		mustHold: [...turn("one"), ...turn("two"), ...turn("three")],
		mayRepeat: [],
	};
}

interface ForkRun extends Lifecycle {
	/** q2's held request, which the parent sent. */
	held: BankRequest;
	/** The requests of the process on the fork's file. */
	fromFork: BankRequest[];
	forkSessionId: string;
}

/** q1 answered; q2's retain held as `mode` says; `fork()`; a stop; the parent never resumes; a process on the fork; qf. */
async function forkWhileHeld(mode: HoldMode): Promise<ForkRun> {
	const dir = tempDir();
	const bank = new FakeBank();
	const parent = new Process(newSession(dir), bank);
	parent.userTurn("question one");
	await parent.endTurn();
	const held = bank.next(mode);
	parent.userTurn("question two");
	parent.emitEnd();
	await arrival(held, "the retain of question two");
	const forked = await parent.sessionManager.fork();
	if (!forked) throw new Error("fork made no file");
	await parent.stop();
	const fromFork = bank.requests.length;
	const child = new Process(await reopen(dir, forked.newSessionFile), bank);
	child.userTurn("question in fork");
	await child.endTurn();
	await child.exit();
	return {
		bank,
		held: heldRequest(held),
		fromFork: bank.requests.slice(fromFork),
		forkSessionId: child.state.sessionId,
		mustHold: [...turn("one"), ...turn("two"), ...turn("in fork")],
		mayRepeat: [],
	};
}

/** q1 answered; a pending record appended by hand whose last entry, "gone", the file does not hold; q2. */
async function pendingRecordGone(): Promise<Lifecycle & { goneId: string }> {
	const bank = new FakeBank();
	const omp = new Process(newSession(tempDir()), bank);
	omp.userTurn("question one");
	await omp.endTurn();
	const record: PendingRecord = {
		version: 1,
		scopeCodes: codesOf(markerScope(omp.sessionManager)),
		firstEntryCodes: codesOf("gone"),
		lastEntryCodes: codesOf("gone"),
		transcriptParts: [transcriptOf([["user", "question gone"]])],
		// A time no window was sent at: q1's window took this second's own number.
		documentTime: Date.now() - 1,
		sourceTime: Date.now(),
		sessionIdCodes: codesOf(omp.state.sessionId),
	};
	omp.sessionManager.appendCustomEntry(RETAIN_PENDING, record);
	omp.userTurn("question two");
	await omp.endTurn();
	await omp.exit();
	return { bank, goneId: documentIdOf(record), mustHold: [...turn("one"), ...turn("two")], mayRepeat: [] };
}

interface SecondStateRun extends Lifecycle {
	/** The markers the session held when the bank answered state A's late call. */
	markersAtRelease: number;
	/** The markers once state A's retain ended. */
	markersAfterRelease: number;
	/** The message texts of the last request, q4's retain. */
	lastSent: string[];
}

/** q1; q2 held by state A; a second state B on the same session manager (a backend rebuild); q3 on B; A answered late; q4 on B. */
async function secondState(): Promise<SecondStateRun> {
	const bank = new FakeBank();
	const a = new Process(newSession(tempDir()), bank);
	a.userTurn("question one");
	await a.endTurn();
	const held = bank.next("store-and-hold");
	a.userTurn("question two");
	a.emitEnd();
	await arrival(held, "state A's retain of question two");
	const b = new Process(a.sessionManager, bank);
	b.userTurn("question three");
	await b.endTurn();
	const markersAtRelease = markersIn(a.sessionManager);
	bank.release();
	await settle();
	const markersAfterRelease = markersIn(a.sessionManager);
	b.userTurn("question four");
	await b.endTurn();
	const lastSent = messageTexts(bank.requests.at(-1)?.transcript ?? "");
	a.state.dispose();
	await b.exit();
	return {
		bank,
		markersAtRelease,
		markersAfterRelease,
		lastSent,
		mustHold: [...turn("one"), ...turn("two"), ...turn("three"), ...turn("four")],
		mayRepeat: [],
	};
}

/**
 * q1 answered; card one's turn; a version-1 marker appended by hand after card one's reply,
 * with `documentTime`, `scopeCodes` and `lastEntryCodes` beside its strings, and the bank
 * holding that reply under the marker's document id; card two's turn; q2.
 */
async function markerWithDocumentTime(): Promise<Lifecycle> {
	const bank = new FakeBank();
	const omp = new Process(newSession(tempDir()), bank);
	omp.userTurn("question one");
	await omp.endTurn();
	omp.cardTurn("card one");
	await omp.endTurn();
	const scope = markerScope(omp.sessionManager);
	const lastEntryId = entryIdOf(omp.sessionManager, "reply to card one");
	const documentTime = Date.now();
	omp.sessionManager.appendCustomEntry(RETAIN_MARKER, {
		version: 1,
		scope,
		lastEntryId,
		scopeCodes: codesOf(scope),
		lastEntryCodes: codesOf(lastEntryId),
		documentTime,
	});
	const sessionId = omp.state.sessionId;
	bank.store(`${sessionId}-r-${documentTime}`, transcriptOf([["assistant", "reply to card one"]]), {
		session_id: sessionId,
	});
	omp.cardTurn("card two");
	await omp.endTurn();
	omp.userTurn("question two");
	await omp.endTurn();
	await omp.exit();
	return {
		bank,
		mustHold: [...turn("one"), "reply to card one", "reply to card two", ...turn("two")],
		mayRepeat: [],
	};
}

/** q1 answered; a card's turn (no retain); exit; a process holds the card reply's retain and stops; a third process. */
async function stopAfterOneMessage(): Promise<Lifecycle & { held: BankRequest; last: BankRequest | undefined }> {
	const dir = tempDir();
	const bank = new FakeBank();
	const first = new Process(newSession(dir), bank);
	first.userTurn("question one");
	await first.endTurn();
	first.cardTurn("card one");
	await first.endTurn();
	const file = sessionFileOf(first.sessionManager);
	await first.exit();
	const second = new Process(await reopen(dir, file), bank);
	const held = bank.next("store-and-hold");
	second.emitEnd();
	await arrival(held, "the retain of card one's reply");
	await second.stop();
	const third = new Process(await reopen(dir, file), bank);
	await third.endTurn();
	await third.exit();
	return {
		bank,
		held: heldRequest(held),
		last: bank.requests.at(-1),
		mustHold: [...turn("one"), "reply to card one"],
		mayRepeat: [],
	};
}

/** q1 answered; `/memory enqueue`, whose window ends at the marker's own entry; exit; a new process's turn end. */
async function enqueueAtMarker(): Promise<{
	bank: FakeBank;
	forced: BankRequest | undefined;
	fileText: string;
	resumed: BankRequest[];
}> {
	const dir = tempDir();
	const bank = new FakeBank();
	const first = new Process(newSession(dir), bank);
	first.userTurn("question one");
	await first.endTurn();
	await first.enqueue();
	const forced = bank.requests.at(-1);
	await first.sessionManager.flush();
	const file = sessionFileOf(first.sessionManager);
	const fileText = await textOf(file);
	await first.exit();
	const resumedFrom = bank.requests.length;
	const second = new Process(await reopen(dir, file), bank);
	await second.endTurn();
	await second.exit();
	return { bank, forced, fileText, resumed: bank.requests.slice(resumedFrom) };
}

interface TwoStatesRun extends Lifecycle {
	/** The requests before state A's held resend was answered, and after its retain ended. */
	requestsAtARelease: number;
	requestsAfterARelease: number;
}

/**
 * q1; q2 held and stopped; the file reopened with two states A and B on one session manager;
 * q3; A's and B's resends held, each by its own handle; B answered first, then A, then B's
 * next retain. `checkHeld` reads the two held resends before any wait for a further request.
 */
async function twoStatesResend(
	checkHeld?: (held: BankRequest, a: BankRequest, b: BankRequest) => void,
): Promise<TwoStatesRun> {
	const dir = tempDir();
	const bank = new FakeBank();
	const first = new Process(newSession(dir), bank);
	first.userTurn("question one");
	await first.endTurn();
	const { request: held, file } = await holdAndStop(first, "question two");
	const sessionManager = await reopen(dir, file);
	const a = new Process(sessionManager, bank);
	const b = new Process(sessionManager, bank);
	try {
		a.userTurn("question three");
		const aHeld = bank.next("store-and-hold");
		const bHeld = bank.next("store-and-hold");
		a.emitEnd();
		await arrival(aHeld, "state A's resend");
		b.emitEnd();
		await arrival(bHeld, "state B's resend");
		checkHeld?.(held, heldRequest(aHeld), heldRequest(bHeld));
		const third = bank.next("store-and-hold");
		bHeld.release();
		await arrival(third, "state B's retain of question three");
		const requestsAtARelease = bank.requests.length;
		aHeld.release();
		await settle();
		const requestsAfterARelease = bank.requests.length;
		third.release();
		await settle();
		return {
			bank,
			requestsAtARelease,
			requestsAfterARelease,
			mustHold: [...turn("one"), ...turn("two"), ...turn("three")],
			mayRepeat: [],
		};
	} finally {
		a.state.dispose();
		await b.exit();
	}
}

/** q1; q2 held and stopped; reopen; q2's reply rewritten in place under its id; q3. */
async function rewriteWhilePending(): Promise<Lifecycle & { held: BankRequest; resend: BankRequest | undefined }> {
	const dir = tempDir();
	const bank = new FakeBank();
	const first = new Process(newSession(dir), bank);
	first.userTurn("question one");
	await first.endTurn();
	const { request: held, file } = await holdAndStop(first, "question two");
	const second = new Process(await reopen(dir, file), bank);
	rewriteReply(second.sessionManager, "reply to question two", "reply to question two, rewritten");
	await second.sessionManager.rewriteEntries();
	const resumedFrom = bank.requests.length;
	second.userTurn("question three");
	await second.endTurn();
	await second.exit();
	return {
		bank,
		held,
		resend: bank.requests.at(resumedFrom),
		mustHold: [...turn("one"), ...turn("two"), ...turn("three")],
		mayRepeat: [],
	};
}

interface ClockRun extends Lifecycle {
	sessionId: string;
	/** The id a release without the change gave q0's window, sent at `T`. */
	releaseId: string;
	held: BankRequest;
	resend: BankRequest | undefined;
}

/**
 * The upgrade: q0 with no turn end, a marker with no `documentTime` naming q0's reply,
 * appended while the clock read `T - 1`, and q0's window in the bank under `<session>-<T>`;
 * then at `T` q1 and q2 answered (a clock that repeats); at `T - 1000` q3 held and stopped;
 * reopened at `T - 2000` (a clock that went back); q4.
 */
async function clockRepeatsOrGoesBack(): Promise<ClockRun> {
	clockTicks = false;
	const T = T0;
	setSystemTime(new Date(T));
	const dir = tempDir();
	const bank = new FakeBank();
	const first = new Process(newSession(dir), bank);
	const sessionId = first.state.sessionId;
	first.userTurn("question zero");
	setSystemTime(new Date(T - 1));
	first.sessionManager.appendCustomEntry(RETAIN_MARKER, {
		version: 1,
		scope: retainScope(),
		lastEntryId: entryIdOf(first.sessionManager, "reply to question zero"),
	});
	const releaseId = `${sessionId}-${T}`;
	bank.store(
		releaseId,
		transcriptOf([
			["user", "question zero"],
			["assistant", "reply to question zero"],
		]),
		{ session_id: sessionId },
	);
	setSystemTime(new Date(T));
	first.userTurn("question one");
	await first.endTurn();
	first.userTurn("question two");
	await first.endTurn();
	setSystemTime(new Date(T - 1000));
	const { request: held, file } = await holdAndStop(first, "question three");
	setSystemTime(new Date(T - 2000));
	const resumedFrom = bank.requests.length;
	const second = new Process(await reopen(dir, file), bank);
	second.userTurn("question four");
	await second.endTurn();
	await second.exit();
	return {
		bank,
		sessionId,
		releaseId,
		held,
		resend: bank.requests.at(resumedFrom),
		mustHold: [...turn("zero"), ...turn("one"), ...turn("two"), ...turn("three"), ...turn("four")],
		mayRepeat: [],
	};
}

interface BranchBackRun extends Lifecycle {
	replyOne: string;
	replyTwo: string;
	/** The `parentId` of the enqueue's pending record, where the session holds one. */
	pendingParent: string | null | undefined;
	/** The entry its `lastEntryCodes` name. */
	pendingLast: string | undefined;
	held: BankRequest;
	resumed: BankRequest[];
}

/** q1 and q2 answered; the leaf moved back to q1's reply and at once `/memory enqueue`, held and stopped; reopen; q3. */
async function enqueueAfterBranchBack(): Promise<BranchBackRun> {
	const dir = tempDir();
	const bank = new FakeBank();
	const first = new Process(newSession(dir), bank);
	first.userTurn("question one");
	await first.endTurn();
	first.userTurn("question two");
	await first.endTurn();
	const sessionManager = first.sessionManager;
	const replyOne = entryIdOf(sessionManager, "reply to question one");
	const replyTwo = entryIdOf(sessionManager, "reply to question two");
	sessionManager.branch(replyOne);
	const held = bank.next("store-and-hold");
	void first.enqueue();
	await arrival(held, "the enqueue's retain");
	const pending = sessionManager
		.getEntries()
		.filter(entry => isPendingRecord(customData(entry, RETAIN_PENDING)))
		.at(-1);
	const record = customData(pending, RETAIN_PENDING);
	const file = sessionFileOf(sessionManager);
	await first.stop();
	const resumedFrom = bank.requests.length;
	const second = new Process(await reopen(dir, file), bank);
	second.userTurn("question three");
	await second.endTurn();
	await second.exit();
	return {
		bank,
		replyOne,
		replyTwo,
		pendingParent: pending?.parentId,
		pendingLast: isPendingRecord(record) ? String.fromCharCode(...record.lastEntryCodes) : undefined,
		held: heldRequest(held),
		resumed: bank.requests.slice(resumedFrom),
		mustHold: [...turn("one"), ...turn("two"), ...turn("three")],
		mayRepeat: turn("two"),
	};
}

interface ClearRun extends Lifecycle {
	/** The provider session id before the `/clear`. */
	before: string;
	/** q2's first request. */
	sent: BankRequest;
	resend: BankRequest | undefined;
}

/** q1 answered; a `/clear` during the flush before q2's first send (a new provider id); q2 held and stopped; reopen; q3. */
async function clearDuringFlush(): Promise<ClearRun> {
	const dir = tempDir();
	const bank = new FakeBank();
	const first = new Process(newSession(dir), bank);
	first.userTurn("question one");
	await first.endTurn();
	const before = first.state.sessionId;
	const flush = first.sessionManager.flush.bind(first.sessionManager);
	vi.spyOn(first.sessionManager, "flush").mockImplementationOnce(async () => {
		await flush();
		// What `/clear` does to the state while the retain awaits the flush: a new provider session id.
		first.state.setSessionId("provider-after-clear");
	});
	const { request: sent, file } = await holdAndStop(first, "question two");
	const resumedFrom = bank.requests.length;
	const second = new Process(await reopen(dir, file), bank);
	second.userTurn("question three");
	await second.endTurn();
	await second.exit();
	return {
		bank,
		before,
		sent,
		resend: bank.requests.at(resumedFrom),
		mustHold: [...turn("one"), ...turn("two"), ...turn("three")],
		mayRepeat: [],
	};
}

/** A session entry as a row reads it back: its id and its type. */
interface StoredEntry {
	readonly id: string;
	readonly type: string;
}

/** The entries after the entry `id`, in file order. */
function entriesAfter(entries: readonly StoredEntry[], id: string): StoredEntry[] {
	const index = entries.findIndex(entry => entry.id === id);
	if (index === -1) throw new Error(`the session holds no entry ${id}`);
	return entries.slice(index + 1);
}

/** The newest pending record among `entries`, with the id of its entry. */
function newestPending(entries: readonly StoredEntry[]): { id: string; record: PendingRecord } | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		const data = customData(entry, RETAIN_PENDING);
		if (isPendingRecord(data)) return { id: entry.id, record: data };
	}
	return undefined;
}

/** The scope a marker's `data` names, read as the client reads it: its code units where it has them, else its string. */
function scopeOf(data: object): string | undefined {
	if ("scopeCodes" in data && isCodes(data.scopeCodes)) return String.fromCharCode(...data.scopeCodes);
	return "scope" in data && typeof data.scope === "string" ? data.scope : undefined;
}

/** The entry a marker's `data` names, read as the client reads it: its code units where it has them, else its string. */
function namedEntryOf(data: object): string | undefined {
	if ("lastEntryCodes" in data && isCodes(data.lastEntryCodes)) return String.fromCharCode(...data.lastEntryCodes);
	return "lastEntryId" in data && typeof data.lastEntryId === "string" ? data.lastEntryId : undefined;
}

/** A marker by its scope and the entry it names, a pending record by its scope and its window's bounds, any other entry by its type. */
type RetainView =
	| { marker: string | undefined; names: string | undefined }
	| { pending: string; first: string; last: string }
	| { entry: string };

/** What each of `entries` says about the retain position, its code units decoded. */
function retainViews(entries: readonly StoredEntry[]): RetainView[] {
	return entries.map((entry): RetainView => {
		const marker = customData(entry, RETAIN_MARKER);
		if (typeof marker === "object" && marker !== null)
			return { marker: scopeOf(marker), names: namedEntryOf(marker) };
		const record = customData(entry, RETAIN_PENDING);
		if (isPendingRecord(record)) {
			return {
				pending: String.fromCharCode(...record.scopeCodes),
				first: String.fromCharCode(...record.firstEntryCodes),
				last: String.fromCharCode(...record.lastEntryCodes),
			};
		}
		return { entry: entry.type };
	});
}

/** How each marker among `entries` names its scope and its last entry, in both forms, as the file holds them. */
function markerForms(
	entries: readonly StoredEntry[],
): Record<"scope" | "scopeCodes" | "lastEntryId" | "lastEntryCodes", unknown>[] {
	return entries.flatMap(entry => {
		const data = customData(entry, RETAIN_MARKER);
		if (typeof data !== "object" || data === null) return [];
		return [
			{
				scope: "scope" in data ? data.scope : undefined,
				scopeCodes: "scopeCodes" in data ? data.scopeCodes : undefined,
				lastEntryId: "lastEntryId" in data ? data.lastEntryId : undefined,
				lastEntryCodes: "lastEntryCodes" in data ? data.lastEntryCodes : undefined,
			},
		];
	});
}

/** The ids of the pending records among `entries`, whatever their data's shape. */
function pendingEntryIds(entries: readonly StoredEntry[]): string[] {
	return entries.filter(entry => customData(entry, RETAIN_PENDING) !== undefined).map(entry => entry.id);
}

/** The text of each message among `entries`, in order: a user message's text, an assistant message's text parts. */
function messageTextsOf(entries: readonly SessionEntry[]): string[] {
	return entries.flatMap(entry => {
		if (entry.type !== "message") return [];
		const { message } = entry;
		if (message.role === "user") {
			if (typeof message.content === "string") return [message.content];
			return message.content.flatMap(block => (block.type === "text" ? [block.text] : []));
		}
		if (message.role === "assistant")
			return message.content.flatMap(block => (block.type === "text" ? [block.text] : []));
		return [];
	});
}

/** `createBranchedSession(entryId)` on `omp`'s session manager, which makes the copy its current session, then `exit()`: the copy's file. */
async function branchAt(omp: Process, entryId: string): Promise<string> {
	const copyFile = omp.sessionManager.createBranchedSession(entryId);
	if (!copyFile) throw new Error("the branch made no file");
	await omp.exit();
	return copyFile;
}

/** A process on a copy's file: what the copy held when it opened, and what it sent. */
interface CopyTurn {
	/** The copy's file. */
	copyFile: string;
	/** The copy's entries when the process opened its file, before its turn. */
	copied: StoredEntry[];
	/** The requests the process made, in order. */
	fromCopy: BankRequest[];
	/** The session id the process sends under. */
	copySessionId: string;
}

/** A process on `copyFile`: `play`, the turn's end, then `exit()`. */
async function onCopy(dir: TempDir, bank: FakeBank, copyFile: string, play: (omp: Process) => void): Promise<CopyTurn> {
	const omp = new Process(await reopen(dir, copyFile), bank);
	const copied = omp.sessionManager.getEntries();
	const from = bank.requests.length;
	play(omp);
	await omp.endTurn();
	await omp.exit();
	return { copyFile, copied, fromCopy: bank.requests.slice(from), copySessionId: omp.state.sessionId };
}

interface ForkAtRun extends Lifecycle, CopyTurn {
	/** The entry the copy was made at. */
	forkedAt: string;
}

/** q1 and q2 answered; a copy at the message `text`; `exit()`; a process on the copy's file; qf. */
async function forkAfterRetains(text: string): Promise<ForkAtRun> {
	const dir = tempDir();
	const bank = new FakeBank();
	const parent = new Process(newSession(dir), bank);
	for (const n of ["one", "two"]) {
		parent.userTurn(`question ${n}`);
		await parent.endTurn();
	}
	const forkedAt = entryIdOf(parent.sessionManager, text);
	const copy = await onCopy(dir, bank, await branchAt(parent, forkedAt), omp => omp.userTurn("question in fork"));
	return { bank, forkedAt, ...copy, mustHold: [...turn("one"), ...turn("two"), ...turn("in fork")], mayRepeat: [] };
}

/** q1 answered; `resetLeaf()`, so q2, with no turn end, starts a new root; a copy at r2, which holds neither q1, r1 nor q1's marker; qf. */
async function forkAfterLeafReset(): Promise<ForkAtRun> {
	const dir = tempDir();
	const bank = new FakeBank();
	const parent = new Process(newSession(dir), bank);
	parent.userTurn("question one");
	await parent.endTurn();
	parent.sessionManager.resetLeaf();
	parent.userTurn("question two");
	const forkedAt = entryIdOf(parent.sessionManager, "reply to question two");
	const copy = await onCopy(dir, bank, await branchAt(parent, forkedAt), omp => omp.userTurn("question in fork"));
	return { bank, forkedAt, ...copy, mustHold: [...turn("one"), ...turn("two"), ...turn("in fork")], mayRepeat: [] };
}

interface ResendRun extends Lifecycle, CopyTurn {
	/** q2's request, which the bank held when the parent stopped. */
	held: BankRequest;
	/** The requests of the process that resumed the parent's file after the copy's turn. */
	parentResumed: BankRequest[];
	questionTwo: string;
	replyTwo: string;
}

/**
 * The parent stopped while the bank held q2's retain; a process reopens its file with no turn
 * and makes a copy at the entry `forkAt` picks; `exit()`; a process on the copy's file; qf;
 * then a process resumes the parent's file and ends a turn with no new message.
 */
async function copyOfStoppedParent(
	dir: TempDir,
	bank: FakeBank,
	stopped: { request: BankRequest; file: string },
	forkAt: (sessionManager: SessionManager) => string,
): Promise<ResendRun> {
	const parent = new Process(await reopen(dir, stopped.file), bank);
	const sessionManager = parent.sessionManager;
	const at = forkAt(sessionManager);
	const questionTwo = entryIdOf(sessionManager, "question two");
	const replyTwo = entryIdOf(sessionManager, "reply to question two");
	const copy = await onCopy(dir, bank, await branchAt(parent, at), omp => omp.userTurn("question in fork"));
	const parentResumed = await resumeParent(dir, bank, stopped.file);
	return {
		bank,
		held: stopped.request,
		parentResumed,
		questionTwo,
		replyTwo,
		...copy,
		mustHold: [...turn("one"), ...turn("two"), ...turn("in fork")],
		mayRepeat: [],
	};
}

/** A process resumes the parent's `file` and ends a turn with no new message: the requests it made. */
async function resumeParent(dir: TempDir, bank: FakeBank, file: string): Promise<BankRequest[]> {
	const from = bank.requests.length;
	const parent = new Process(await reopen(dir, file), bank);
	await parent.endTurn();
	await parent.exit();
	return bank.requests.slice(from);
}

/** q1 answered; q2's retain held as `mode` says and stopped; a copy of the parent's file at the message `text`; qf. */
async function forkInsideHeldWindow(text: string, mode: HoldMode): Promise<ResendRun> {
	const dir = tempDir();
	const bank = new FakeBank();
	const first = new Process(newSession(dir), bank);
	first.userTurn("question one");
	await first.endTurn();
	const stopped = await holdAndStop(first, "question two", mode);
	return copyOfStoppedParent(dir, bank, stopped, sessionManager => entryIdOf(sessionManager, text));
}

/**
 * q1 answered; the leaf moved back to r1, so q1's marker is off the path of what follows; q2's
 * retain held (stored) and stopped; a copy of the parent's file at its leaf; qf.
 */
async function copyWithMarkerOffPath(): Promise<ResendRun> {
	const dir = tempDir();
	const bank = new FakeBank();
	const first = new Process(newSession(dir), bank);
	first.userTurn("question one");
	await first.endTurn();
	first.sessionManager.branch(entryIdOf(first.sessionManager, "reply to question one"));
	const stopped = await holdAndStop(first, "question two");
	return copyOfStoppedParent(dir, bank, stopped, sessionManager => {
		const leaf = sessionManager.getLeafId();
		if (!leaf) throw new Error("the parent's file has no leaf");
		return leaf;
	});
}

/**
 * q1 answered; q2 with no turn end; the leaf moved back to q2; q2's retain, whose window runs to
 * r2 at the file's end, held as `mode` says and stopped; a copy of the parent's file at q2's
 * pending record where the file holds one, else at q2; qf.
 */
async function copyWithoutWindowEnd(mode: HoldMode): Promise<ResendRun> {
	const dir = tempDir();
	const bank = new FakeBank();
	const first = new Process(newSession(dir), bank);
	first.userTurn("question one");
	await first.endTurn();
	first.userTurn("question two");
	first.sessionManager.branch(entryIdOf(first.sessionManager, "question two"));
	const held = bank.next(mode);
	first.emitEnd();
	await arrival(held, "the retain of question two");
	const file = sessionFileOf(first.sessionManager);
	await first.stop();
	return copyOfStoppedParent(
		dir,
		bank,
		{ request: heldRequest(held), file },
		sessionManager => newestPending(sessionManager.getEntries())?.id ?? entryIdOf(sessionManager, "question two"),
	);
}

/** A held retain the bank stored and one it did not, with the ending of each case's row name. */
const HELD_WINDOW_CASES: [mode: HoldMode, ending: string][] = [
	["store-and-hold", ", when the bank had stored it"],
	["drop-and-hold", ", when the bank had not stored it"],
];

/** How the parent's first window ended before the fork: held and stored, held and not stored, or answered. */
type FirstWindowEnd = HoldMode | "answered";

/** Each way the parent's first window ended, with the ending of each case's row name. */
const FIRST_WINDOW_CASES: [end: FirstWindowEnd, ending: string][] = [
	["store-and-hold", ""],
	["drop-and-hold", ", when the bank had not stored that window"],
	["answered", ", when that window was answered"],
];

interface FirstWindowRun extends Lifecycle, CopyTurn {
	replyOne: string;
}

/**
 * q1 and q2 with no turn end and no marker; the first retain, which sends [q2, r2], ends as
 * `end` says; a process reopens the parent's file with no turn and makes a copy at r1; on the
 * copy, qf, or a card's turn where the window was answered.
 */
async function forkBeforeFirstWindow(end: FirstWindowEnd): Promise<FirstWindowRun> {
	const dir = tempDir();
	const bank = new FakeBank();
	const first = new Process(newSession(dir), bank);
	first.userTurn("question one");
	let file: string;
	if (end === "answered") {
		first.userTurn("question two");
		await first.endTurn();
		file = sessionFileOf(first.sessionManager);
		await first.exit();
	} else {
		file = (await holdAndStop(first, "question two", end)).file;
	}
	const parent = new Process(await reopen(dir, file), bank);
	const replyOne = entryIdOf(parent.sessionManager, "reply to question one");
	const answered = end === "answered";
	const copy = await onCopy(dir, bank, await branchAt(parent, replyOne), omp =>
		answered ? omp.cardTurn("card one") : omp.userTurn("question in fork"),
	);
	return {
		bank,
		replyOne,
		...copy,
		mustHold: [
			...(end === "drop-and-hold" ? [] : turn("two")),
			...(answered ? ["reply to card one"] : turn("in fork")),
		],
		mayRepeat: [],
	};
}

interface ForkOfForkRun extends Lifecycle, CopyTurn {
	/** The request of the parent's retain, which the bank held when the parent stopped. */
	held: BankRequest;
	/** The requests of the process that resumed the parent's file after copy two's turn. */
	parentResumed: BankRequest[];
	/** Copy one's entries, as a process on its file opened them. */
	copyOne: StoredEntry[];
	replyOne: string;
	cardReply: string;
}

/**
 * q1 and q2 with no turn end and no marker; the leaf moved back to r1; card one's turn; the
 * retain of [q2, r2, card one's reply] held (stored) and stopped; copy one at that retain's
 * pending record where the parent's file holds one, else at card one's reply; a process on
 * copy one's file, with no turn, makes copy two at r1; card two's turn on copy two; then a
 * process resumes the parent's file and ends a turn with no new message.
 */
async function forkOfForkBeforeResend(): Promise<ForkOfForkRun> {
	const dir = tempDir();
	const bank = new FakeBank();
	const first = new Process(newSession(dir), bank);
	first.userTurn("question one");
	first.userTurn("question two");
	first.sessionManager.branch(entryIdOf(first.sessionManager, "reply to question one"));
	first.cardTurn("card one");
	const held = bank.next("store-and-hold");
	first.emitEnd();
	await arrival(held, "the retain of question two and card one's reply");
	const file = sessionFileOf(first.sessionManager);
	await first.stop();
	const parent = new Process(await reopen(dir, file), bank);
	const pendingId = newestPending(parent.sessionManager.getEntries())?.id;
	const replyOne = entryIdOf(parent.sessionManager, "reply to question one");
	const cardReply = entryIdOf(parent.sessionManager, "reply to card one");
	const onCopyOne = new Process(await reopen(dir, await branchAt(parent, pendingId ?? cardReply)), bank);
	const copyOne = onCopyOne.sessionManager.getEntries();
	const copyTwo = await onCopy(dir, bank, await branchAt(onCopyOne, replyOne), omp => omp.cardTurn("card two"));
	const parentResumed = await resumeParent(dir, bank, file);
	return {
		bank,
		held: heldRequest(held),
		parentResumed,
		copyOne,
		replyOne,
		cardReply,
		...copyTwo,
		mustHold: [...turn("two"), "reply to card one", "reply to card two"],
		mayRepeat: [],
	};
}
/**
 * q1 answered; `/memory enqueue` in flight while a card's turn is appended (the card message
 * hangs from enqueue's record); the leaf moved back to that record, a second `/memory enqueue`
 * held (stored) and stopped.
 */
async function enqueueAtMovedLeafAndStop(
	dir: TempDir,
	bank: FakeBank,
): Promise<{ file: string; secondPendingId: string | undefined }> {
	const omp = new Process(newSession(dir), bank);
	omp.userTurn("question one");
	await omp.endTurn();
	bank.blocking = true;
	const enqueued = omp.enqueue();
	omp.cardTurn("card one");
	bank.blocking = false;
	bank.release();
	await enqueued;
	const card = omp.sessionManager
		.getEntries()
		.find(entry => entry.type === "custom_message" && entry.customType === "notification-card");
	if (!card?.parentId) throw new Error("card message had no parent");
	omp.sessionManager.branch(card.parentId);
	const held = bank.next("store-and-hold");
	void omp.enqueue();
	await arrival(held, "the second enqueue");
	const file = sessionFileOf(omp.sessionManager);
	const secondPendingId = newestPending(omp.sessionManager.getEntries())?.id;
	await omp.stop();
	return { file, secondPendingId };
}

/** Stop from {@link enqueueAtMovedLeafAndStop}, resume with q3, fork at q3's parent, then two new turns in the copy. */
async function forkToEditAfterMovedEnqueue(): Promise<Lifecycle> {
	const dir = tempDir();
	const bank = new FakeBank();
	const { file } = await enqueueAtMovedLeafAndStop(dir, bank);
	const resumed = new Process(await reopen(dir, file), bank);
	resumed.userTurn("question three");
	await resumed.endTurn();
	const q3 = resumed.sessionManager.getEntry(entryIdOf(resumed.sessionManager, "question three"));
	if (!q3?.parentId) throw new Error("question three had no parent");
	const copyFile = await branchAt(resumed, q3.parentId);
	const fork = new Process(await reopen(dir, copyFile), bank);
	for (const text of ["question edited", "question after edit"]) {
		fork.userTurn(text);
		await fork.endTurn();
	}
	await fork.exit();
	return {
		bank,
		mustHold: [...turn("one"), "reply to card one", ...turn("three"), ...turn("edited"), ...turn("after edit")],
		mayRepeat: turn("one"),
	};
}

/** Stop from {@link enqueueAtMovedLeafAndStop}, fork directly at the second record, then two new turns in the copy. */
async function copyAtPassedOverRecord(): Promise<Lifecycle> {
	const dir = tempDir();
	const bank = new FakeBank();
	const { file, secondPendingId } = await enqueueAtMovedLeafAndStop(dir, bank);
	const parent = new Process(await reopen(dir, file), bank);
	const forkAt = secondPendingId ?? parent.sessionManager.getLeafId();
	if (!forkAt) throw new Error("the parent's file has no leaf");
	const copyFile = await branchAt(parent, forkAt);
	const fork = new Process(await reopen(dir, copyFile), bank);
	for (const text of ["question fork", "question fork two"]) {
		fork.userTurn(text);
		await fork.endTurn();
	}
	await fork.exit();
	return {
		bank,
		mustHold: [...turn("one"), "reply to card one", ...turn("fork"), ...turn("fork two")],
		mayRepeat: turn("one"),
	};
}

interface RefusedForkRun {
	/** Whether a request before the fork held `question two`: the parent's refused window. */
	refusedBeforeFork: boolean;
	/** The message texts of each request the process on the copy made, in order. */
	fromCopy: string[][];
	/** The message texts of every stored document, in one list. */
	stored: string[];
	/** The parent's file before the fork. */
	parentFile: string;
	/** The copy's file, after the process on it exited. */
	copyFile: string;
}

/**
 * q1 answered; every request that holds q2 refused with 413; q2; q3; a copy at the message `at`;
 * `exit()`; a process on the copy's file plays `inCopy`, then `exit()`.
 */
async function forkAfterRefusal(
	at: string,
	config: Partial<HindsightConfig>,
	inCopy: (copy: Process) => Promise<void>,
): Promise<RefusedForkRun> {
	const dir = tempDir();
	const bank = new FakeBank();
	vi.spyOn(logger, "warn").mockImplementation(() => {});
	const parent = new Process(newSession(dir), bank, config);
	parent.userTurn("question one");
	await parent.endTurn();
	bank.refuseStatus = request => (request.transcript.includes("question two") ? 413 : undefined);
	for (const n of ["two", "three"]) {
		parent.userTurn(`question ${n}`);
		await parent.endTurn();
	}
	await parent.sessionManager.flush();
	const parentFile = sessionFileOf(parent.sessionManager);
	const copyFile = await branchAt(parent, entryIdOf(parent.sessionManager, at));
	const from = bank.requests.length;
	const copy = new Process(await reopen(dir, copyFile), bank, config);
	await inCopy(copy);
	await copy.exit();
	const sent = bank.requests.map(request => messageTexts(request.transcript));
	return {
		refusedBeforeFork: sent.slice(0, from).some(texts => texts.includes("question two")),
		fromCopy: sent.slice(from),
		stored: bank.documentTexts().flat(),
		parentFile,
		copyFile,
	};
}

/** The entry ids that markers in `file` name when they say the bank refused their window. */
async function refusedMarkerNames(file: string): Promise<unknown[]> {
	return jsonLines(await textOf(file)).flatMap(entry => {
		const retain = customData(entry, RETAIN_MARKER);
		if (typeof retain === "object" && retain !== null && "refused" in retain && retain.refused === true) {
			return [namedEntryOf(retain)];
		}
		return [];
	});
}

/** The `firstEntryCodes` decoded from each refused `hindsight_retain` marker in `file`. */
async function refusedMarkerFirstIds(file: string): Promise<(string | undefined)[]> {
	return jsonLines(await textOf(file)).flatMap(entry => {
		const data = customData(entry, RETAIN_MARKER);
		if (typeof data !== "object" || data === null || !("refused" in data) || data.refused !== true) return [];
		return [
			"firstEntryCodes" in data && isCodes(data.firstEntryCodes)
				? String.fromCharCode(...data.firstEntryCodes)
				: undefined,
		];
	});
}

/** Writes two user turns with no Hindsight retain, so the session holds no marker. */
async function unmarkedTwoTurnSession(dir: TempDir): Promise<string> {
	const writer = new Process(newSession(dir), new FakeBank(), { autoRetain: false });
	writer.userTurn("question 1");
	writer.userTurn("question 2");
	const file = sessionFileOf(writer.sessionManager);
	await writer.exit();
	return file;
}

/** A copy of `file` up to the message `at`, made with no Hindsight process open. */
async function forkFile(dir: TempDir, file: string, at: string): Promise<string> {
	const sessionManager = await reopen(dir, file);
	const copyFile = sessionManager.createBranchedSession(entryIdOf(sessionManager, at));
	if (!copyFile) throw new Error(`branch at "${at}" produced no session file`);
	await sessionManager.flush();
	await sessionManager.close();
	return copyFile;
}

/** Runs `play` in a process on `file` with `config` and returns the message texts of each request it made. */
async function runOnFile(
	dir: TempDir,
	bank: FakeBank,
	file: string,
	config: Partial<HindsightConfig>,
	play: (process: Process) => Promise<void>,
): Promise<string[][]> {
	const from = bank.requests.length;
	const process = new Process(await reopen(dir, file), bank, config);
	await play(process);
	await process.exit();
	return bank.requests.slice(from).map(request => messageTexts(request.transcript));
}

/** In a copy: a card's turn, `/memory enqueue`, then a user turn. */
async function cardEnqueueAndTurn(copy: Process): Promise<void> {
	copy.cardTurn("card in copy");
	await copy.endTurn();
	await copy.enqueue();
	copy.userTurn("question in copy");
	await copy.endTurn();
}

/**
 * The copy's only request sends qf under the copy's own id; the parent's resume first sends its
 * held window again under its own document id and session_id, with the text it sent before the
 * stop; each message is in one document.
 */
function expectForkThenParentResend(run: ResendRun): void {
	expect(run.fromCopy.map(request => messageTexts(request.transcript))).toEqual([turn("in fork")]);
	expect(run.fromCopy.at(0)?.documentId?.startsWith(`${run.copySessionId}-`)).toBe(true);
	const resend = run.parentResumed.at(0);
	expect(resend?.documentId).toBe(run.held.documentId);
	expect(resend?.metadata?.session_id).toBe(run.held.metadata?.session_id);
	expect(resend?.transcript).toBe(run.held.transcript);
	expectEachOnce(run.bank, run.mustHold);
}

describe("Hindsight last-turn retain position", () => {
	beforeEach(startClock);
	afterEach(stopClock);

	it("a session resumed in a new process sends no message an earlier retain sent", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank);
		first.userTurn("question one");
		await first.endTurn();
		first.cardTurn("card one");
		await first.endTurn();
		expect(bank.sent()).toEqual([["question one", "reply to question one"]]);
		const file = sessionFileOf(first.sessionManager);
		await first.exit();

		const second = new Process(await reopen(dir, file), bank);
		await second.endTurn();

		expect(bank.sent()).toEqual([["question one", "reply to question one"], ["reply to card one"]]);
		expect(bank.documentTexts()).toEqual([["question one", "reply to question one"], ["reply to card one"]]);
		await second.exit();
	});

	it("a card's turn reaches the bank in the same process's next retain, with nothing earlier", async () => {
		const bank = new FakeBank();
		const process = new Process(newSession(tempDir()), bank);
		process.userTurn("question one");
		await process.endTurn();
		process.cardTurn("card one");
		await process.endTurn();
		process.userTurn("question two");
		await process.endTurn();

		expect(bank.sent()).toEqual([
			["question one", "reply to question one"],
			["reply to card one", "question two", "reply to question two"],
		]);
		expect(bank.documentTexts()).toEqual([
			["question one", "reply to question one"],
			["reply to card one", "question two", "reply to question two"],
		]);
		await process.exit();
	});

	it("a card's turn reaches the bank in the next process's retain", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank);
		first.userTurn("question one");
		await first.endTurn();
		first.cardTurn("card one");
		await first.endTurn();
		const file = sessionFileOf(first.sessionManager);
		await first.exit();

		const second = new Process(await reopen(dir, file), bank);
		second.userTurn("question two");
		await second.endTurn();

		expect(bank.sent()).toEqual([
			["question one", "reply to question one"],
			["reply to card one", "question two", "reply to question two"],
		]);
		await second.exit();
	});

	it("each retain moves the marker: a third retain sends only what the second did not", async () => {
		const bank = new FakeBank();
		const process = new Process(newSession(tempDir()), bank);
		process.userTurn("question one");
		await process.endTurn();
		process.userTurn("question two");
		await process.endTurn();
		process.userTurn("question three");
		await process.endTurn();

		expect(bank.sent()).toEqual([
			["question one", "reply to question one"],
			["question two", "reply to question two"],
			["question three", "reply to question three"],
		]);
		expect(bank.documentTexts()).toEqual([
			["question one", "reply to question one"],
			["question two", "reply to question two"],
			["question three", "reply to question three"],
		]);
		const markers = process.sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom" && entry.customType === "hindsight_retain");
		expect(markers).toHaveLength(3);
		await process.exit();
	});

	it("/clear keeps the position: the next retain sends only what came after the last one", async () => {
		const bank = new FakeBank();
		const process = new Process(newSession(tempDir()), bank);
		process.userTurn("question one");
		await process.endTurn();
		process.clear("provider-after-clear");
		process.cardTurn("card after clear");
		await process.endTurn();
		process.userTurn("question two");
		await process.endTurn();

		expect(bank.sent()).toEqual([
			["question one", "reply to question one"],
			["reply to card after clear"],
			["question two", "reply to question two"],
		]);
		expect(bank.documentTexts()).toEqual([
			["question one", "reply to question one"],
			["reply to card after clear"],
			["question two", "reply to question two"],
		]);
		expect(bank.retains[1].options?.metadata).toEqual({ session_id: "provider-after-clear" });
		await process.exit();
	});

	it("a fork keeps the position its parent reached, in this process and the next", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const process = new Process(newSession(dir), bank);
		process.userTurn("question one");
		await process.endTurn();
		const forked = await process.sessionManager.fork();
		if (!forked) throw new Error("fork made no file");
		process.state.setSessionId(process.sessionManager.getSessionId());
		process.state.resetConversationTracking();
		process.cardTurn("card in fork");
		await process.endTurn();
		expect(bank.sent()).toEqual([["question one", "reply to question one"], ["reply to card in fork"]]);
		await process.exit();

		const resumed = new Process(await reopen(dir, forked.newSessionFile), bank);
		resumed.cardTurn("second card in fork");
		await resumed.endTurn();
		expect(bank.sent()).toEqual([
			["question one", "reply to question one"],
			["reply to card in fork"],
			["reply to second card in fork"],
		]);
		expect(bank.documentTexts()).toEqual([
			["question one", "reply to question one"],
			["reply to card in fork"],
			["reply to second card in fork"],
		]);
		await resumed.exit();
	});

	it("a fork at a reply after its retain sends only what comes after it", async () => {
		const run = await forkAfterRetains("reply to question two");

		expect(run.bank.documentTexts()).toEqual([turn("one"), turn("two"), turn("in fork")]);
		expect(retainViews(entriesAfter(run.copied, run.forkedAt))).toContainEqual({
			marker: retainScope(),
			names: run.forkedAt,
		});
	});

	it("a fork at a message inside a retained window sends only what comes after it", async () => {
		const run = await forkAfterRetains("question two");

		expect(run.bank.documentTexts()).toEqual([turn("one"), turn("two"), turn("in fork")]);
		expect(retainViews(entriesAfter(run.copied, run.forkedAt))).toContainEqual({
			marker: retainScope(),
			names: run.forkedAt,
		});
	});

	it("a fork whose copy holds no message at or before the parent's position sends every copied message", async () => {
		const run = await forkAfterLeafReset();

		const scope = retainScope();
		expect(markerForms(entriesAfter(run.copied, run.forkedAt))).toContainEqual({
			scope,
			scopeCodes: codesOf(scope),
			lastEntryId: "",
			lastEntryCodes: [],
		});
		const first = run.fromCopy.at(0);
		expect(messageTexts(first?.transcript ?? "")).toEqual([...turn("two"), ...turn("in fork")]);
		expect(first?.documentId?.startsWith(`${run.copySessionId}-`)).toBe(true);
		expect(run.bank.documentTexts()).toEqual([turn("one"), [...turn("two"), ...turn("in fork")]]);
	});

	it("a session switch reads the position of the session switched to", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const other = new Process(newSession(dir), bank);
		other.userTurn("other question");
		await other.endTurn();
		const otherFile = sessionFileOf(other.sessionManager);
		await other.exit();

		const process = new Process(newSession(dir), bank);
		process.userTurn("question one");
		await process.endTurn();
		const firstFile = sessionFileOf(process.sessionManager);
		await process.sessionManager.flush();
		await process.sessionManager.setSessionFile(otherFile);
		process.state.setSessionId(process.sessionManager.getSessionId());
		process.state.resetConversationTracking();
		process.cardTurn("card in other");
		await process.endTurn();
		await process.sessionManager.flush();
		await process.sessionManager.setSessionFile(firstFile);
		process.state.setSessionId(process.sessionManager.getSessionId());
		process.state.resetConversationTracking();
		process.cardTurn("card back home");
		await process.endTurn();

		expect(bank.sent()).toEqual([
			["other question", "reply to other question"],
			["question one", "reply to question one"],
			["reply to card in other"],
			["reply to card back home"],
		]);
		expect(bank.documentTexts()).toEqual([
			["other question", "reply to other question"],
			["question one", "reply to question one"],
			["reply to card in other"],
			["reply to card back home"],
		]);
		await process.exit();
	});

	it("/memory enqueue sends from the entry after the marker when that is earlier than its window, then moves the marker", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const process = new Process(newSession(dir), bank);
		process.userTurn("question one");
		await process.endTurn();
		bank.failing = true;
		process.userTurn("question two");
		await process.endTurn();
		process.cardTurn("card one");
		await process.endTurn();
		process.userTurn("question three");
		await process.endTurn();
		bank.failing = false;
		await process.enqueue();
		// Enqueue resends its own window on purpose, and the marker it moved holds.
		await process.enqueue();
		const file = sessionFileOf(process.sessionManager);
		await process.exit();

		const resumed = new Process(await reopen(dir, file), bank);
		resumed.cardTurn("card two");
		await resumed.endTurn();

		// The failed window goes again as it was, then enqueue's own window, which starts after it.
		expect(bank.sent()).toEqual([
			["question one", "reply to question one"],
			["question two", "reply to question two"],
			["reply to card one", "question three", "reply to question three"],
			["question three", "reply to question three"],
			["reply to card two"],
		]);
		expect(bank.documentTexts()).toEqual([
			["question one", "reply to question one"],
			["question two", "reply to question two"],
			["reply to card one", "question three", "reply to question three"],
			["question three", "reply to question three"],
			["reply to card two"],
		]);
		await resumed.exit();
	});

	it("two turn ends at once send the window once, and a turn appended meanwhile goes in the next retain", async () => {
		const bank = new FakeBank();
		const process = new Process(newSession(tempDir()), bank);
		bank.blocking = true;
		process.userTurn("question one");
		process.emitEnd();
		process.emitEnd();
		await settle();
		process.userTurn("question two");
		process.emitEnd();
		await settle();
		bank.blocking = false;
		bank.release();
		await process.retainsSettled();

		expect(bank.maxInFlight).toBe(1);
		expect(bank.sent()).toEqual([
			["question one", "reply to question one"],
			["question two", "reply to question two"],
		]);
		await process.exit();
	});

	it("a session with no marker sends its last turn once, as before markers existed", async () => {
		const dir = tempDir();
		const legacy = newSession(dir);
		const writer = new Process(legacy, new FakeBank(), { autoRetain: false });
		writer.userTurn("old question one");
		writer.userTurn("old question two");
		writer.cardTurn("old card");
		const file = sessionFileOf(legacy);
		await writer.exit();

		const bank = new FakeBank();
		const first = new Process(await reopen(dir, file), bank);
		await first.endTurn();
		await first.exit();
		const second = new Process(await reopen(dir, file), bank);
		second.cardTurn("new card");
		await second.endTurn();

		expect(bank.sent()).toEqual([
			["old question two", "reply to old question two", "reply to old card"],
			["reply to new card"],
		]);
		expect(bank.documentTexts()).toEqual([
			["old question two", "reply to old question two", "reply to old card"],
			["reply to new card"],
		]);
		await second.exit();
	});

	it("a session's first retain keeps the turns that came before its first user message", async () => {
		const bank = new FakeBank();
		const process = new Process(newSession(tempDir()), bank);
		process.cardTurn("opening card");
		await process.endTurn();
		process.userTurn("question one");
		await process.endTurn();

		expect(bank.sent()).toEqual([["reply to opening card", "question one", "reply to question one"]]);
		await process.exit();
	});

	it("retainOverlapTurns repeats that many user turns from before the marker", async () => {
		const bank = new FakeBank();
		const process = new Process(newSession(tempDir()), bank, { retainOverlapTurns: 1 });
		process.userTurn("question one");
		await process.endTurn();
		process.cardTurn("card one");
		await process.endTurn();
		process.userTurn("question two");
		await process.endTurn();

		expect(bank.sent()).toEqual([
			["question one", "reply to question one"],
			["question one", "reply to question one", "reply to card one", "question two", "reply to question two"],
		]);
		expect(bank.documentTexts()).toEqual([
			["question one", "reply to question one"],
			["question one", "reply to question one", "reply to card one", "question two", "reply to question two"],
		]);
		await process.exit();
	});

	it("a marker counts only for its own bank scope: another bank starts from the last turn", async () => {
		const bank = new FakeBank();
		const process = new Process(newSession(tempDir()), bank);
		process.userTurn("question one");
		await process.endTurn();
		process.cardTurn("card one");
		await process.endTurn();
		process.state.bankId = "other-bank";
		process.userTurn("question two");
		await process.endTurn();

		expect(bank.sent()).toEqual([
			["question one", "reply to question one"],
			["question two", "reply to question two"],
		]);
		await process.exit();
	});

	it("the marker's scope holds nothing derived from the API token", async () => {
		// The marker is written into the session, which is stored, copied and read wherever the transcript is.
		const tokens = ["hsk-first-account-token", "hsk-second-account-token"];
		const scopes: unknown[] = [];
		for (const token of tokens) {
			const process = new Process(newSession(tempDir()), new FakeBank(), { hindsightApiToken: token });
			process.userTurn("question one");
			await process.endTurn();
			const markers = process.sessionManager
				.getEntries()
				.flatMap(entry => (entry.type === "custom" && entry.customType === "hindsight_retain" ? [entry.data] : []));
			expect(markers).toHaveLength(1);
			const data = markers[0];
			if (!data || typeof data !== "object" || !("scope" in data)) throw new Error("the marker has no scope");
			scopes.push(data.scope);
			const file = sessionFileOf(process.sessionManager);
			await process.exit();
			const text = await Bun.file(file).text();
			const hash = Bun.hash(token);
			for (const derived of [token, hash.toString(16), hash.toString(36), hash.toString(10)]) {
				expect(text).not.toContain(derived);
			}
		}
		// A field derived from the token in any form differs between the two accounts.
		expect(scopes[0]).toBe(scopes[1]);
	});

	it("the marker's server drops its userinfo and every trailing slash, so the position counts when the URL gains a slash", async () => {
		// Two URLs of one server that differ only by userinfo and by trailing slashes.
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, { hindsightApiUrl: "http://localhost:8888" });
		first.userTurn("question one");
		await first.endTurn();
		first.cardTurn("card one");
		await first.endTurn();
		const file = sessionFileOf(first.sessionManager);
		await first.exit();
		const second = new Process(await reopen(dir, file), bank, {
			hindsightApiUrl: "http://user:pass@localhost:8888///",
		});
		await second.endTurn();
		const forms = markerForms(second.sessionManager.getEntries());
		await second.exit();

		expect(bank.sent()).toEqual([turn("one"), ["reply to card one"]]);
		const scope = retainScope({ hindsightApiUrl: "http://localhost:8888" });
		expect(forms.map(form => [form.scope, form.scopeCodes])).toEqual([
			[scope, codesOf(scope)],
			[scope, codesOf(scope)],
		]);
	});

	it("a marker of the earlier scope format (with a token hash) reads as none: today's window once, then the new marker", async () => {
		const dir = tempDir();
		const token = "hsk-first-account-token";
		const writer = new Process(newSession(dir), new FakeBank(), { autoRetain: false, hindsightApiToken: token });
		writer.userTurn("old question one");
		writer.userTurn("old question two");
		writer.userTurn("old question three");
		const lastEntryId = writer.sessionManager.getEntries().at(-1)?.id;
		if (!lastEntryId) throw new Error("no entry");
		writer.sessionManager.appendCustomEntry("hindsight_retain", {
			version: 1,
			scope: JSON.stringify(["hindsight", "http://localhost:8888", Bun.hash(token).toString(16), "bank", []]),
			lastEntryId,
		});
		const file = sessionFileOf(writer.sessionManager);
		await writer.exit();

		const bank = new FakeBank();
		const resumed = new Process(await reopen(dir, file), bank, { hindsightApiToken: token });
		await resumed.endTurn();
		// A card turn alone starts no retain (the turn gate is unchanged); the next user turn's retain sends it.
		resumed.cardTurn("new card");
		await resumed.endTurn();
		resumed.userTurn("new question");
		await resumed.endTurn();

		expect(bank.sent()).toEqual([
			["old question three", "reply to old question three"],
			["reply to new card", "new question", "reply to new question"],
		]);
		await resumed.exit();
	});

	it("full-session mode neither reads nor writes a marker", async () => {
		const bank = new FakeBank();
		const process = new Process(newSession(tempDir()), bank, { retainMode: "full-session" });
		process.userTurn("question one");
		await process.endTurn();
		process.userTurn("question two");
		await process.endTurn();

		expect(bank.sent()).toEqual([
			["question one", "reply to question one"],
			["question one", "reply to question one", "question two", "reply to question two"],
		]);
		expect(
			process.sessionManager
				.getEntries()
				.some(entry => entry.type === "custom" && entry.customType === "hindsight_retain"),
		).toBe(false);
		expect(
			process.sessionManager
				.getEntries()
				.some(entry => entry.type === "custom" && entry.customType === "hindsight_retain_pending"),
		).toBe(false);
		await process.exit();
	});
});

describe("Hindsight retain stopped between its send and its marker", () => {
	beforeEach(startClock);
	afterEach(stopClock);

	it("a stop after the bank stored a retain leaves each message in one document", async () => {
		const run = await stopAfterSend("store-and-hold");

		expect(run.bank.documentTexts()).toEqual([turn("one"), turn("two"), turn("three")]);
	});

	it("a stop after the bank stored a retain sends that window again under its document id, with the same text and metadata", async () => {
		const run = await stopAfterSend("store-and-hold");

		// Set on the first send, so two missing values cannot compare equal below.
		expect(run.held.context).toBe("omp");
		expect(run.held.timestamp).toBeInstanceOf(Date);
		const resend = run.resumed.at(0);
		expect(resend?.documentId).toBe(run.held.documentId);
		expect(resend?.transcript).toBe(run.held.transcript);
		expect(resend?.context).toBe(run.held.context);
		const resendTime = resend?.timestamp instanceof Date ? resend.timestamp.getTime() : undefined;
		expect(resendTime).toBe(run.held.timestamp instanceof Date ? run.held.timestamp.getTime() : undefined);
		expect(resend?.metadata).toEqual(run.held.metadata);
	});

	it("a stop after a send the bank did not store sends that window after the resume, so no message is missing", async () => {
		const run = await stopAfterSend("drop-and-hold");

		expectEachOnce(run.bank, run.mustHold);
	});

	it("a stop after an answered retain sends only what came after it", async () => {
		const run = await stopAfterAnswer();

		expectEachOnce(run.bank, run.mustHold);
		const ids = run.bank.requests.map(request => request.documentId);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("a stop after the bank stored a window of more than 500,000 characters sends it again whole, with the first send's text", async () => {
		const long = "0123456789".repeat(60_000);
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank);
		first.userTurn("question one");
		await first.endTurn();
		const held = bank.next("store-and-hold");
		first.sessionManager.appendMessage({ role: "user", content: long, timestamp: Date.now() });
		first.reply("reply to the long question");
		first.emitEnd();
		await arrival(held, "the retain of the long question");
		const file = sessionFileOf(first.sessionManager);
		await first.stop();
		const resumedFrom = bank.requests.length;
		const second = new Process(await reopen(dir, file), bank);
		second.userTurn("question three");
		await second.endTurn();
		await second.exit();

		const sent = heldRequest(held);
		const resend = bank.requests.at(resumedFrom);
		expect(sent.transcript.length).toBeGreaterThan(600_000);
		expect(resend?.documentId).toBe(sent.documentId);
		// Lengths first: a failure then prints two numbers, not two texts of 600,000 characters.
		expect(resend?.transcript.length).toBe(sent.transcript.length);
		expect(resend?.transcript === sent.transcript).toBe(true);
		// The long text whole by name, any other text cut to 100 characters.
		const documents = bank
			.documentTexts()
			.map(document => document.map(text => (text === long ? "the long question, whole" : text.slice(0, 100))));
		expect(documents).toEqual([
			turn("one"),
			["the long question, whole", "reply to the long question"],
			turn("three"),
		]);
	});

	it.each([400, 413, 422])(
		"a window the bank refuses with %d is logged and passed over, and the next turn reaches the bank",
		async status => {
			const dir = tempDir();
			const bank = new FakeBank();
			const first = new Process(newSession(dir), bank);
			first.userTurn("question one");
			await first.endTurn();
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const refused = bank.next(`status:${status}`);
			first.userTurn("question two");
			await first.endTurn();
			await arrival(refused, "the retain of question two");
			const refusedFrom = bank.requests.length;
			bank.refuseStatus = request => (request.transcript.includes("question two") ? status : undefined);
			first.userTurn("question three");
			await first.endTurn();
			const file = sessionFileOf(first.sessionManager);
			await first.exit();
			const second = new Process(await reopen(dir, file), bank);
			second.userTurn("question four");
			await second.endTurn();
			await second.exit();

			expect(bank.documentTexts()).toEqual([turn("one"), turn("three"), turn("four")]);
			expect(bank.requests.slice(refusedFrom).map(request => messageTexts(request.transcript))).toEqual([
				turn("three"),
				turn("four"),
			]);
			const documentId = heldRequest(refused).documentId;
			const logged = warn.mock.calls.some(([, context]) => {
				const values = typeof context === "object" && context !== null ? Object.values(context) : [];
				return values.includes(documentId) && (values.includes(status) || values.includes(String(status)));
			});
			const named = "a warning names the status and the document id";
			expect(logged ? named : `${named}; the warnings: ${Bun.inspect(warn.mock.calls)}`).toBe(named);
		},
	);

	it("with retainOverlapTurns 2, a window the bank refuses is not sent again as overlap, and every later message reaches the bank", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, { retainEveryNTurns: 3, retainOverlapTurns: 2 });
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		bank.refuseStatus = request => (request.transcript.includes("question six") ? 413 : undefined);
		const names = ["1", "2", "3", "4", "5", "six", "7", "8", "9", "10", "11", "12"];
		for (const n of names) {
			omp.userTurn(`question ${n}`);
			await omp.endTurn();
		}
		await omp.exit();

		const sent = bank.requests.map(request => messageTexts(request.transcript));
		const refusedAt = sent.findIndex(texts => texts.includes("question six"));
		expect(refusedAt).toBeGreaterThanOrEqual(0);
		expect(sent.slice(refusedAt + 1).filter(texts => texts.includes("question six"))).toEqual([]);
		const stored = bank.documentTexts().flat();
		const passedOver = [...turn("4"), ...turn("5"), ...turn("six")];
		const missing = names.flatMap(n => turn(n)).filter(text => !passedOver.includes(text) && !stored.includes(text));
		expect(missing).toEqual([]);
		expect(stored).toContain("question 7");
		expect(stored).toContain("reply to question 7");
	});

	it("a /memory enqueue after a refused window and a card's turn sends the card's reply once", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, { retainEveryNTurns: 1, retainOverlapTurns: 0 });
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		omp.userTurn("question one");
		await omp.endTurn();
		bank.refuseStatus = request => (request.transcript.includes("question two") ? 413 : undefined);
		omp.userTurn("question two");
		await omp.endTurn();
		omp.cardTurn("card one");
		await omp.endTurn();
		await omp.enqueue();
		omp.userTurn("question three");
		await omp.endTurn();
		await omp.exit();

		const stored = bank.documentTexts();
		expect(stored.flat().filter(text => text === "reply to card one")).toEqual(["reply to card one"]);
		const sent = bank.requests.map(request => messageTexts(request.transcript));
		const refusedAt = sent.findIndex(texts => texts.includes("question two"));
		expect(refusedAt).toBeGreaterThanOrEqual(0);
		expect(sent.slice(refusedAt + 1).filter(texts => texts.includes("question two"))).toEqual([]);
		expect(stored).toContainEqual(turn("three"));
	});

	for (const at of ["reply to question two", "question two"]) {
		it(`a fork inside a refused window keeps the refusal: its enqueue does not send that window again, when the fork is at ${at}`, async () => {
			const run = await forkAfterRefusal(at, { retainEveryNTurns: 1, retainOverlapTurns: 0 }, cardEnqueueAndTurn);

			expect(run.refusedBeforeFork).toBe(true);
			expect(run.fromCopy.filter(texts => texts.includes("question two"))).toEqual([]);
			expect(run.stored).toEqual(expect.arrayContaining(["reply to card in copy", ...turn("in copy")]));
		});
	}

	it("a fork inside a refused window keeps the refusal: its overlap turns do not reach back into that window", async () => {
		const run = await forkAfterRefusal(
			"reply to question two",
			{ retainEveryNTurns: 1, retainOverlapTurns: 2 },
			async copy => {
				copy.userTurn("question in copy");
				await copy.endTurn();
			},
		);

		expect(run.refusedBeforeFork).toBe(true);
		expect(run.fromCopy.filter(texts => texts.includes("question two"))).toEqual([]);
		expect(run.stored).toEqual(expect.arrayContaining(turn("in copy")));
	});

	it("a fork after a refused window keeps the refusal through the marker it copies", async () => {
		// With one overlap turn, the copy's enqueue reaches back two user turns: to q2 without the floor.
		const run = await forkAfterRefusal(
			"reply to question three",
			{ retainEveryNTurns: 1, retainOverlapTurns: 1 },
			cardEnqueueAndTurn,
		);

		expect(run.refusedBeforeFork).toBe(true);
		expect(run.fromCopy.filter(texts => texts.includes("question two"))).toEqual([]);
		expect(run.stored).toEqual(expect.arrayContaining(["reply to card in copy", ...turn("in copy")]));
	});

	it("a fork before a refused window keeps no refusal: its enqueue still sends its window", async () => {
		// The copy ends at r1, before the refused [q2, r2]: its enqueue sends its own last turn again.
		const run = await forkAfterRefusal(
			"reply to question one",
			{ retainEveryNTurns: 1, retainOverlapTurns: 0 },
			copy => copy.enqueue(),
		);

		expect(run.refusedBeforeFork).toBe(true);
		expect(await refusedMarkerNames(run.parentFile)).toHaveLength(1);
		expect(await refusedMarkerNames(run.copyFile)).toEqual([]);
		expect(run.fromCopy).toEqual([turn("one")]);
	});

	it("a fork before a refused window keeps no refusal: its overlap turns are not cut", async () => {
		const config = { retainEveryNTurns: 3, retainOverlapTurns: 2 };
		const dir = tempDir();
		const bank = new FakeBank();
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		bank.refuseStatus = request => (request.transcript.includes("question 9") ? 413 : undefined);
		const parent = new Process(newSession(dir), bank, config);
		for (let n = 1; n <= 9; n++) {
			parent.userTurn(`question ${n}`);
			await parent.endTurn();
		}
		// The parent's windows: [q1..r3] and [q2..r6] answered, [q5..r9] refused. The copy ends at r4, before q5.
		await parent.sessionManager.flush();
		const parentFile = sessionFileOf(parent.sessionManager);
		const copyFile = await branchAt(parent, entryIdOf(parent.sessionManager, "reply to question 4"));
		const from = bank.requests.length;
		const copy = new Process(await reopen(dir, copyFile), bank, config);
		copy.userTurn("question c1");
		await copy.endTurn();
		await copy.exit();

		const sent = bank.requests.map(request => messageTexts(request.transcript));
		expect(sent.slice(0, from).some(texts => texts.includes("question 9"))).toBe(true);
		expect(await refusedMarkerNames(parentFile)).toHaveLength(1);
		expect(await refusedMarkerNames(copyFile)).toEqual([]);
		// The copy's fifth user turn starts its first retain, led by two overlap turns from before the fork.
		expect(sent.slice(from)).toEqual([[...turn("3"), ...turn("4"), ...turn("c1")]]);
	});

	it("a fork before a scope's first last-turn window that the bank refused keeps no refusal: its enqueue sends its window", async () => {
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const config = { retainEveryNTurns: 1, retainOverlapTurns: 0 };
		const dir = tempDir();
		const file = await unmarkedTwoTurnSession(dir);
		const bank = new FakeBank();
		bank.refuseStatus = request => (request.transcript.includes("question 3") ? 413 : undefined);
		const parentSent = await runOnFile(dir, bank, file, config, async parent => {
			parent.userTurn("question 3");
			await parent.endTurn();
			parent.userTurn("question 4");
			await parent.endTurn();
		});

		const parentManager = await reopen(dir, file);
		const q3Id = entryIdOf(parentManager, "question 3");
		await parentManager.close();
		const copyFile = await forkFile(dir, file, "reply to question 2");
		const copySent = await runOnFile(dir, bank, copyFile, config, copy => copy.enqueue());

		expect(parentSent.some(texts => texts.includes("question 3"))).toBe(true);
		expect(await refusedMarkerNames(file)).toHaveLength(1);
		expect(await refusedMarkerFirstIds(file)).toEqual([q3Id]);
		expect(await refusedMarkerNames(copyFile)).toEqual([]);
		expect(copySent).toEqual([turn("2")]);
	});

	it("a fork of a fork before a refused last-turn window keeps no refusal: its enqueue sends its window", async () => {
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const config = { retainEveryNTurns: 1, retainOverlapTurns: 0 };
		const dir = tempDir();
		const file = await unmarkedTwoTurnSession(dir);
		const bank = new FakeBank();
		bank.refuseStatus = request => (request.transcript.includes("question 3") ? 413 : undefined);
		await runOnFile(dir, bank, file, config, async parent => {
			parent.userTurn("question 3");
			await parent.endTurn();
			parent.userTurn("question 4");
			await parent.endTurn();
		});

		const copy1 = await forkFile(dir, file, "reply to question 4");
		const copy2 = await forkFile(dir, copy1, "reply to question 2");
		const copy2Sent = await runOnFile(dir, bank, copy2, config, copy => copy.enqueue());

		expect(await refusedMarkerNames(copy1)).toHaveLength(1);
		expect(await refusedMarkerNames(copy2)).toEqual([]);
		expect(copy2Sent).toEqual([turn("2")]);
	});

	it("a fork of a copy made inside a refused window keeps no refusal before that window: its enqueue sends its window", async () => {
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const config = { retainEveryNTurns: 1, retainOverlapTurns: 0 };
		const dir = tempDir();
		const file = await unmarkedTwoTurnSession(dir);
		const bank = new FakeBank();
		bank.refuseStatus = request => (request.transcript.includes("question 3") ? 413 : undefined);
		await runOnFile(dir, bank, file, config, async parent => {
			parent.userTurn("question 3");
			await parent.endTurn();
			parent.userTurn("question 4");
			await parent.endTurn();
		});

		const copy1 = await forkFile(dir, file, "question 3");
		const copy1Manager = await reopen(dir, copy1);
		const q3Id = entryIdOf(copy1Manager, "question 3");
		await copy1Manager.close();
		const copy2 = await forkFile(dir, copy1, "reply to question 2");
		const copy2Sent = await runOnFile(dir, bank, copy2, config, copy => copy.enqueue());

		expect(await refusedMarkerNames(copy1)).toEqual([q3Id]);
		expect(await refusedMarkerFirstIds(copy1)).toEqual([q3Id]);
		expect(await refusedMarkerNames(copy2)).toEqual([]);
		expect(copy2Sent).toEqual([turn("2")]);
	});

	it("a resend refused after a stop stores the window's first entry on the refused marker, so a fork before it keeps no refusal", async () => {
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const config = { retainEveryNTurns: 1, retainOverlapTurns: 0 };
		const dir = tempDir();
		const file = await unmarkedTwoTurnSession(dir);
		const bank = new FakeBank();
		const first = new Process(await reopen(dir, file), bank, config);
		await holdAndStop(first, "question 3", "drop-and-hold");

		bank.refuseStatus = request => (request.transcript.includes("question 3") ? 413 : undefined);
		await runOnFile(dir, bank, file, config, async resumed => {
			resumed.userTurn("question 4");
			await resumed.endTurn();
		});

		const resumedManager = await reopen(dir, file);
		const q3Id = entryIdOf(resumedManager, "question 3");
		await resumedManager.close();
		const directFork = await forkFile(dir, file, "reply to question 2");
		const directSent = await runOnFile(dir, bank, directFork, config, copy => copy.enqueue());
		const copy1 = await forkFile(dir, file, "reply to question 4");
		const copy2 = await forkFile(dir, copy1, "reply to question 2");
		const copy2Sent = await runOnFile(dir, bank, copy2, config, copy => copy.enqueue());

		expect(await refusedMarkerNames(file)).toHaveLength(1);
		expect(await refusedMarkerFirstIds(file)).toEqual([q3Id]);
		expect(await refusedMarkerNames(directFork)).toEqual([]);
		expect(directSent).toEqual([turn("2")]);
		expect(await refusedMarkerNames(copy1)).toHaveLength(1);
		expect(await refusedMarkerNames(copy2)).toEqual([]);
		expect(copy2Sent).toEqual([turn("2")]);
	});

	it("a window answered 500 is sent again by the next retain, under its document id", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank);
		omp.userTurn("question one");
		await omp.endTurn();
		const failed = bank.next("status:500");
		omp.userTurn("question two");
		await omp.endTurn();
		await arrival(failed, "the retain of question two");
		const failedFrom = bank.requests.length;
		omp.userTurn("question three");
		await omp.endTurn();
		await omp.exit();

		const after = bank.requests.slice(failedFrom);
		expect(after.at(0)?.documentId).toBe(heldRequest(failed).documentId);
		expect(after.map(request => messageTexts(request.transcript))).toEqual([turn("two"), turn("three")]);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it("with retainOverlapTurns 2, a resend leaves no document of overlap turns alone", async () => {
		const overlap = { retainOverlapTurns: 2 };
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, overlap);
		first.userTurn("question one");
		await first.endTurn();
		const { request: held, file } = await holdAndStop(first, "question two");
		const resumedFrom = bank.requests.length;
		const second = new Process(await reopen(dir, file), bank, overlap);
		await second.endTurn();
		await second.exit();

		const documents = bank.documentTexts();
		const overlapAlone = documents.filter((document, index) =>
			document.every(text => documents.slice(0, index).some(earlier => earlier.includes(text))),
		);
		expect(overlapAlone).toEqual([]);
		expect(bank.requests.slice(resumedFrom).map(request => request.documentId)).toEqual([held.documentId]);
		expect(documents).toEqual([turn("one"), [...turn("one"), ...turn("two")]]);
	});

	it("the pending record is in the session file before the bank receives the retain", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank);
		omp.userTurn("question one");
		await omp.endTurn();
		const file = sessionFileOf(omp.sessionManager);
		const read = Promise.withResolvers<string>();
		bank.onRequest = async () => {
			read.resolve(await textOf(file));
		};
		omp.userTurn("question two");
		await omp.endTurn();
		const text = await read.promise;
		await settle();
		await omp.exit();

		const request = bank.requests.at(1);
		const records = pendingRecords(jsonLines(text)).map(record => ({
			documentTime: record.documentTime,
			sessionId: String.fromCharCode(...record.sessionIdCodes),
		}));
		expect<unknown[]>(records).toContainEqual({
			documentTime: documentNumber(request?.documentId),
			sessionId: request?.metadata?.session_id,
		});
	});

	it("a flush that fails sends nothing, and the next retain sends that window once", async () => {
		const run = await failedFlush();

		expect(run.duringFailure).toEqual([]);
		expect(run.pendingId).toBeDefined();
		expect(run.after.at(0)?.documentId).toBe(run.pendingId);
		expect(run.after.map(request => messageTexts(request.transcript))).toEqual([turn("two"), turn("three")]);
		expectEachOnce(run.bank, run.mustHold);
	});

	it("two stops in a row still leave the window in one document", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank);
		first.userTurn("question one");
		await first.endTurn();
		const { request: held, file } = await holdAndStop(first, "question two");
		const second = new Process(await reopen(dir, file), bank);
		const again = bank.next("store-and-hold");
		second.emitEnd();
		await arrival(again, "the resend of question two");
		await second.stop();
		const resumedFrom = bank.requests.length;
		const third = new Process(await reopen(dir, file), bank);
		third.userTurn("question three");
		await third.endTurn();
		await third.exit();

		expect(bank.documentTexts()).toEqual([turn("one"), turn("two"), turn("three")]);
		expect([heldRequest(again).documentId, bank.requests.at(resumedFrom)?.documentId]).toEqual([
			held.documentId,
			held.documentId,
		]);
	});

	it("a fork copied while a retain was held leaves each message in one document, when the bank had stored it", async () => {
		const run = await forkWhileHeld("store-and-hold");

		expectEachOnce(run.bank, run.mustHold);
	});

	it("a fork copied while a retain was held leaves each message in one document, when the bank had not stored it", async () => {
		const run = await forkWhileHeld("drop-and-hold");

		expectEachOnce(run.bank, run.mustHold);
	});

	it("a fork copied while a retain was held sends that window under the parent's document id and metadata", async () => {
		const run = await forkWhileHeld("store-and-hold");

		const [resend, next] = run.fromFork;
		expect(resend?.documentId).toBe(run.held.documentId);
		expect(resend?.metadata?.session_id).toBe(run.held.metadata?.session_id);
		expect(next?.documentId?.startsWith(`${run.forkSessionId}-`)).toBe(true);
		expect(next?.metadata?.session_id).toBe(run.forkSessionId);
		expect(messageTexts(next?.transcript ?? "")).toEqual(turn("in fork"));
	});

	it("a whole-file fork during a send's flush sends nothing in the new file, and each message stays in one document", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const omp = new Process(newSession(dir), bank);
		omp.userTurn("question one");
		await omp.endTurn();
		const parentFile = sessionFileOf(omp.sessionManager);
		const flush = omp.sessionManager.flush.bind(omp.sessionManager);
		vi.spyOn(omp.sessionManager, "flush").mockImplementationOnce(async () => {
			await flush();
			await omp.sessionManager.fork();
		});
		const from = bank.requests.length;
		omp.userTurn("question two");
		await omp.endTurn();
		const duringFork = bank.requests.slice(from);
		const forkFile = sessionFileOf(omp.sessionManager);
		const forkMarkers = markersIn(omp.sessionManager);
		// What the session does after a fork: the state takes the fork's id and resets its counters.
		omp.state.setSessionId(omp.sessionManager.getSessionId());
		omp.state.resetConversationTracking();
		omp.userTurn("question three");
		await omp.endTurn();
		await omp.exit();
		await resumeParent(dir, bank, parentFile);

		expect(forkFile).not.toBe(parentFile);
		expect(duringFork).toEqual([]);
		// q1's marker, copied; none of q2's send.
		expect(forkMarkers).toBe(1);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it("a pending record whose last entry the file no longer holds is passed over, and nothing after the marker is skipped", async () => {
		const run = await pendingRecordGone();

		expect(run.bank.requests.map(request => request.documentId)).not.toContain(run.goneId);
		expect(run.bank.documentTexts()).toEqual([turn("one"), turn("two")]);
	});

	it("/memory enqueue after a stop sends the stopped window under its id, then its own window", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank);
		first.userTurn("question one");
		await first.endTurn();
		const { request: held, file } = await holdAndStop(first, "question two");
		const resumedFrom = bank.requests.length;
		const second = new Process(await reopen(dir, file), bank);
		second.cardTurn("card one");
		await second.enqueue();
		await second.exit();

		const [resend, forced] = bank.requests.slice(resumedFrom);
		expect(resend?.documentId).toBe(held.documentId);
		expect(messageTexts(resend?.transcript ?? "")).toEqual(turn("two"));
		expect(messageTexts(forced?.transcript ?? "")).toContain("reply to card one");
	});

	it("with retainOverlapTurns 1, a stopped window is sent again as it was, and the next window steps back one user turn once", async () => {
		const overlap = { retainOverlapTurns: 1 };
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, overlap);
		first.userTurn("question one");
		await first.endTurn();
		const { request: held, file } = await holdAndStop(first, "question two");
		const resumedFrom = bank.requests.length;
		const second = new Process(await reopen(dir, file), bank, overlap);
		second.userTurn("question three");
		await second.endTurn();
		await second.exit();

		const resumed = bank.requests.slice(resumedFrom);
		expect(resumed.map(request => messageTexts(request.transcript))).toEqual([
			[...turn("one"), ...turn("two")],
			[...turn("two"), ...turn("three")],
		]);
		expect(resumed.at(0)?.documentId).toBe(held.documentId);
	});

	it("a session switch during the flush sends nothing from the file it left, and that file's next retain sends the window once", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const otherFile = await otherSession(dir);
		const omp = new Process(newSession(dir), bank);
		omp.userTurn("question one");
		await omp.endTurn();
		const firstFile = sessionFileOf(omp.sessionManager);
		const whileOther = requestsWhileOn(bank, omp.sessionManager, otherFile);
		switchDuringNextFlush(omp.sessionManager, otherFile);
		omp.userTurn("question two");
		await omp.endTurn();
		await switchTo(omp, firstFile);
		omp.userTurn("question three");
		await omp.endTurn();
		await omp.exit();

		expect(whileOther).toEqual([]);
		expect(bank.sent()).toEqual([turn("one"), turn("two"), turn("three")]);
	});

	it("a session switch during the flush before a resend sends nothing from the file it left, and that file's next retain sends the window once", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const otherFile = await otherSession(dir);
		const first = new Process(newSession(dir), bank);
		first.userTurn("question one");
		await first.endTurn();
		const { request: held, file } = await holdAndStop(first, "question two");
		const second = new Process(await reopen(dir, file), bank);
		const whileOther = requestsWhileOn(bank, second.sessionManager, otherFile);
		switchDuringNextFlush(second.sessionManager, otherFile);
		second.userTurn("question three");
		await second.endTurn();
		await switchTo(second, file);
		const backFrom = bank.requests.length;
		second.userTurn("question four");
		await second.endTurn();
		await second.exit();

		expect(whileOther).toEqual([]);
		const back = bank.requests.slice(backFrom);
		expect(back.at(0)?.documentId).toBe(held.documentId);
		expect(back.map(request => messageTexts(request.transcript))).toEqual([
			turn("two"),
			[...turn("three"), ...turn("four")],
		]);
		expect(bank.documentTexts()).toEqual([turn("one"), turn("two"), [...turn("three"), ...turn("four")]]);
	});

	it("a late answer to a second state's send does not move the position back", async () => {
		const run = await secondState();

		expect(run.bank.documentTexts().filter(document => document.includes("question two"))).toEqual([turn("two")]);
		expect(run.markersAfterRelease).toBe(run.markersAtRelease);
		expect(run.lastSent).toEqual(turn("four"));
		assertLifecycle(run);
	});

	it("a marker that names its document time and keeps its scope and last entry as code units counts as a marker", async () => {
		const run = await markerWithDocumentTime();

		expect(run.bank.sent()).toEqual([turn("one"), ["reply to card two", ...turn("two")]]);
		assertLifecycle(run);
	});

	it("a stop after the bank stored a window of one message sends it again under its document id", async () => {
		const run = await stopAfterOneMessage();

		expect(run.bank.documentTexts()).toEqual([turn("one"), ["reply to card one"]]);
		expect(run.last?.documentId).toBe(run.held.documentId);
	});

	it("enqueue's send that ends at the marker's own entry leaves nothing for a resume to send", async () => {
		const run = await enqueueAtMarker();

		expect(run.resumed).toEqual([]);
	});

	it("enqueue's send that ends at the marker's own entry is completed by a marker after its pending record", async () => {
		const run = await enqueueAtMarker();

		const lines = jsonLines(run.fileText);
		const documentTime = documentNumber(run.forced?.documentId);
		const records = lines.map(line => documentTimeOf(customData(line, RETAIN_PENDING)));
		expect(records).toContain(documentTime);
		const markersAfter = lines
			.slice(records.indexOf(documentTime) + 1)
			.map(line => documentTimeOf(customData(line, RETAIN_MARKER)));
		expect(markersAfter).toContain(documentTime);
	});

	it("two states that send the same unfinished window again send the next turn under one id", async () => {
		const run = await twoStatesResend((held, a, b) => {
			for (const resend of [a, b]) {
				expect(messageTexts(resend.transcript)).toEqual(turn("two"));
				expect(resend.documentId).toBe(held.documentId);
			}
		});

		expect(run.bank.documentTexts().filter(document => document.includes("question three"))).toEqual([turn("three")]);
		expect(run.requestsAfterARelease).toBe(run.requestsAtARelease);
		assertLifecycle(run);
	});

	it("a resend sends the recorded text, even when an entry's text changed in place since the first send", async () => {
		const run = await rewriteWhilePending();

		expect(run.resend?.transcript).toBe(run.held.transcript);
		expect(run.bank.documentTexts()).toContainEqual(turn("three"));
		assertLifecycle(run);
	});

	it("a clock that repeats or goes back gives each new window its own document id, apart from the ids an earlier release sent, and a resend keeps its id", async () => {
		const run = await clockRepeatsOrGoesBack();

		expect(messageTexts(run.bank.documents.get(run.releaseId) ?? "")).toEqual(turn("zero"));
		const windowIds = run.bank.requests.filter(request => request !== run.resend).map(request => request.documentId);
		expect(windowIds.filter(id => !isWindowId(run.sessionId, id))).toEqual([]);
		expect(new Set(windowIds).size).toBe(windowIds.length);
		expect(run.resend?.documentId).toBe(run.held.documentId);
		expect(run.bank.documentTexts()).toEqual([turn("zero"), turn("one"), turn("two"), turn("three"), turn("four")]);
	});

	it("every stored document names the session that retained it as session_id in its metadata, a resend included", async () => {
		const run = await stopAfterSend("store-and-hold");

		console.log(`stored document ids: ${[...run.bank.documents.keys()].join(" ")}`);
		const stored = [...run.bank.documentMetadata.values()].map(metadata => metadata?.session_id);
		expect([...new Set(stored)]).toEqual([run.sessionId]);
		const requested = run.bank.requests.map(request => request.metadata?.session_id);
		expect([...new Set(requested)]).toEqual([run.sessionId]);
		expect(run.resumed.at(0)?.metadata?.session_id).toBe(run.sessionId);
	});

	it("an enqueue right after a branch move back sends the window to the physical end, and a stop then leaves the next retain to send only what came after it", async () => {
		const run = await enqueueAfterBranchBack();

		expect(run.pendingParent).toBe(run.replyOne);
		expect(run.pendingLast).toBe(run.replyTwo);
		expect(run.resumed.at(0)?.documentId).toBe(run.held.documentId);
		expect(run.resumed.slice(1).map(request => messageTexts(request.transcript))).toEqual([turn("three")]);
		assertLifecycle(run);
	});

	it("a /clear during the flush before a first send changes neither that send's id nor its session_id", async () => {
		const run = await clearDuringFlush();

		expect(run.sent.metadata?.session_id).toBe(run.before);
		expect(run.sent.documentId?.startsWith(`${run.before}-`)).toBe(true);
		expect(run.resend?.documentId).toBe(run.sent.documentId);
		expect(run.resend?.metadata?.session_id).toBe(run.before);
		expect(run.bank.documentTexts().filter(document => document.includes("question two"))).toEqual([turn("two")]);
		assertLifecycle(run);
	});

	it("a fork at a reply whose window's record lies off the copied path counts that window as done, and the parent's resume sends it", async () => {
		const run = await forkInsideHeldWindow("reply to question two", "store-and-hold");

		expect(pendingEntryIds(run.copied)).toEqual([]);
		expect(retainViews(entriesAfter(run.copied, run.replyTwo))).toEqual([
			{ marker: retainScope(), names: run.replyTwo },
		]);
		expectForkThenParentResend(run);
	});

	for (const [mode, ending] of HELD_WINDOW_CASES) {
		it(`a fork at a message inside an unfinished window holds none of its text, sends only its own turn, and the parent's resume sends the window${ending}`, async () => {
			const run = await forkInsideHeldWindow("question two", mode);

			// r2 is the parent's text that lies off the copy's path.
			expect(await textOf(run.copyFile)).not.toContain("reply to question two");
			expect(pendingEntryIds(run.copied)).toEqual([]);
			expect(retainViews(entriesAfter(run.copied, run.questionTwo))).toEqual([
				{ marker: retainScope(), names: run.questionTwo },
			]);
			expectForkThenParentResend(run);
		});
	}

	it("a copy that holds an unfinished window, whose older marker is off its path, counts the copied messages as done and sends only what follows", async () => {
		const run = await copyWithMarkerOffPath();

		expect(pendingEntryIds(run.copied)).toEqual([]);
		expect(retainViews(entriesAfter(run.copied, run.replyTwo))).toEqual([
			{ marker: retainScope(), names: run.replyTwo },
		]);
		expectForkThenParentResend(run);
	});

	for (const [mode, ending] of HELD_WINDOW_CASES) {
		it(`a copy that holds an unfinished window's first messages but not its last entry counts them as done and sends only what follows${ending}`, async () => {
			const run = await copyWithoutWindowEnd(mode);

			expect(pendingEntryIds(run.copied)).toEqual([]);
			expect(retainViews(entriesAfter(run.copied, run.questionTwo))).toEqual([
				{ marker: retainScope(), names: run.questionTwo },
			]);
			expectForkThenParentResend(run);
		});
	}

	for (const [end, ending] of FIRST_WINDOW_CASES) {
		it(`a fork before a session's first window sends only what comes after the parent's position${ending}`, async () => {
			const run = await forkBeforeFirstWindow(end);

			const sent = run.fromCopy.map(request => messageTexts(request.transcript));
			expect(sent).toEqual([end === "answered" ? ["reply to card one"] : turn("in fork")]);
			expect(run.fromCopy.at(0)?.documentId?.startsWith(`${run.copySessionId}-`)).toBe(true);
			const beforeFork = [...turn("one"), ...turn("two")];
			expect(sent.flat().filter(text => beforeFork.includes(text))).toEqual([]);
			assertLifecycle(run);
		});
	}

	for (const [end, ending] of FIRST_WINDOW_CASES) {
		it(`a fork before a session's first window carries one marker naming its last copied message, and no record${ending}`, async () => {
			const run = await forkBeforeFirstWindow(end);

			expect(retainViews(entriesAfter(run.copied, run.replyOne))).toEqual([
				{ marker: retainScope(), names: run.replyOne },
			]);
		});
	}

	it("a fork of a fork made before the resend treats the messages before the pending window as done", async () => {
		const run = await forkOfForkBeforeResend();

		expect(pendingEntryIds(run.copyOne)).toEqual([]);
		// Copy one holds the pending window's last message, card one's reply, and counts it as done.
		expect(retainViews(entriesAfter(run.copyOne, run.cardReply))).toEqual([
			{ marker: retainScope(), names: run.cardReply },
		]);
		expect(retainViews(entriesAfter(run.copied, run.replyOne))).toEqual([
			{ marker: retainScope(), names: run.replyOne },
		]);
		expect(run.fromCopy.map(request => messageTexts(request.transcript))).toEqual([["reply to card two"]]);
		expect(run.fromCopy.at(0)?.documentId?.startsWith(`${run.copySessionId}-`)).toBe(true);
		const resend = run.parentResumed.at(0);
		expect(resend?.documentId).toBe(run.held.documentId);
		expect(resend?.transcript).toBe(run.held.transcript);
		assertLifecycle(run);
	});

	it("a fork at a message after a pending record keeps every copied message on the copy's branch, and a fork of that copy keeps them too", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank);
		first.userTurn("question one");
		await first.endTurn();
		const { file } = await holdAndStop(first, "question two");
		// q3 hangs from q2's unfinished record, and q2's turn from q1's completed one.
		const parent = new Process(await reopen(dir, file), bank);
		parent.userTurn("question three");
		const replyThree = entryIdOf(parent.sessionManager, "reply to question three");
		const copyOne = await reopen(dir, await branchAt(parent, replyThree));
		const copyOneEntries = copyOne.getEntries();
		const copyOneBranch = copyOne.getBranch();
		const copyTwoFile = copyOne.createBranchedSession(replyThree);
		if (!copyTwoFile) throw new Error("the branch made no file");
		const copyTwoBranch = copyOne.getBranch();
		await copyOne.flush();
		await copyOne.close();
		const copyTwo = await reopen(dir, copyTwoFile);
		const copyTwoEntries = copyTwo.getEntries();
		const copyTwoBranchReopened = copyTwo.getBranch();
		await copyTwo.close();

		const messages = [...turn("one"), ...turn("two"), ...turn("three")];
		expect(pendingEntryIds(copyOneEntries)).toEqual([]);
		expect(pendingEntryIds(copyTwoEntries)).toEqual([]);
		expect(messageTextsOf(copyOneBranch)).toEqual(messages);
		expect(messageTextsOf(copyTwoBranch)).toEqual(messages);
		expect(messageTextsOf(copyTwoBranchReopened)).toEqual(messages);
	});
	it("a fork that edits a message again after an enqueue at a moved leaf retains its new turns", async () => {
		const run = await forkToEditAfterMovedEnqueue();

		const texts = run.bank.documentTexts().flat();
		for (const message of [...turn("edited"), ...turn("after edit")]) {
			expect(texts).toContain(message);
		}
		assertLifecycle(run);
	});

	it("a copy whose newest record lost its window's last entry still retains new turns", async () => {
		const run = await copyAtPassedOverRecord();

		const texts = run.bank.documentTexts().flat();
		for (const message of [...turn("fork"), ...turn("fork two")]) {
			expect(texts).toContain(message);
		}
		assertLifecycle(run);
	});

	it("a /tan fork sends none of the transcript it inherited, though the parent's marker and unfinished record came with it", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const parent = new Process(newSession(dir), bank);
		parent.userTurn("question one");
		await parent.endTurn();
		const held = bank.next("drop-and-hold");
		parent.userTurn("question two");
		parent.emitEnd();
		await arrival(held, "the retain of question two");
		await parent.sessionManager.ensureOnDisk();
		await parent.sessionManager.flush();
		const parentFile = sessionFileOf(parent.sessionManager);
		const heldReq = heldRequest(held);
		await parent.stop();

		const cloneDir = parentFile.slice(0, -6);
		const cloneFile = `${cloneDir}/tan-clone.jsonl`;
		const cloneManager = await SessionManager.forkFrom(parentFile, dir.path(), cloneDir, undefined, {
			copyArtifacts: false,
			suppressBreadcrumb: true,
			sessionFile: cloneFile,
			resetInheritedCost: true,
			repairInterruptedTail: true,
		});
		cloneManager.appendCustomEntry(TAN_FORK_BOUNDARY_CUSTOM_TYPE, cloneManager.getSessionId());
		await cloneManager.flush();
		await cloneManager.close();

		const cloneFrom = bank.requests.length;
		const clone = new Process(await SessionManager.open(cloneFile, cloneDir), bank);
		clone.userTurn("q-tan");
		await clone.endTurn();
		await clone.exit();
		const fromClone = bank.requests.slice(cloneFrom);

		const parentFrom = bank.requests.length;
		const resumedParent = new Process(await reopen(dir, parentFile), bank);
		resumedParent.userTurn("question three");
		await resumedParent.endTurn();
		await resumedParent.exit();
		const fromParent = bank.requests.slice(parentFrom);

		const cloneSent = fromClone.map(request => messageTexts(request.transcript));
		expect(cloneSent).toEqual([["q-tan", "reply to q-tan"]]);
		for (const inherited of [...turn("one"), ...turn("two")]) {
			expect(cloneSent.flat()).not.toContain(inherited);
		}
		expect(fromClone.map(request => request.documentId)).not.toContain(heldReq.documentId);

		const resend = fromParent.at(0);
		expect(resend?.documentId).toBe(heldReq.documentId);
		expect(resend?.transcript).toBe(heldReq.transcript);
		expect(messageTexts(resend?.transcript ?? "")).toEqual(turn("two"));
		expect(fromParent.slice(1).map(request => messageTexts(request.transcript))).toEqual([turn("three")]);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), "q-tan", "reply to q-tan", ...turn("three")]);
	});
});

interface SqlBackend {
	name: string;
	url: string | undefined;
	enabled: boolean;
}

const SQLITE: SqlBackend = { name: "sqlite", url: undefined, enabled: true };

/** The SQL session store: a SQLite file always; PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names one. */
const SQL_BACKENDS: SqlBackend[] = [
	SQLITE,
	{
		name: "postgres",
		url: process.env.OMP_TEST_SQL_POSTGRES_URL,
		enabled: Boolean(process.env.OMP_TEST_SQL_POSTGRES_URL),
	},
];

interface SqlStopRun extends Lifecycle {
	held: BankRequest;
	/** The `documentTime` of each pending record that a second client read when q2's request arrived. */
	pendingAtArrival: number[];
}

/**
 * In `backend`: q1 answered; when q2's request arrives, a second client reads the session
 * through `SessionManager.open`; q2 held and stopped; a new storage resumes the session; q3.
 */
async function sqlStoreStop(backend: SqlBackend): Promise<SqlStopRun> {
	const dir = tempDir();
	const table = `omp_retain_stop_${process.pid}_${Math.floor(Math.random() * 1e9)}`;
	const connect = () => new SQL(backend.url ?? `sqlite://${dir.join("sessions.db")}`);
	const sessionDir = dir.join("sessions");
	const bank = new FakeBank();
	try {
		const firstClient = connect();
		const firstStorage = await SqlSessionStorage.create({ client: firstClient, table });
		const first = new Process(SessionManager.create(dir.path(), sessionDir, firstStorage), bank);
		first.userTurn("question one");
		// A new SQL-stored session's first write lands asynchronously; wait for it, as the round trip does.
		await first.sessionManager.flush();
		await first.endTurn();
		const file = sessionFileOf(first.sessionManager);
		const pendingAtArrival: number[] = [];
		bank.onRequest = async () => {
			const readerClient = connect();
			try {
				const readerStorage = await SqlSessionStorage.create({ client: readerClient, table });
				const reader = await SessionManager.open(file, sessionDir, readerStorage);
				for (const record of pendingRecords(reader.getEntries())) pendingAtArrival.push(record.documentTime);
				await readerStorage.drain();
			} finally {
				await readerClient.end();
			}
		};
		const held = bank.next("store-and-hold");
		first.userTurn("question two");
		first.emitEnd();
		await arrival(held, "the retain of question two");
		bank.onRequest = undefined;
		await first.stop();
		await firstStorage.drain();
		await firstClient.end();

		const secondClient = connect();
		const secondStorage = await SqlSessionStorage.create({ client: secondClient, table });
		const second = new Process(await SessionManager.open(file, sessionDir, secondStorage), bank);
		second.userTurn("question three");
		await second.endTurn();
		await second.exit();
		await secondStorage.drain();
		await secondClient.end();
		return {
			bank,
			held: heldRequest(held),
			pendingAtArrival,
			mustHold: [...turn("one"), ...turn("two"), ...turn("three")],
			mayRepeat: [],
		};
	} finally {
		const admin = connect();
		for (const name of [table, `${table}_parts`, `${table}_blobs`]) {
			await admin.unsafe(`DROP TABLE IF EXISTS ${name}`);
		}
		await admin.end();
	}
}

describe("Hindsight retain position in the SQL session store", () => {
	beforeEach(startClock);
	afterEach(stopClock);

	for (const backend of SQL_BACKENDS) {
		it.skipIf(!backend.enabled)(`round-trips the marker through ${backend.name}`, async () => {
			const dir = tempDir();
			const table = `omp_retain_pos_${process.pid}_${Math.floor(Math.random() * 1e9)}`;
			const connect = () => new SQL(backend.url ?? `sqlite://${dir.join("sessions.db")}`);
			const sessionDir = dir.join("sessions");
			const bank = new FakeBank();
			const drop = async () => {
				const admin = connect();
				for (const name of [table, `${table}_parts`, `${table}_blobs`]) {
					await admin.unsafe(`DROP TABLE IF EXISTS ${name}`);
				}
				await admin.end();
			};
			try {
				const firstClient = connect();
				const firstStorage = await SqlSessionStorage.create({ client: firstClient, table });
				const first = new Process(SessionManager.create(dir.path(), sessionDir, firstStorage), bank);
				first.userTurn("question one");
				// A new SQL-stored session's first write lands asynchronously. The fake bank answers at once; a real
				// one takes a round trip, by which time that write has landed. Wait for it, so this test reads the
				// marker's round trip through the store and not an append racing the session's first write.
				await first.sessionManager.flush();
				await first.endTurn();
				first.cardTurn("card one");
				await first.endTurn();
				const file = sessionFileOf(first.sessionManager);
				await first.exit();
				await firstStorage.drain();
				await firstClient.end();

				const secondClient = connect();
				const secondStorage = await SqlSessionStorage.create({ client: secondClient, table });
				const reopened = await SessionManager.open(file, sessionDir, secondStorage);
				const markers = reopened
					.getEntries()
					.filter(entry => entry.type === "custom" && entry.customType === "hindsight_retain");
				expect(markers).toHaveLength(1);
				const second = new Process(reopened, bank);
				await second.endTurn();
				expect(bank.sent()).toEqual([["question one", "reply to question one"], ["reply to card one"]]);
				await second.exit();
				await secondStorage.drain();
				await secondClient.end();
			} finally {
				await drop();
			}
		});

		it.skipIf(!backend.enabled)(
			`the pending record is in ${backend.name} before the bank receives the retain, and a stop there repeats nothing`,
			async () => {
				const run = await sqlStoreStop(backend);

				expect<unknown[]>(run.pendingAtArrival).toContain(documentNumber(run.held.documentId));
				expectEachOnce(run.bank, run.mustHold);
			},
		);
	}
});
