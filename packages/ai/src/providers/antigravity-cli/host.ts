/**
 * One stateful ACP conversation across omp's per-step stream calls.
 * MCP tool calls park between steps. A deadline cancels and drains the ACP
 * prompt before releasing its MCP response; the actual late result is sent
 * only in a subsequent prompt. Failed drains kill the process and reseed.
 *
 * `AcpHost` owns that lifecycle; an `AcpHostProfile` supplies what differs per
 * official agent (process, session parameters, model configuration, tool
 * announcements, errors). `AgyHost` binds the Antigravity CLI profile.
 */
import { $which, isRecord, logger, stableStringifyJson } from "@oh-my-pi/pi-utils";
import {
	type ClientCapabilities,
	type ClientSideConnection,
	type ContentBlock,
	type Implementation,
	type McpServer,
	type PromptResponse,
	RequestError,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionConfigOption,
	type SessionNotification,
	type ToolCall as AcpToolCall,
	type Usage as AgyUsage,
} from "@oh-my-pi/pi-utils/acp";
import type {
	AntigravityCliCheckpoint,
	Context,
	Message,
	Model,
	ProviderPayload,
	ProviderSessionState,
	Tool,
	ToolCall,
	ToolResultMessage,
} from "../../types";
import { normalizeSchemaForMCP, toolWireSchema } from "../../utils/schema";
import { type JsonSchemaValidationResult, validateJsonSchemaValue } from "../../utils/schema/json-schema-validator";
import {
	type AgyAcpProcess,
	FINAL_NOTICE,
	quotaNotice,
	rateLimitError,
	spawnAgyAcp,
	writeAgentDefinition,
} from "./acp";
import agentDefinition from "./agent.md" with { type: "text" };
import { resolveAgyBinary } from "./binary";
import {
	conversationStorePath,
	deleteConversation,
	forkConversation,
	readConversationCheckpoint,
} from "./conversation-store";
import { type McpCallHandler, McpBridge, type McpToolDefinition, type McpToolOutput } from "./mcp-bridge";
import {
	inputBlocks,
	type Ledger,
	lateToolResultPrompt,
	ledgerEntries,
	planTurn,
	replayPrompt,
	toolResultDelivery,
	type ToolResultDelivery,
	transcriptDigest,
} from "./reconcile";
import type { StepWriter } from "./step-writer";

const AGENT_NAME = "bridge";
const STARTUP_TIMEOUT_MS = 60_000;
const ANNOUNCEMENT_TIMEOUT_MS = 2_000;
// Leave enough time to force-stop a process that never acknowledges cancellation.
const HOLD_LIMIT_MS = 165_000;
const AGY_TOOL_DEADLINE_MS = 180_000;
const CANCEL_TIMEOUT_MS = 5_000;
// An idle, turn-free ACP process can always be relaunched and reload its disk history.
const IDLE_STOP_MS = 10 * 60_000;
const MCP_TOOL_NAME = /\bmcp_ide-tools_(\S+)/;
// agy <1.5.14 streams its own retry attempts as a line of agent text; anchored so prose mentioning an API error stays text.
const RETRY_NOTICE = /(?:^|\n)[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?API error \(attempt \d+\):[^\S\n]*([^\n]+)/;
// A trailing warning line, withheld until the turn either continues or ends on it.
const TRAILING_WARNING = /(?<=^|\n)[^\S\n]*⚠[^\n]*\s*$/;
const NOTICE_MARK = /^[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?/;
const NOTICE_HEAD = "API error (attempt ";
const NOTICE_ATTEMPT = /^\d*$|^\d+\)(?::.*)?$/;

/** Per-step request settings. */
export interface AgyStepOptions {
	cwd?: string;
	reasoning?: string;
	signal?: AbortSignal;
	/** Non-secret credential revision; a changed revision restarts the agent's native token cache. */
	credentialVersion?: string;
}

/** ACP operations required by the host; injectable without module or environment mutation. */
export type AgyConnection = Pick<
	ClientSideConnection,
	| "initialize"
	| "newSession"
	| "loadSession"
	| "closeSession"
	| "setSessionConfigOption"
	| "prompt"
	| "cancel"
	| "signal"
>;

/** Owned process/connection resources. close must terminate the transport and is idempotent. */
export interface AgyTransport {
	connection: AgyConnection;
	exited: Promise<number>;
	close(): void;
	/** MCP servers passed on session/new and session/load; agy's bridge is process-wide and passes none. */
	mcpServers?: McpServer[];
}

/** Arguments every profile's transport receives. */
export interface AcpTransportOptions {
	cwd: string;
	tools: readonly McpToolDefinition[];
	signal: AbortSignal;
	onCall: McpCallHandler;
	onUpdate(notification: SessionNotification): void;
	/** Answers `session/request_permission`: allow_once only for an announced host tool of the active step. */
	onPermission(request: RequestPermissionRequest): RequestPermissionResponse;
}

/** Arguments for the production agy transport or an isolated test transport. */
export interface AgyTransportOptions extends AcpTransportOptions {
	geminiDir: string;
}

/** A scheduled host deadline; cancellation must be idempotent. */
export interface AgyTimer {
	cancel(): void;
}

/** Clock seam keeps lifecycle tests isolated from global timers. */
export type AgyScheduler = (delayMs: number, callback: () => void) => AgyTimer;

/** Lifecycle tuning shared by every profile. */
interface AcpHostTiming {
	holdLimitMs?: number;
	cancelTimeoutMs?: number;
	announcementTimeoutMs?: number;
	startupTimeoutMs?: number;
	/** Stop an idle, turn-free ACP process after this long; disk history reloads on the next turn. */
	idleStopMs?: number;
	schedule?: AgyScheduler;
}

/** Dependency seam for deterministic ACP lifecycle tests, not an alternative inference API. */
export interface AcpHostOptions extends AcpHostTiming {
	startTransport?: (options: AcpTransportOptions) => Promise<AgyTransport>;
}

/** Dependency seam for deterministic agy lifecycle tests, not an alternative inference API. */
export interface AgyHostOptions extends AcpHostTiming {
	startTransport?: (options: AgyTransportOptions) => Promise<AgyTransport>;
}

/** Durable native conversation storage that can rewind to a recorded turn end (agy only). */
export interface AcpConversationStore {
	/** Throws unless `id` names a conversation this store can hold. */
	validate(id: string): void;
	fork(conversationId: string, checkpoint: AntigravityCliCheckpoint, digest: string): string;
	checkpoint(conversationId: string, digest: string): AntigravityCliCheckpoint | undefined;
	delete(id: string): Promise<void>;
}

/** What a profile may do while configuring the conversation before a prompt. */
export interface AcpConfigureRequest {
	model: Model;
	effort: string | undefined;
	/** Values this host last set on the conversation, by config id; the profile maintains it. */
	sent: Map<string, string>;
	/** The newest config options the agent reported for the conversation. */
	options(): SessionConfigOption[] | undefined;
	/** Sets one option and records the options the agent returns. */
	set(configId: string, value: string): Promise<SessionConfigOption[] | undefined>;
	/**
	 * Resolves with the newest options once `ready` holds for them, including ones reported
	 * after session/new; resolves undefined after `timeoutMs` without one.
	 */
	awaitOptions(
		ready: (options: SessionConfigOption[] | undefined) => boolean,
		timeoutMs: number,
	): Promise<SessionConfigOption[] | undefined>;
}

/** Per-agent behavior plugged into the shared ACP lifecycle. */
export interface AcpHostProfile {
	/** Product name used in errors. */
	label: string;
	/** The agent's MCP tool-call deadline; hold + cancel must finish before it. */
	toolDeadlineMs: number;
	/** Default time a tool call stays parked before the turn is cancelled and drained. */
	holdLimitMs: number;
	startTransport(options: AcpTransportOptions): Promise<AgyTransport>;
	clientInfo: Implementation;
	clientCapabilities: ClientCapabilities;
	/** Session `_meta` carrying the system prompt; absent profiles inline it with `systemBlock`. */
	systemMeta?(system: string): Record<string, unknown>;
	/** First prompt block of a fresh session carrying the system prompt (profiles without `systemMeta`). */
	systemBlock?(system: string): ContentBlock;
	store?: AcpConversationStore;
	configure(request: AcpConfigureRequest): Promise<void>;
	/**
	 * Host tool a `tool_call` update announces: a name, `null` for a tool the agent runs
	 * itself (fails the step), or undefined when the update announces no tool.
	 */
	announcedTool(update: AcpToolCall): string | null | undefined;
	/**
	 * A read-only tool the agent may run itself. Its permission is granted once; it never
	 * receives a host result. Any other self-run tool is rejected.
	 */
	nativeTool?(update: AcpToolCall): string | undefined;
	/** Refuse other self-run tools without failing the turn, so the model can retry through the host bridge. */
	rejectNativeTools?: boolean;
	/** Withhold and parse agy's textual retry/quota notices. */
	textNotices: boolean;
	/** Deliver tool-result images in the MCP result instead of a follow-up prompt. */
	mcpImages: boolean;
	/** A prompt sent while a tool is parked steers the live turn; otherwise the turn is cancelled and resumed. */
	steerLiveTurn: boolean;
	/** Last chance to adjust a prompt's blocks before sending. */
	preparePrompt?(blocks: ContentBlock[]): ContentBlock[];
	payload(conversationId: string, digest: string, checkpoint?: AntigravityCliCheckpoint): ProviderPayload;
	mapError(error: unknown): Error;
}

interface AgyProcess extends AgyTransport {
	token: object;
	toolsKey: string;
	credentialVersion?: string;
	tools: ReadonlyMap<string, McpToolDefinition>;
	cwd: string;
	onClosed(): void;
}

interface Conversation {
	id: string;
	systemKey: string;
	loaded: boolean;
	/** omp model id the conversation was last configured for. */
	model?: string;
	requestedEffort?: string;
	/** Config values this host last set, by config id. */
	sent: Map<string, string>;
}

interface ActiveStep {
	writer: StepWriter;
	messages: readonly Message[];
	done: PromiseWithResolvers<void>;
	interrupted: PromiseWithResolvers<never>;
	controller: AbortController;
	aborted: boolean;
}

interface PendingCall {
	call: ToolCall;
	/** Meaningful once the call is the host's parked call; queued siblings stay `parked`. */
	state: "parked" | "cancelling" | "detached";
	settle(output: McpToolOutput): void;
	/** Armed when agy issued the call, since agy's MCP deadline runs from then. */
	expiry: AgyTimer;
	/** The hold limit passed while the call waited behind a parked sibling. */
	expired?: boolean;
	drain?: Promise<void>;
}

interface Turn {
	conversationId: string;
	/** omp model id the prompt ran on. */
	modelId: string;
	response: PromiseWithResolvers<PromptResponse>;
	stopped: PromiseWithResolvers<never>;
	cancelling: boolean;
	cancellation?: Promise<void>;
}

interface OptionsWaiter {
	sessionId: string;
	ready(options: SessionConfigOption[] | undefined): boolean;
	finish(options: SessionConfigOption[] | undefined): void;
}

/** Owns one ACP process and its live ledger; callers must retain it between tool steps. */
export class AcpHost implements ProviderSessionState {
	readonly #profile: AcpHostProfile;
	readonly #options: Required<AcpHostOptions>;
	readonly #ownedConversations = new Set<string>();
	readonly #exits = new Set<Promise<number>>();
	#process: AgyProcess | undefined;
	#conversation: Conversation | undefined;
	#ledger: Ledger | undefined;
	#pending: PendingCall | undefined;
	/** Sibling calls from the parked call's model response, in agy's order; omp receives each as its own step. */
	readonly #queued: PendingCall[] = [];
	#step: ActiveStep | undefined;
	#turn: Turn | undefined;
	readonly #turns = new Set<Turn>();
	#loading: object | undefined;
	#idleStop: AgyTimer | undefined;
	#contextTokens = 0;
	/**
	 * Token totals agy reported at the end of prompts that no step has published yet: a prompt
	 * cancelled when its parked call detaches, or ended by a steering prompt, still bills its model calls.
	 * Only a step of the same conversation and model publishes them.
	 */
	#unreportedUsage: UnreportedUsage | undefined;
	/** Trailing line of streamed text withheld because it may still become a quota retry notice. */
	#held: { kind: "text" | "thinking"; text: string } | undefined;
	#announced = new Map<string, number>();
	#announcementWaiters = new Set<{ name: string; finish(announced: boolean): void }>();
	/** Host tool named by each tool_call update of the live turn, for permission requests. */
	readonly #toolCallNames = new Map<string, string>();
	/** Read-only native tools announced in the live turn, permitted once by id. */
	readonly #nativeToolCalls = new Set<string>();
	/** Newest config options per session of the live process, including late `config_option_update`s. */
	readonly #sessionOptions = new Map<string, SessionConfigOption[]>();
	readonly #optionsWaiters = new Set<OptionsWaiter>();

	constructor(profile: AcpHostProfile, options: AcpHostOptions = {}) {
		this.#profile = profile;
		this.#options = {
			startTransport: options.startTransport ?? profile.startTransport,
			holdLimitMs: options.holdLimitMs ?? profile.holdLimitMs,
			cancelTimeoutMs: options.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS,
			announcementTimeoutMs: options.announcementTimeoutMs ?? ANNOUNCEMENT_TIMEOUT_MS,
			startupTimeoutMs: options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS,
			idleStopMs: options.idleStopMs ?? IDLE_STOP_MS,
			schedule: options.schedule ?? scheduleTimer,
		};
		if (
			this.#options.holdLimitMs <= 0 ||
			this.#options.cancelTimeoutMs <= 0 ||
			this.#options.holdLimitMs + this.#options.cancelTimeoutMs >= profile.toolDeadlineMs
		) {
			throw new Error(
				`${profile.label} cancellation must finish before its ${profile.toolDeadlineMs / 1000}s MCP deadline`,
			);
		}
	}

	/** Stable identity for retaining a host when a caller omitted providerSessionState. */
	get conversationId(): string | undefined {
		return this.#conversation?.id;
	}

	/** True while inference or an unresolved tool result still belongs to this host. */
	get hasPendingTurn(): boolean {
		return this.#turn !== undefined || this.#pending !== undefined || this.#step !== undefined;
	}

	/** Fingerprint the current native prefix for session maintenance without starting the transport. */
	replayedDigests(): ReadonlySet<string> | undefined {
		if (!this.#conversation || !this.#ledger) return undefined;
		const digests = new Set<string>();
		for (const entry of this.#ledger.entries) digests.add(entry.turnDigest ?? entry.digest);
		return digests;
	}

	/** Emit one assistant step, parking at a tool call or finishing at the ACP turn end. */
	async step(model: Model, context: Context, options: AgyStepOptions, writer: StepWriter): Promise<void> {
		const label = this.#profile.label;
		if (this.#step) throw new Error(`${label} is already running a request for this session`);
		this.#cancelIdleStop();
		const step: ActiveStep = {
			writer,
			messages: context.messages,
			done: Promise.withResolvers<void>(),
			interrupted: Promise.withResolvers<never>(),
			controller: new AbortController(),
			aborted: false,
		};
		step.done.promise.catch(() => undefined);
		step.interrupted.promise.catch(() => undefined);
		this.#step = step;
		const onAbort = () => {
			step.aborted = true;
			this.#fail(new Error("Request was aborted"));
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });
		try {
			if (options.signal?.aborted) onAbort();
			step.controller.signal.throwIfAborted();
			const cwd = options.cwd ?? process.cwd();
			const tools = (context.tools ?? []).map(toMcpTool);
			const toolsKey = stableStringifyJson(tools);
			const system = (context.systemPrompt ?? []).join("\n\n");
			const systemKey = system;
			const inlineSystem = !this.#profile.systemMeta;
			const agy = this.#process;
			const processMoves = !agy || agy.toolsKey !== toolsKey || agy.cwd !== cwd;
			const credentialChanged = agy?.credentialVersion !== options.credentialVersion;
			let plan = planTurn(context.messages, this.#ledger);
			const parkedTurnMoves =
				this.#pending?.state !== "detached" &&
				this.#pending !== undefined &&
				(processMoves ||
					this.#conversation?.systemKey !== systemKey ||
					this.#conversation.model !== model.id ||
					this.#conversation.requestedEffort !== options.reasoning);
			if (
				plan.kind === "resume" &&
				(!this.#conversation ||
					parkedTurnMoves ||
					(plan.toolResult && !this.#pending) ||
					// An inline system prompt is part of the native history: a changed one needs a fresh session.
					(inlineSystem && this.#conversation.systemKey !== systemKey))
			) {
				plan = planTurn(context.messages, undefined);
			}
			if (plan.kind === "restore" && !this.#profile.store) plan = { kind: "fresh", replay: [...context.messages] };
			if (plan.kind !== "resume") await this.#setup(this.#abandonTurn());
			if (!this.#process || processMoves || credentialChanged) {
				// A credential-only restart can load the same native conversation once its prompt settles.
				const pending = this.#pending;
				if (pending) {
					this.#detach(pending);
					if (pending.drain) await this.#setup(pending.drain);
				}
				await this.#startProcess(tools, toolsKey, cwd, step, options.credentialVersion);
			}
			let loadId: string | undefined;
			if (plan.kind === "resume") {
				const conversation = this.#conversation;
				if (!conversation) throw new Error(`${label} conversation was lost`);
				if (!conversation.loaded || conversation.systemKey !== systemKey) loadId = conversation.id;
			} else if (plan.kind === "restore") {
				let forkId: string | undefined;
				try {
					forkId = this.#profile.store?.fork(plan.conversationId, plan.checkpoint, plan.digest);
				} catch {
					logger.debug(`${label} checkpoint unavailable; replaying the supplied transcript`);
				}
				if (forkId) {
					this.#ownedConversations.add(forkId);
					loadId = forkId;
				} else plan = { kind: "fresh", replay: [...context.messages] };
			}
			if (loadId) {
				try {
					await this.#setup(this.#loadConversation(loadId, system, systemKey, cwd));
				} catch (error) {
					if (step.controller.signal.aborted) throw error;
					// A store can outlive an incompatible native CLI version. Do not reuse a partial load.
					this.#stopProcess();
					await this.#startProcess(tools, toolsKey, cwd, step, options.credentialVersion);
					plan = { kind: "fresh", replay: [...context.messages] };
				}
			}
			const replay = plan.kind === "resume" ? undefined : replayPrompt(plan.replay);
			if (plan.kind === "fresh") {
				await this.#setup(this.#unloadConversation());
				const created = await this.#setup(
					this.#requireProcess().connection.newSession({ cwd, ...this.#sessionParams(system) }),
				);
				this.#profile.store?.validate(created.sessionId);
				this.#ownedConversations.add(created.sessionId);
				this.#recordOptions(created.sessionId, created.configOptions, true);
				this.#conversation = { id: created.sessionId, systemKey, loaded: true, sent: new Map() };
				this.#contextTokens = 0;
				this.#unreportedUsage = undefined;
			}
			await this.#setup(this.#configure(model, options.reasoning));
			step.controller.signal.throwIfAborted();
			if (plan.kind === "resume") {
				let pending = this.#pending;
				if (pending?.drain) await this.#setup(pending.drain);
				const input = plan.input.flatMap(inputBlocks);
				const delivery = plan.toolResult && this.#toolResultDelivery(plan.toolResult);
				const resultPrompt = delivery?.prompt ?? [];
				// An agent that cannot take a prompt mid-turn receives the result and input in a new turn.
				if (!this.#profile.steerLiveTurn && pending?.state === "parked" && resultPrompt.length + input.length > 0) {
					this.#detach(pending);
					if (pending.drain) await this.#setup(pending.drain);
					pending = this.#pending;
				}
				if (plan.toolResult && pending?.state === "detached") {
					this.#releasePending();
					this.#prompt(model.id, [...lateToolResultPrompt(plan.toolResult), ...input]);
				} else {
					pending?.expiry.cancel();
					const steer = [...resultPrompt, ...input];
					if (steer.length > 0) {
						const previous = this.#turn;
						this.#prompt(model.id, steer);
						// The old prompt settling proves the agent accepted the steer before the held tool resumes.
						if (previous)
							await this.#setup(
								withTimeout(
									previous.response.promise,
									this.#options.cancelTimeoutMs,
									`${label} did not accept steering`,
									this.#options.schedule,
								),
							);
					}
					if (pending?.drain) await this.#setup(pending.drain);
					if (delivery) {
						if (this.#pending !== pending || !pending || pending.state !== "parked")
							throw new Error(`${label} tool continuation was interrupted`);
						this.#releasePending()?.settle(delivery.mcp);
						// The agent awaits every sibling call of one response, so the next one becomes this step's tool call.
						const sibling = this.#queued.shift();
						if (sibling) this.#park(sibling, step);
					}
				}
			} else {
				if (!replay?.length) throw new Error(`${label} has nothing new to send for this request`);
				const systemBlock = inlineSystem && system ? this.#profile.systemBlock?.(system) : undefined;
				this.#prompt(model.id, systemBlock ? [systemBlock, ...replay] : replay);
			}
			await step.done.promise;
		} catch (error) {
			this.#fail(error);
			throw step.aborted ? new Error("Request was aborted") : this.#profile.mapError(error);
		} finally {
			options.signal?.removeEventListener("abort", onAbort);
			if (this.#step === step) this.#step = undefined;
			this.#armIdleStop();
		}
	}

	/** Immediately stop all work and settle promises/timers; retained disk history can still be forked. */
	close(): void {
		this.#cancelIdleStop();
		this.#fail(new Error(`${this.#profile.label} session closed`));
		this.#conversation = undefined;
		this.#unreportedUsage = undefined;
	}

	/** Stop first, await process exit, then remove only conversations this host created (never fork sources). */
	async dispose(): Promise<void> {
		this.close();
		await withTimeout(
			Promise.all(this.#exits),
			this.#options.cancelTimeoutMs,
			`${this.#profile.label} did not exit`,
			this.#options.schedule,
		);
		const store = this.#profile.store;
		if (store) await Promise.all([...this.#ownedConversations].map(id => store.delete(id)));
		this.#ownedConversations.clear();
	}

	#sessionParams(system: string): { mcpServers: McpServer[]; _meta?: Record<string, unknown> } {
		const mcpServers = this.#requireProcess().mcpServers ?? [];
		const meta = this.#profile.systemMeta?.(system);
		return meta ? { mcpServers, _meta: meta } : { mcpServers };
	}

	async #setup<T>(operation: Promise<T>): Promise<T> {
		const step = this.#step;
		if (!step) throw new Error(`${this.#profile.label} request ended during setup`);
		return withTimeout(
			Promise.race([operation, step.interrupted.promise]),
			this.#options.startupTimeoutMs,
			`${this.#profile.label} setup timed out`,
			this.#options.schedule,
		);
	}

	#requireProcess(): AgyProcess {
		if (!this.#process) throw new Error(`${this.#profile.label} process is unavailable`);
		return this.#process;
	}

	#cancelIdleStop(): void {
		this.#idleStop?.cancel();
		this.#idleStop = undefined;
	}

	/** Park an idle, turn-free ACP process briefly before stopping it; the next turn reloads the disk history. */
	#armIdleStop(): void {
		this.#cancelIdleStop();
		if (!this.#process || this.hasPendingTurn) return;
		this.#idleStop = this.#options.schedule(this.#options.idleStopMs, () => {
			this.#idleStop = undefined;
			if (this.#process && !this.hasPendingTurn) this.#stopProcess();
		});
	}

	async #startProcess(
		tools: McpToolDefinition[],
		toolsKey: string,
		cwd: string,
		step: ActiveStep,
		credentialVersion: string | undefined,
	): Promise<void> {
		const detached = this.#pending?.state === "detached" ? this.#pending : undefined;
		const ledger = this.#ledger;
		this.#stopProcess();
		if (detached) {
			this.#pending = detached;
			this.#ledger = ledger;
		}
		const token = {};
		const starting = this.#options.startTransport({
			cwd,
			tools,
			signal: step.controller.signal,
			onCall: async (name, args, id) => {
				try {
					return await this.#onToolCall(token, name, args, id);
				} catch (error) {
					if (this.#process?.token === token) this.#fail(error);
					return errorOutput("Tool transport failed; the turn was stopped.");
				}
			},
			onUpdate: update => {
				if (this.#process?.token !== token) return;
				try {
					this.#onUpdate(update);
				} catch (error) {
					this.#fail(error);
				}
			},
			onPermission: request => this.#onPermission(token, request),
		});
		void starting.then(
			transport => {
				if (step.controller.signal.aborted) transport.close();
			},
			() => undefined,
		);
		const transport = await this.#setup(starting);
		const label = this.#profile.label;
		const agy: AgyProcess = {
			connection: transport.connection,
			exited: transport.exited,
			close: () => transport.close(),
			mcpServers: transport.mcpServers,
			token,
			toolsKey,
			credentialVersion,
			tools: new Map(tools.map(tool => [tool.name, tool])),
			cwd,
			onClosed: () => {
				if (this.#process === agy) this.#fail(new Error(`${label} ACP connection closed`));
			},
		};
		this.#process = agy;
		this.#exits.add(transport.exited);
		void transport.exited.then(
			code => {
				this.#exits.delete(transport.exited);
				if (this.#process === agy) this.#fail(new Error(`${label} exited with code ${code}`));
			},
			() => {
				if (this.#process === agy) this.#fail(new Error(`${label} process exit failed`));
			},
		);
		agy.connection.signal.addEventListener("abort", agy.onClosed, { once: true });
		if (agy.connection.signal.aborted) agy.onClosed();
		await this.#setup(
			agy.connection.initialize({
				protocolVersion: 1,
				clientCapabilities: this.#profile.clientCapabilities,
				clientInfo: this.#profile.clientInfo,
			}),
		);
	}

	#stopProcess(): void {
		const agy = this.#process;
		this.#process = undefined;
		if (this.#turn || this.#pending) this.#ledger = undefined;
		const label = this.#profile.label;
		this.#turn?.stopped.reject(new Error(`${label} turn stopped`));
		this.#turn = undefined;
		for (const turn of this.#turns) {
			const error = new Error(`${label} turn stopped`);
			turn.stopped.reject(error);
			turn.response.reject(error);
		}
		this.#turns.clear();
		const cancelled = errorOutput("Tool call cancelled: the host stopped this turn.");
		this.#releasePending()?.settle(cancelled);
		this.#dropQueued(cancelled);
		for (const waiter of this.#announcementWaiters) waiter.finish(false);
		this.#announced.clear();
		this.#toolCallNames.clear();
		this.#nativeToolCalls.clear();
		for (const waiter of this.#optionsWaiters) waiter.finish(undefined);
		this.#sessionOptions.clear();
		if (this.#conversation) this.#conversation.loaded = false;
		if (agy) {
			agy.connection.signal.removeEventListener("abort", agy.onClosed);
			agy.close();
		}
	}

	async #unloadConversation(): Promise<void> {
		const conversation = this.#conversation;
		if (conversation?.loaded) {
			await this.#requireProcess().connection.closeSession({ sessionId: conversation.id });
			conversation.loaded = false;
			this.#sessionOptions.delete(conversation.id);
		}
	}

	async #loadConversation(id: string, system: string, systemKey: string, cwd: string): Promise<void> {
		this.#profile.store?.validate(id);
		const agy = this.#requireProcess();
		await this.#unloadConversation();
		const loading = {};
		this.#loading = loading;
		try {
			const step = this.#step;
			const loaded = await agy.connection.loadSession({ sessionId: id, cwd, ...this.#sessionParams(system) });
			if (this.#process !== agy || step !== this.#step || step?.controller.signal.aborted)
				throw new Error(`${this.#profile.label} load was interrupted`);
			this.#recordOptions(id, loaded.configOptions, true);
			this.#conversation = { id, systemKey, loaded: true, sent: new Map() };
			this.#contextTokens = 0;
		} finally {
			if (this.#loading === loading) this.#loading = undefined;
		}
	}

	async #configure(model: Model, effort: string | undefined): Promise<void> {
		const conversation = this.#conversation;
		if (!conversation) throw new Error(`${this.#profile.label} conversation is unavailable`);
		const connection = this.#requireProcess().connection;
		const sessionId = conversation.id;
		await this.#profile.configure({
			model,
			effort,
			sent: conversation.sent,
			options: () => this.#sessionOptions.get(sessionId),
			set: async (configId, value) => {
				const response = await connection.setSessionConfigOption({ sessionId, configId, value });
				this.#recordOptions(sessionId, response.configOptions, false);
				return response.configOptions ?? undefined;
			},
			awaitOptions: (ready, timeoutMs) => this.#awaitOptions(sessionId, ready, timeoutMs),
		});
		conversation.model = model.id;
		conversation.requestedEffort = effort;
	}

	/**
	 * Remember a session's newest options; a response without options keeps the previous ones.
	 * An `initial` session/new or session/load response never replaces a late update that the
	 * agent sent before the response's continuation ran.
	 */
	#recordOptions(sessionId: string, options: SessionConfigOption[] | null | undefined, initial: boolean): void {
		if (!options) return;
		if (initial && this.#sessionOptions.has(sessionId)) return;
		this.#sessionOptions.set(sessionId, options);
		for (const waiter of this.#optionsWaiters) {
			if (waiter.sessionId === sessionId && waiter.ready(options)) waiter.finish(options);
		}
	}

	#awaitOptions(
		sessionId: string,
		ready: (options: SessionConfigOption[] | undefined) => boolean,
		timeoutMs: number,
	): Promise<SessionConfigOption[] | undefined> {
		const current = this.#sessionOptions.get(sessionId);
		if (ready(current)) return Promise.resolve(current);
		const result = Promise.withResolvers<SessionConfigOption[] | undefined>();
		const waiter: OptionsWaiter = {
			sessionId,
			ready,
			finish: options => {
				timer.cancel();
				this.#optionsWaiters.delete(waiter);
				result.resolve(options);
			},
		};
		const timer = this.#options.schedule(timeoutMs, () => waiter.finish(undefined));
		this.#optionsWaiters.add(waiter);
		return result.promise;
	}

	#prompt(modelId: string, blocks: ContentBlock[]): void {
		const conversation = this.#conversation;
		if (!conversation) throw new Error(`${this.#profile.label} conversation is unavailable`);
		const turn: Turn = {
			conversationId: conversation.id,
			modelId,
			response: Promise.withResolvers<PromptResponse>(),
			stopped: Promise.withResolvers<never>(),
			cancelling: false,
		};
		turn.stopped.promise.catch(() => undefined);
		this.#held = undefined;
		this.#turn = turn;
		this.#turns.add(turn);
		void turn.response.promise
			.then(
				response => {
					this.#turns.delete(turn);
					this.#recordUsage(turn, response.usage);
					this.#turnEnded(turn, response);
				},
				error => {
					this.#turns.delete(turn);
					if (this.#turn === turn && !turn.cancelling) this.#fail(error);
				},
			)
			.catch(error => this.#fail(error));
		try {
			const prepared = this.#profile.preparePrompt?.(blocks) ?? blocks;
			void this.#requireProcess()
				.connection.prompt({ sessionId: conversation.id, prompt: prepared })
				.then(turn.response.resolve, turn.response.reject);
		} catch (error) {
			turn.response.reject(error);
		}
	}

	/** Add a prompt's totals to the unreported ones of the same conversation and model, or replace those. */
	#recordUsage(turn: Turn, usage: AgyUsage | null | undefined): void {
		if (!usage) return;
		const unreported = this.#unreportedUsage;
		const same = unreported?.conversationId === turn.conversationId && unreported.modelId === turn.modelId;
		this.#unreportedUsage = {
			conversationId: turn.conversationId,
			modelId: turn.modelId,
			usage: same ? addUsage(unreported.usage, usage) : usage,
		};
	}

	/** Clear the unreported totals; return them only to a step of their own conversation and model. */
	#takeUnreportedUsage(conversationId: string, modelId: string): AgyUsage | undefined {
		const unreported = this.#unreportedUsage;
		this.#unreportedUsage = undefined;
		return unreported?.conversationId === conversationId && unreported.modelId === modelId
			? unreported.usage
			: undefined;
	}

	#releasePending(): PendingCall | undefined {
		const pending = this.#pending;
		this.#pending = undefined;
		pending?.expiry.cancel();
		return pending;
	}

	#detach(pending: PendingCall): void {
		if (this.#pending !== pending || pending.state !== "parked") return;
		pending.expiry.cancel();
		this.#dropQueued(errorOutput("Tool call cancelled before execution: the turn was interrupted."));
		pending.state = "cancelling";
		pending.drain = this.#cancelTurn().then(() => {
			if (this.#pending !== pending)
				throw new Error(`${this.#profile.label} tool call was interrupted during cancellation`);
			pending.state = "detached";
			pending.settle(
				errorOutput(
					"Tool transport cancelled while the host continues execution; the actual result will follow in a new turn.",
				),
			);
		});
		void pending.drain.catch(error => this.#fail(error));
	}

	/** cancel() writes a notification; only the outstanding prompt's cancelled response acknowledges it. */
	#cancelTurn(): Promise<void> {
		const turn = this.#turn;
		if (!turn) return Promise.resolve();
		if (turn.cancellation) return turn.cancellation;
		turn.cancelling = true;
		turn.cancellation = (async () => {
			const connection = this.#requireProcess().connection;
			const [, response] = await withTimeout(
				Promise.race([
					Promise.all([connection.cancel({ sessionId: turn.conversationId }), turn.response.promise]),
					turn.stopped.promise,
				]),
				this.#options.cancelTimeoutMs,
				`${this.#profile.label} did not confirm cancellation`,
				this.#options.schedule,
			);
			if (response.stopReason !== "cancelled" || this.#turn !== turn)
				throw new Error(`${this.#profile.label} cancellation was not acknowledged`);
			this.#turn = undefined;
			this.#announced.clear();
			this.#toolCallNames.clear();
			this.#nativeToolCalls.clear();
		})();
		return turn.cancellation;
	}

	async #abandonTurn(): Promise<void> {
		this.#ledger = undefined;
		this.#pending?.expiry.cancel();
		try {
			if (this.#pending?.drain) await this.#pending.drain;
			await this.#cancelTurn();
			const cancelled = errorOutput("Tool call cancelled: the supplied conversation changed.");
			this.#releasePending()?.settle(cancelled);
			this.#dropQueued(cancelled);
		} catch {
			// A dead or unresponsive process cannot safely continue; the supplied transcript can.
			this.#stopProcess();
		}
	}

	/** Whether a tool the agent announced may run now as part of the active step. */
	#acceptsTool(agy: AgyProcess, name: string | undefined): boolean {
		return (
			name !== undefined &&
			agy.tools.has(name) &&
			this.#process === agy &&
			this.#step !== undefined &&
			!this.#step.writer.done &&
			!this.#step.aborted &&
			this.#pending === undefined &&
			this.#turn !== undefined &&
			!this.#turn.cancelling
		);
	}

	/** One-time approval for an announced host tool; anything else is rejected and stops the step. */
	#onPermission(token: object, request: RequestPermissionRequest): RequestPermissionResponse {
		const agy = this.#process;
		const toolCallId = request.toolCall.toolCallId;
		const name = this.#toolCallNames.get(toolCallId);
		const own = agy?.token === token && request.sessionId === this.#conversation?.id;
		const allow = request.options.find(option => option.kind === "allow_once");
		const nativeActive =
			this.#nativeToolCalls.has(toolCallId) &&
			agy !== undefined &&
			this.#process === agy &&
			this.#step !== undefined &&
			!this.#step.writer.done &&
			!this.#step.aborted &&
			this.#turn !== undefined &&
			!this.#turn.cancelling &&
			this.#pending === undefined;
		if (agy && own && allow && (this.#acceptsTool(agy, name) || nativeActive)) {
			return { outcome: { outcome: "selected", optionId: allow.optionId } };
		}
		if (agy && own && !(this.#profile.rejectNativeTools && name === undefined)) {
			const shown = (name ?? toolCallId).slice(0, MAX_DIAGNOSTIC_TOOL_NAME);
			this.#fail(
				new Error(`${this.#profile.label} requested permission for a tool outside the active step: ${shown}`),
			);
		}
		const reject = request.options.find(option => option.kind === "reject_once");
		return { outcome: reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" } };
	}

	async #onToolCall(token: object, name: string, args: unknown, callerId: string | undefined): Promise<McpToolOutput> {
		const agy = this.#process;
		if (!agy || agy.token !== token) return errorOutput("Tool call belongs to a stopped process.");
		const label = this.#profile.label;
		const tool = agy.tools.get(name);
		if (!tool) {
			const shownName = name.slice(0, MAX_DIAGNOSTIC_TOOL_NAME);
			this.#fail(new Error(`${label} requested an unknown tool: ${shownName}`));
			return errorOutput(`Unknown tool: ${shownName}; no execution occurred.`);
		}
		const announced = await this.#awaitAnnouncement(name);
		const step = this.#step;
		const live = step && !step.writer.done && !step.aborted ? step : undefined;
		const conversationId = this.#conversation?.id;
		if (
			!announced ||
			this.#process !== agy ||
			!conversationId ||
			(callerId !== undefined && callerId !== conversationId) ||
			!this.#turn ||
			this.#turn.cancelling ||
			// A sibling from the parked call's response waits its turn; any other call needs a live step.
			!(this.#pending ? this.#pending.state === "parked" : this.#acceptsTool(agy, name))
		) {
			if (this.#process === agy) this.#fail(new Error(`${label} requested a tool outside the active step`));
			return errorOutput("Tool call rejected; no execution occurred.");
		}
		const validation = validateJsonSchemaValue(tool.inputSchema, args);
		if (!validation.success) return errorOutput(describeToolArguments(tool, args, validation));
		if (!isRecord(args)) return errorOutput(describeToolArguments(tool, args));
		const result = Promise.withResolvers<McpToolOutput>();
		const pending: PendingCall = {
			call: { type: "toolCall", id: `agy_${crypto.randomUUID().replaceAll("-", "")}`, name, arguments: args },
			state: "parked",
			settle: result.resolve,
			expiry: this.#options.schedule(this.#options.holdLimitMs, () => {
				if (this.#pending === pending) this.#detach(pending);
				else pending.expired = true;
			}),
		};
		if (live && !this.#pending) this.#park(pending, live);
		else this.#queued.push(pending);
		return result.promise;
	}

	/** MCP reply plus prompt blocks for a tool result; a profile that inlines images keeps them in the MCP reply. */
	#toolResultDelivery(result: ToolResultMessage): ToolResultDelivery {
		return this.#profile.mcpImages
			? { mcp: toMcpOutput(result, true), prompt: [] }
			: toolResultDelivery(result);
	}

	/** Publish `pending` as the step's tool call and hold its MCP request until omp returns the result. */
	#park(pending: PendingCall, step: ActiveStep): void {
		const conversationId = this.#conversation?.id;
		if (!conversationId) throw new Error("Antigravity CLI conversation is unavailable");
		this.#pending = pending;
		this.#releaseHeld(step.writer);
		step.writer.toolCall(pending.call);
		step.writer.usage(this.#contextTokens, this.#takeUnreportedUsage(conversationId, step.writer.output.model));
		const transcript = [...step.messages, step.writer.output];
		const digest = transcriptDigest(transcript);
		step.writer.finish("toolUse", this.#profile.payload(conversationId, digest));
		this.#ledger = { entries: ledgerEntries(transcript), pendingToolCallId: pending.call.id };
		step.done.resolve();
		// Its hold limit passed while queued; omp still runs it and agy receives the result in a new turn.
		if (pending.expired) this.#detach(pending);
	}

	/** Answer every queued sibling call; none of them ran. */
	#dropQueued(output: McpToolOutput): void {
		for (const call of this.#queued.splice(0)) {
			call.expiry.cancel();
			call.settle(output);
		}
	}

	#awaitAnnouncement(name: string): Promise<boolean> {
		const count = this.#announced.get(name) ?? 0;
		if (count > 0) {
			this.#announced.set(name, count - 1);
			return Promise.resolve(true);
		}
		const result = Promise.withResolvers<boolean>();
		const waiter = {
			name,
			finish: (announced: boolean) => {
				timer.cancel();
				this.#announcementWaiters.delete(waiter);
				result.resolve(announced);
			},
		};
		const timer = this.#options.schedule(this.#options.announcementTimeoutMs, () => waiter.finish(false));
		this.#announcementWaiters.add(waiter);
		return result.promise;
	}

	#onUpdate(notification: SessionNotification): void {
		const update = notification.update;
		// Model catalogs can arrive after session/new, before any turn.
		if (update.sessionUpdate === "config_option_update") {
			this.#recordOptions(notification.sessionId, update.configOptions, false);
			return;
		}
		if (this.#loading || !this.#turn || notification.sessionId !== this.#conversation?.id || this.#turn.cancelling)
			return;
		const writer = this.#step?.aborted ? undefined : this.#step?.writer;
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
			case "agent_thought_chunk": {
				if (update.content.type !== "text") return;
				this.#stream(
					update.sessionUpdate === "agent_message_chunk" ? "text" : "thinking",
					update.content.text,
					writer,
				);
				return;
			}
			case "usage_update":
				this.#contextTokens = update.used;
				return;
			case "tool_call": {
				const native = this.#profile.nativeTool?.(update);
				if (native !== undefined && this.#turn !== undefined && !this.#turn.cancelling) {
					this.#nativeToolCalls.add(update.toolCallId);
					return;
				}
				const name = this.#profile.announcedTool(update);
				if (name === null) {
					const shown = update.title.slice(0, MAX_DIAGNOSTIC_TOOL_NAME);
					throw new Error(`${this.#profile.label} started a tool outside the host's tools: ${shown}`);
				}
				// An unknown host tool name is rejected when it is called or asks for permission.
				if (name === undefined || !this.#process?.tools.has(name)) return;
				this.#toolCallNames.set(update.toolCallId, name);
				const waiter = [...this.#announcementWaiters].find(candidate => candidate.name === name);
				if (waiter) waiter.finish(true);
				else this.#announced.set(name, (this.#announced.get(name) ?? 0) + 1);
				return;
			}
		}
	}

	/**
	 * ACP may split a retry notice across chunks, so the unfinished last line is withheld
	 * until it either reads as a quota notice or can no longer become one. A trailing
	 * warning line is withheld until the turn continues past it or ends on it.
	 */
	#stream(kind: "text" | "thinking", chunk: string, writer: StepWriter | undefined): void {
		if (!this.#profile.textNotices) {
			emit(writer, kind, chunk);
			return;
		}
		if (this.#held?.kind !== kind) this.#releaseHeld(writer);
		const text = (this.#held?.text ?? "") + chunk;
		this.#held = undefined;
		const exhausted = quotaNotice(RETRY_NOTICE, text);
		if (exhausted) {
			this.#rateLimited(exhausted);
			return;
		}
		const lineStart = text.lastIndexOf("\n") + 1;
		const retryStart = mayBecomeRetryNotice(text.slice(lineStart)) ? lineStart : text.length;
		const visible = text.slice(0, Math.min(retryStart, TRAILING_WARNING.exec(text)?.index ?? text.length));
		if (visible.length < text.length) this.#held = { kind, text: text.slice(visible.length) };
		if (visible) emit(writer, kind, visible);
	}

	#releaseHeld(writer: StepWriter | undefined): void {
		const held = this.#held;
		this.#held = undefined;
		if (held) emit(writer, held.kind, held.text);
	}

	/**
	 * agy <1.5.14 retries quota failures itself and only reports each attempt as message text.
	 * Stop its retry loop and surface a 429 so omp can rotate credentials or fall back.
	 */
	#rateLimited(detail: string): void {
		const error = rateLimitError(detail);
		const fail = () => this.#fail(error);
		this.#cancelTurn().then(fail, fail);
	}

	#turnEnded(turn: Turn, response: PromptResponse): void {
		if (this.#turn !== turn || turn.cancelling) return;
		this.#turn = undefined;
		this.#toolCallNames.clear();
		this.#nativeToolCalls.clear();
		const label = this.#profile.label;
		const step = this.#step;
		if (!step || step.writer.done || this.#pending) {
			this.#fail(new Error(`${label} ended a turn while its tool was still parked`));
			return;
		}
		if (response.stopReason === "cancelled") {
			this.#fail(new Error(`${label} cancelled the request`));
			return;
		}
		const writer = step.writer;
		const exhausted = this.#held && quotaNotice(FINAL_NOTICE, this.#held.text);
		if (exhausted) {
			this.#fail(rateLimitError(exhausted));
			return;
		}
		this.#releaseHeld(writer);
		if (
			!writer.output.content.some(
				block => (block.type === "text" && block.text.trim().length > 0) || block.type === "toolCall",
			)
		) {
			this.#fail(new Error(`${label} ended the request without a usable response`));
			return;
		}
		writer.usage(this.#contextTokens, this.#takeUnreportedUsage(turn.conversationId, turn.modelId));
		const transcript = [...step.messages, writer.output];
		const digest = transcriptDigest(transcript);
		let checkpoint: AntigravityCliCheckpoint | undefined;
		const store = this.#profile.store;
		if (store && response.stopReason === "end_turn") {
			try {
				checkpoint = store.checkpoint(turn.conversationId, digest);
			} catch {
				logger.debug(`${label} has no durable turn checkpoint; live continuation remains available`);
			}
		}
		writer.finish(
			response.stopReason === "max_tokens" ? "length" : "stop",
			this.#profile.payload(turn.conversationId, digest, checkpoint),
		);
		this.#ledger = { entries: ledgerEntries(transcript) };
		step.done.resolve();
	}

	#fail(error: unknown): void {
		this.#ledger = undefined;
		const step = this.#step;
		if (step) {
			step.controller.abort(error);
			step.interrupted.reject(error);
			step.done.reject(error);
		}
		this.#stopProcess();
	}
}

interface UnreportedUsage {
	conversationId: string;
	modelId: string;
	usage: AgyUsage;
}

/** The sum of two of agy's per-prompt token totals; thought tokens stay absent until a prompt reports them. */
function addUsage(total: AgyUsage, usage: AgyUsage): AgyUsage {
	return {
		inputTokens: total.inputTokens + usage.inputTokens,
		outputTokens: total.outputTokens + usage.outputTokens,
		cachedReadTokens: (total.cachedReadTokens ?? 0) + (usage.cachedReadTokens ?? 0),
		cachedWriteTokens: (total.cachedWriteTokens ?? 0) + (usage.cachedWriteTokens ?? 0),
		thoughtTokens:
			total.thoughtTokens == null && usage.thoughtTokens == null
				? undefined
				: (total.thoughtTokens ?? 0) + (usage.thoughtTokens ?? 0),
		totalTokens: total.totalTokens + usage.totalTokens,
	};
}

/** The Antigravity CLI (`agy`) host. geminiDir is the account-scoped agy configuration and conversation directory. */
export class AgyHost extends AcpHost {
	constructor(geminiDir: string, options: AgyHostOptions = {}) {
		const { startTransport: start = startAgyTransport, ...timing } = options;
		super(
			agyProfile(geminiDir, transport => start({ ...transport, geminiDir })),
			timing,
		);
	}
}

function agyProfile(
	geminiDir: string,
	startTransport: (options: AcpTransportOptions) => Promise<AgyTransport>,
): AcpHostProfile {
	return {
		label: "Antigravity CLI",
		toolDeadlineMs: AGY_TOOL_DEADLINE_MS,
		holdLimitMs: HOLD_LIMIT_MS,
		startTransport,
		clientInfo: { name: "bridge", title: "Host tool bridge", version: "1" },
		clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
		systemMeta: system => ({ antigravity: { systemPrompt: { append: system } } }),
		store: {
			validate: id => void conversationStorePath(geminiDir, id),
			fork: (id, checkpoint, digest) => forkConversation(geminiDir, id, checkpoint, digest),
			checkpoint: (id, digest) => readConversationCheckpoint(geminiDir, id, digest),
			delete: id => deleteConversation(geminiDir, id),
		},
		configure: configureAgy,
		announcedTool: update => MCP_TOOL_NAME.exec(update.title)?.[1],
		textNotices: true,
		mcpImages: false,
		steerLiveTurn: true,
		payload: (conversationId, digest, checkpoint) => ({
			type: "antigravityCli",
			conversationId,
			digest,
			...(checkpoint ? { checkpoint } : {}),
		}),
		mapError: mapAgyError,
	};
}

/**
 * Selects agy's model value and `thought_level`. The model is set once per conversation;
 * the thought level only when it differs from what agy last reported for the model.
 */
async function configureAgy(request: AcpConfigureRequest): Promise<void> {
	const { model, effort, sent } = request;
	const agyModel = agyModelValue(model, effort, modelValues(request.options()));
	if (sent.get("model") !== agyModel) {
		const options = await request.set("model", agyModel);
		sent.set("model", agyModel);
		const level = thoughtLevel(options);
		if (level) sent.set("thought_level", level);
		else sent.delete("thought_level");
	}
	// An effort-suffixed model value already pins the thought level.
	const desired = agyModel === model.id ? (effort ?? thoughtLevel(request.options())) : undefined;
	if (desired && sent.get("thought_level") !== desired) {
		await request.set("thought_level", desired);
		sent.set("thought_level", desired);
	}
}

/** Production ACP subprocess. Every resource is closed if spawning or setup throws. */
async function startAgyTransport(options: AgyTransportOptions): Promise<AgyTransport> {
	const binary = await resolveAgyBinary();
	options.signal.throwIfAborted();
	if (!$which("nc")) throw new Error("Antigravity CLI needs nc (netcat) on PATH for its tool bridge");
	await writeAgentDefinition(options.geminiDir, AGENT_NAME, agentDefinition);
	options.signal.throwIfAborted();
	let agy: AgyAcpProcess | undefined;
	const bridge = new McpBridge(options.tools, options.onCall, () => agy?.close());
	try {
		agy = spawnAgyAcp({
			binary,
			agent: AGENT_NAME,
			geminiDir: options.geminiDir,
			cwd: options.cwd,
			args: ["--ide-mcp-port", String(bridge.port)],
			onUpdate: options.onUpdate,
		});
	} catch (error) {
		bridge.close();
		throw error;
	}
	const process = agy;
	return {
		connection: process.connection,
		exited: process.exited,
		close: () => {
			bridge.close();
			process.close();
		},
	};
}

function thoughtLevel(options: SessionConfigOption[] | null | undefined): string | undefined {
	const option = options?.find(candidate => candidate.id === "thought_level");
	return option?.type === "select" ? option.currentValue : undefined;
}

function modelValues(options: SessionConfigOption[] | null | undefined): string[] | undefined {
	const option = options?.find(candidate => candidate.id === "model");
	return option?.type === "select" ? option.options.map(choice => choice.value) : undefined;
}

/**
 * agy's `model` value for an omp model. Depending on sign-in, agy advertises
 * either bare ids with a separate `thought_level` or only effort-suffixed ids
 * such as `gemini-4-hydrogen-high` (#19638). The bare id is kept when agy offers
 * it; otherwise the requested effort's suffix, then the model's default level's,
 * and the bare id only when agy advertises neither.
 */
function agyModelValue(model: Model, effort: string | undefined, advertised: string[] | undefined): string {
	if (!advertised || advertised.includes(model.id)) return model.id;
	for (const level of [effort, model.thinking?.defaultLevel]) {
		if (level && advertised.includes(`${model.id}-${level}`)) return `${model.id}-${level}`;
	}
	return model.id;
}

/** Project a tool onto MCP `tools/list`; the official CLI owns any provider-specific schema conversion. */
export function toMcpTool(tool: Tool): McpToolDefinition {
	const schema: unknown = normalizeSchemaForMCP(toolWireSchema(tool));
	if (!isRecord(schema)) throw new Error(`Invalid schema for tool ${tool.name}`);
	return { name: tool.name, description: tool.description, inputSchema: schema };
}

/** MCP result for a tool result whose profile inlines images in the reply. */
function toMcpOutput(result: ToolResultMessage, inlineImages: boolean): McpToolOutput {
	const content: McpToolOutput["content"] = result.content.flatMap((part): McpToolOutput["content"] => {
		if (part.type === "text") return [{ type: "text" as const, text: part.text }];
		if (inlineImages && part.type === "image")
			return [{ type: "image" as const, data: part.data, mimeType: part.mimeType }];
		return [];
	});
	return {
		content,
		isError: result.isError,
	};
}

function errorOutput(text: string): McpToolOutput {
	return { content: [{ type: "text", text }], isError: true };
}

/** True while an unterminated line is a prefix of, or an unfinished, agy retry notice. */
function mayBecomeRetryNotice(line: string): boolean {
	const rest = line.replace(NOTICE_MARK, "");
	if (rest.length < NOTICE_HEAD.length) return NOTICE_HEAD.startsWith(rest);
	return rest.startsWith(NOTICE_HEAD) && NOTICE_ATTEMPT.test(rest.slice(NOTICE_HEAD.length));
}

function emit(writer: StepWriter | undefined, kind: "text" | "thinking", text: string): void {
	if (kind === "text") writer?.text(text);
	else writer?.thinking(text);
}

const MAX_DIAGNOSTIC_ISSUES = 8;
const MAX_DIAGNOSTIC_PATH_SEGMENTS = 8;
const MAX_DIAGNOSTIC_PATH_SEGMENT = 64;
const MAX_DIAGNOSTIC_TOOL_NAME = 128;
const MAX_DIAGNOSTIC_SCHEMA = 8_192;
const MAX_DIAGNOSTIC_MESSAGE = 16_384;

/** Explains rejected arguments with the failing paths and the tool's expected schema. */
export function describeToolArguments(
	tool: McpToolDefinition,
	args: unknown,
	validation?: JsonSchemaValidationResult,
): string {
	const name = tool.name.slice(0, MAX_DIAGNOSTIC_TOOL_NAME);
	const schema = JSON.stringify(tool.inputSchema);
	const boundedSchema =
		schema.length > MAX_DIAGNOSTIC_SCHEMA ? `${schema.slice(0, MAX_DIAGNOSTIC_SCHEMA)}...` : schema;
	let problem: string;
	if (!isRecord(args)) problem = "expected an object";
	else {
		const result = validation ?? validateJsonSchemaValue(tool.inputSchema, args);
		if (result.success) problem = "arguments are valid";
		else {
			const shown = result.issues.slice(0, MAX_DIAGNOSTIC_ISSUES);
			const issues = shown
				.map(issue => {
					const path = issue.path
						.slice(0, MAX_DIAGNOSTIC_PATH_SEGMENTS)
						.map(segment => {
							const text = String(segment);
							return text.length > MAX_DIAGNOSTIC_PATH_SEGMENT
								? `${text.slice(0, MAX_DIAGNOSTIC_PATH_SEGMENT)}...`
								: text;
						})
						.join(".");
					return `${path.length === 0 ? "(root)" : path}: ${issue.message}`;
				})
				.join("; ");
			const remaining = result.issues.length - shown.length;
			problem = remaining > 0 ? `${issues}; and ${remaining} more` : issues;
		}
	}
	const message = `Invalid arguments for tool ${name}: ${problem}. Expected schema: ${boundedSchema}`;
	return message.length > MAX_DIAGNOSTIC_MESSAGE ? `${message.slice(0, MAX_DIAGNOSTIC_MESSAGE)}...` : message;
}

function mapAgyError(error: unknown): Error {
	if (error instanceof RequestError && /not logged in|unauthenticated|authentication required/i.test(error.message)) {
		return new Error("Antigravity CLI is not signed in. Run /login and choose Antigravity CLI.");
	}
	return error instanceof Error ? error : new Error(String(error));
}

function scheduleTimer(delayMs: number, callback: () => void): AgyTimer {
	const timer = setTimeout(callback, delayMs);
	return { cancel: () => clearTimeout(timer) };
}

async function withTimeout<T>(operation: Promise<T>, ms: number, message: string, schedule: AgyScheduler): Promise<T> {
	const timeout = Promise.withResolvers<never>();
	const timer = schedule(ms, () => timeout.reject(new Error(message)));
	try {
		return await Promise.race([operation, timeout.promise]);
	} finally {
		timer.cancel();
	}
}
