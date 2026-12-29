/**
 * One stateful `vibe-acp` ACP conversation across omp's per-step stream calls.
 * MCP tool calls park between steps. A deadline cancels and drains the ACP
 * prompt before releasing its MCP response; the actual late result is sent
 * only in a subsequent prompt. Vibe rejects a second prompt while a turn is
 * open, so steering a parked turn cancels it first.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, isEnoent, isRecord, logger, prompt, stableStringifyJson } from "@oh-my-pi/pi-utils";
import type {
	ContentBlock,
	ClientSideConnection,
	McpServer,
	PromptResponse,
	SessionConfigOption,
	SessionModeState,
	SessionNotification,
	Usage as VibeUsage,
} from "@oh-my-pi/pi-utils/acp";
import type { Context, Message, Model, ProviderSessionState, Tool, ToolCall, VibeCliPayload } from "../../types";
import { normalizeSchemaForMCP, toolWireSchema } from "../../utils/schema";
import { type JsonSchemaValidationResult, validateJsonSchemaValue } from "../../utils/schema/json-schema-validator";
import { mapVibeError, spawnVibeAcp, type VibeAcpProcess, VIBE_MCP_SERVER_NAME, VIBE_MCP_TOOL_NAME } from "./acp";
import { resolveVibeAcpBinary } from "./binary";
import { type McpCallHandler, McpHttpBridge, type McpToolDefinition, type McpToolOutput } from "./mcp-http";
import {
	inputBlocks,
	type Ledger,
	type LedgerEntry,
	type LedgerPart,
	lateToolResultPrompt,
	latestConversationId,
	ledgerEntries,
	planTurn,
	replayPrompt,
	toolResultDelivery,
	transcriptDigest,
} from "./reconcile";
import type { ReportedVibeUsage, StepWriter } from "./step-writer";
import systemPromptTemplate from "./system-prompt.md" with { type: "text" };

const STARTUP_TIMEOUT_MS = 90_000;
const ANNOUNCEMENT_TIMEOUT_MS = 2_000;
// Leave enough time to force-stop a process that never acknowledges cancellation.
const HOLD_LIMIT_MS = 165_000;
const CANCEL_TIMEOUT_MS = 5_000;
// An idle, turn-free ACP process can always be relaunched and reload its conversation.
const IDLE_STOP_MS = 10 * 60_000;

/** Per-step request settings. */
export interface VibeStepOptions {
	cwd?: string;
	reasoning?: string;
	signal?: AbortSignal;
	/** Non-secret credential revision; a changed revision restarts the CLI process. */
	credentialVersion?: string;
}

/** ACP operations required by the host; injectable without module or environment mutation. */
export type VibeConnection = Pick<
	ClientSideConnection,
	| "initialize"
	| "newSession"
	| "loadSession"
	| "closeSession"
	| "deleteSession"
	| "setSessionConfigOption"
	| "prompt"
	| "cancel"
	| "signal"
>;

/** Owned process/connection resources. close must terminate the transport and is idempotent. */
export interface VibeTransport {
	connection: VibeConnection;
	mcpServer: McpServer;
	exited: Promise<number>;
	close(): void;
}

/** Arguments for the production transport or an isolated test transport. */
export interface VibeTransportOptions {
	cwd: string;
	tools: readonly McpToolDefinition[];
	/** Resolved `vibe-acp` executable, resolved before the setup deadline starts. */
	binary: string;
	signal: AbortSignal;
	onCall: McpCallHandler;
	onUpdate(notification: SessionNotification): void;
}

/** A scheduled host deadline; cancellation must be idempotent. */
export interface VibeTimer {
	cancel(): void;
}

/** Clock seam keeps lifecycle tests isolated from global timers. */
export type VibeScheduler = (delayMs: number, callback: () => void) => VibeTimer;

/** Dependency seam for deterministic ACP lifecycle tests, not an alternative inference API. */
export interface VibeHostOptions {
	resolveBinary?: () => Promise<string>;
	startTransport?: (options: VibeTransportOptions) => Promise<VibeTransport>;
	holdLimitMs?: number;
	cancelTimeoutMs?: number;
	announcementTimeoutMs?: number;
	startupTimeoutMs?: number;
	idleStopMs?: number;
	schedule?: VibeScheduler;
	/** Directory holding the per-conversation replay ledger used to resume a reopened omp session. */
	ledgerDir?: string;
}

interface VibeProcess extends VibeTransport {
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
	/** `thinking` value Vibe currently holds. */
	effort?: string;
	/** `thinking` value Vibe opens the selected model at. */
	defaultEffort?: string;
	/** `thinking` values Vibe advertises for the selected model. */
	efforts?: string[];
	/** `model` values Vibe advertises. */
	models?: string[];
	mode?: string;
	modes?: string[];
	requestedEffort?: string;
}

interface ActiveStep {
	writer: StepWriter;
	messages: readonly Message[];
	systemKey: string;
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
	/** Armed when Vibe issued the call, since Vibe's MCP deadline runs from then. */
	expiry: VibeTimer;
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

/** The session-state map entry holding a host, so the host can drop itself when its session is released. */
export interface VibeHostSession {
	id: string;
	key: string;
	states: Map<string, ProviderSessionState>;
	/** Explicit caller-supplied session id; omitted when `id` is a fallback like `"default"`. */
	ownerId?: string;
}

/** Owns one ACP process and its live ledger; callers must retain it between tool steps. */
export class VibeHost implements ProviderSessionState {
	readonly #options: Required<VibeHostOptions>;
	readonly #session: VibeHostSession | undefined;
	/** Conversations this host created, removed when the host is disposed. */
	readonly #ownedConversations = new Set<string>();
	readonly #exits = new Set<Promise<number>>();
	#process: VibeProcess | undefined;
	#conversation: Conversation | undefined;
	#ledger: Ledger | undefined;
	#pending: PendingCall | undefined;
	/** Sibling calls from the parked call's model response, in Vibe's order; omp receives each as its own step. */
	readonly #queued: PendingCall[] = [];
	#step: ActiveStep | undefined;
	#turn: Turn | undefined;
	readonly #turns = new Set<Turn>();
	#loading: object | undefined;
	#idleStop: VibeTimer | undefined;
	#contextTokens = 0;
	/**
	 * Token totals Vibe reported at the end of prompts that no step has published yet: a prompt
	 * cancelled when its parked call detaches still bills its model calls. Only a step of the
	 * same conversation and model publishes them.
	 */
	#unreportedUsage: UnreportedUsage | undefined;
	#announced = new Map<string, number>();
	/** Calls that ran before their announcement; each late announcement is absorbed instead of credited to a later call. */
	#unannounced = new Map<string, number>();
	#announcementWaiters = new Set<{ name: string; finish(announced: boolean): void }>();

	constructor(options: VibeHostOptions = {}, session?: VibeHostSession) {
		this.#session = session;
		this.#options = {
			// A host given an injected transport (tests) owns its own binary; only the
			// production transport needs `vibe-acp` resolved from the host machine.
			resolveBinary:
				options.resolveBinary ?? (options.startTransport ? async () => "vibe-acp" : () => resolveVibeAcpBinary()),
			startTransport: options.startTransport ?? startTransport,
			holdLimitMs: options.holdLimitMs ?? HOLD_LIMIT_MS,
			cancelTimeoutMs: options.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS,
			announcementTimeoutMs: options.announcementTimeoutMs ?? ANNOUNCEMENT_TIMEOUT_MS,
			startupTimeoutMs: options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS,
			idleStopMs: options.idleStopMs ?? IDLE_STOP_MS,
			schedule: options.schedule ?? scheduleTimer,
			ledgerDir: options.ledgerDir ?? path.join(getAgentDir(), "vibe-cli", "ledgers"),
		};
		if (
			this.#options.holdLimitMs <= 0 ||
			this.#options.cancelTimeoutMs <= 0 ||
			this.#options.holdLimitMs + this.#options.cancelTimeoutMs >= 180_000
		) {
			throw new Error("Vibe CLI cancellation must finish before its 180s MCP deadline");
		}
	}

	/** Stable identity for retaining a host when a caller omitted providerSessionState. */
	get conversationId(): string | undefined {
		return this.#conversation?.id;
	}

	/** True while this host is executing a request, rather than only holding a parked tool. */
	get hasActiveStep(): boolean {
		return this.#step !== undefined;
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
	async step(model: Model, context: Context, options: VibeStepOptions, writer: StepWriter): Promise<void> {
		if (this.#step) throw new Error("Vibe CLI is already running a request for this session");
		this.#cancelIdleStop();
		logger.debug("Vibe CLI step starting", {
			model: model.id,
			messages: context.messages.length,
			tools: context.tools?.length ?? 0,
			conversationId: this.#conversation?.id,
			pending: this.#pending?.state,
		});
		const step: ActiveStep = {
			writer,
			messages: context.messages,
			systemKey: (context.systemPrompt ?? []).join("\n\n"),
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
			const system = step.systemKey;
			const systemKey = step.systemKey;
			const systemBlocks = systemPromptBlocks(system);
			const vibe = this.#process;
			const processMoves = !vibe || vibe.toolsKey !== toolsKey || vibe.cwd !== cwd;
			const credentialChanged = vibe?.credentialVersion !== options.credentialVersion;
			const parkedTurnMoves =
				this.#pending?.state !== "detached" &&
				this.#pending !== undefined &&
				(processMoves ||
					this.#conversation?.systemKey !== systemKey ||
					this.#conversation.model !== model.id ||
					this.#conversation.requestedEffort !== options.reasoning);
			if (!this.#ledger) this.#reattach(context.messages);
			let plan = planTurn(context.messages, this.#ledger);
			// A loaded conversation owes a tool result only to its parked call; a rebuilt one takes it late.
			if (
				plan.kind === "resume" &&
				(!this.#conversation || parkedTurnMoves || (plan.toolResult && !this.#pending && this.#conversation.loaded))
			) {
				plan = planTurn(context.messages, undefined);
			}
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
			if (plan.kind === "resume") {
				const conversation = this.#conversation;
				if (!conversation) throw new Error("Vibe CLI conversation was lost");
				if (!conversation.loaded) {
					try {
						await this.#setup(this.#loadConversation(conversation.id, conversation.systemKey, cwd));
					} catch (error) {
						if (step.controller.signal.aborted) throw error;
						logger.debug("Vibe CLI conversation could not be loaded; replaying the transcript", {
							error: String(error),
						});
						this.#stopProcess();
						await this.#startProcess(tools, toolsKey, cwd, step, options.credentialVersion);
						plan = planTurn(context.messages, undefined);
					}
				}
			}
			if (plan.kind === "fresh") {
				await this.#setup(this.#unloadConversation());
				const process = this.#requireProcess();
				const created = await this.#setup(process.connection.newSession({ cwd, mcpServers: [process.mcpServer] }));
				this.#ownedConversations.add(created.sessionId);
				const initial = readConfigOptions(created.configOptions, created.modes);
				this.#conversation = {
					id: created.sessionId,
					systemKey,
					loaded: true,
					...initial,
					defaultEffort: initial.effort,
				};
				this.#contextTokens = 0;
				this.#unreportedUsage = undefined;
			}
			await this.#setup(this.#configure(model, options.reasoning));
			step.controller.signal.throwIfAborted();
			const conversation = this.#conversation;
			if (!conversation) throw new Error("Vibe CLI conversation is unavailable");
			const systemChanged = conversation.systemKey !== systemKey;
			if (plan.kind === "resume") {
				const pending = this.#pending;
				if (pending?.drain) await this.#setup(pending.drain);
				const delivery = plan.toolResult ? toolResultDelivery(plan.toolResult) : undefined;
				if (pending?.state === "parked" && plan.toolResult && plan.input.length === 0) {
					// Normal continuation: the result answers the waiting MCP call and the live turn continues.
					pending.expiry.cancel();
					this.#releasePending()?.settle(delivery!.mcp);
					// Vibe awaits every sibling call of one response, so the next one becomes this step's tool call.
					const sibling = this.#queued.shift();
					if (sibling) this.#park(sibling, step);
				} else {
					if (pending?.state === "parked") {
						// Vibe rejects a second prompt while a turn is open: cancel the parked call first.
						this.#detach(pending);
						if (pending.drain) await this.#setup(pending.drain);
					} else if (pending?.state === "cancelling" && pending.drain) {
						await this.#setup(pending.drain);
					}
					this.#releasePending();
					const late = plan.toolResult ? lateToolResultPrompt(plan.toolResult) : [];
					const blocks = [...(systemChanged ? systemBlocks : []), ...late, ...plan.input.flatMap(inputBlocks)];
					if (blocks.length > 0) {
						this.#prompt(model.id, blocks);
						if (systemChanged) conversation.systemKey = systemKey;
					}
				}
			} else {
				const replay = replayPrompt(plan.replay);
				const blocks = [...systemBlocks, ...replay];
				if (blocks.length === 0) throw new Error("Vibe CLI has nothing new to send for this request");
				this.#prompt(model.id, blocks);
			}
			await step.done.promise;
		} catch (error) {
			this.#fail(error);
			throw step.aborted ? new Error("Request was aborted") : mapVibeError(error);
		} finally {
			options.signal?.removeEventListener("abort", onAbort);
			if (this.#step === step) this.#step = undefined;
			this.#armIdleStop();
		}
	}

	/** A finished side request: forget its map entry, stop Vibe and delete the conversations this host created. */
	releaseSession(sessionId: string): Promise<void> | undefined {
		const session = this.#session;
		if (session?.id !== sessionId) return;
		session.states.delete(session.key);
		return this.dispose().catch(error => {
			logger.debug("Vibe CLI released session did not dispose cleanly", { error: String(error) });
		});
	}

	/** Immediately stop all work and settle promises/timers; retained sessions stay on disk. */
	close(): void {
		this.#cancelIdleStop();
		this.#fail(new Error("Vibe CLI session closed"));
		this.#conversation = undefined;
		this.#unreportedUsage = undefined;
	}

	/** Bound cleanup RPCs, always close the transport, await process exit, then forget owned conversations. */
	async dispose(): Promise<void> {
		const process = this.#process;
		const owned = [...this.#ownedConversations];
		try {
			if (process && owned.length > 0) {
				const cleanup = async () => {
					for (const id of owned) {
						try {
							await withTimeout(
								process.connection.closeSession({ sessionId: id }),
								this.#options.cancelTimeoutMs,
								"Vibe CLI close timed out",
								this.#options.schedule,
							);
						} catch (error) {
							// Already closed or still being torn down; delete below is best-effort too.
							logger.debug("Vibe CLI conversation was not closed", { error: String(error) });
						}
						try {
							await withTimeout(
								process.connection.deleteSession(id),
								this.#options.cancelTimeoutMs,
								"Vibe CLI delete timed out",
								this.#options.schedule,
							);
							this.#deleteLedger(id);
						} catch (error) {
							logger.debug("Vibe CLI conversation was not deleted", { error: String(error) });
						}
					}
				};
				await withTimeout(
					cleanup(),
					this.#options.cancelTimeoutMs,
					"Vibe CLI cleanup timed out",
					this.#options.schedule,
				).catch(error => logger.debug("Vibe CLI cleanup was abandoned", { error: String(error) }));
			}
		} finally {
			this.#ownedConversations.clear();
			this.close();
		}
		await withTimeout(
			Promise.all(this.#exits),
			this.#options.cancelTimeoutMs,
			"Vibe CLI did not exit",
			this.#options.schedule,
		);
	}

	async #setup<T>(operation: Promise<T>): Promise<T> {
		const step = this.#step;
		if (!step) throw new Error("Vibe CLI request ended during setup");
		return withTimeout(
			Promise.race([operation, step.interrupted.promise]),
			this.#options.startupTimeoutMs,
			"Vibe CLI setup timed out",
			this.#options.schedule,
		);
	}

	#requireProcess(): VibeProcess {
		if (!this.#process) throw new Error("Vibe CLI process is unavailable");
		return this.#process;
	}

	#cancelIdleStop(): void {
		this.#idleStop?.cancel();
		this.#idleStop = undefined;
	}

	/** Park an idle, turn-free ACP process briefly before stopping it; the next turn reloads the conversation. */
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
		const binary = await step.writer.trackLocalWork(
			Promise.race([this.#options.resolveBinary(), step.interrupted.promise]),
		);
		const token = {};
		const starting = this.#options.startTransport({
			cwd,
			tools,
			binary,
			signal: step.controller.signal,
			onCall: async (name, args) => {
				try {
					return await this.#onToolCall(token, name, args);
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
		});
		void starting.then(
			transport => {
				if (step.controller.signal.aborted) transport.close();
			},
			() => undefined,
		);
		const transport = await this.#setup(starting);
		logger.debug("Vibe CLI transport ready", { cwd, tools: tools.length });
		const vibe: VibeProcess = {
			connection: transport.connection,
			mcpServer: transport.mcpServer,
			exited: transport.exited,
			close: () => transport.close(),
			token,
			toolsKey,
			credentialVersion,
			tools: new Map(tools.map(tool => [tool.name, tool])),
			cwd,
			onClosed: () => {
				if (this.#process === vibe) this.#fail(new Error("Vibe CLI ACP connection closed"));
			},
		};
		this.#process = vibe;
		this.#exits.add(transport.exited);
		void transport.exited.then(
			code => {
				this.#exits.delete(transport.exited);
				if (this.#process === vibe) this.#fail(new Error(`Vibe CLI exited with code ${code}`));
			},
			() => {
				if (this.#process === vibe) this.#fail(new Error("Vibe CLI process exit failed"));
			},
		);
		vibe.connection.signal.addEventListener("abort", vibe.onClosed, { once: true });
		if (vibe.connection.signal.aborted) vibe.onClosed();
		await this.#setup(
			vibe.connection.initialize({
				protocolVersion: 1,
				clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
				clientInfo: { name: "bridge", title: "Host tool bridge", version: "1" },
			}),
		);
	}

	#stopProcess(): void {
		const vibe = this.#process;
		this.#process = undefined;
		if (this.#turn || this.#pending) this.#ledger = undefined;
		this.#turn?.stopped.reject(new Error("Vibe CLI turn stopped"));
		this.#turn = undefined;
		for (const turn of this.#turns) {
			const error = new Error("Vibe CLI turn stopped");
			turn.stopped.reject(error);
			turn.response.reject(error);
		}
		this.#turns.clear();
		const cancelled = errorOutput("Tool call cancelled: the host stopped this turn.");
		this.#releasePending()?.settle(cancelled);
		this.#dropQueued(cancelled);
		this.#resetAnnouncements();
		if (this.#conversation) this.#conversation.loaded = false;
		if (vibe) {
			vibe.connection.signal.removeEventListener("abort", vibe.onClosed);
			vibe.close();
		}
	}

	async #unloadConversation(): Promise<void> {
		const conversation = this.#conversation;
		if (conversation?.loaded) {
			try {
				await this.#requireProcess().connection.closeSession({ sessionId: conversation.id });
			} catch (error) {
				logger.debug("Vibe CLI conversation did not close cleanly", { error: String(error) });
			}
			conversation.loaded = false;
		}
	}

	#commitLedger(
		conversationId: string,
		transcript: readonly Message[],
		systemKey: string,
		pendingToolCallId?: string,
	): void {
		const ownerId = this.#session?.ownerId;
		const ledger: Ledger = {
			entries: ledgerEntries(transcript),
			pendingToolCallId,
			...(ownerId !== undefined ? { ownerSessionId: ownerId } : {}),
		};
		this.#ledger = ledger;
		if (ownerId !== undefined) this.#saveLedger(conversationId, ledger, systemKey);
	}

	#ledgerPath(conversationId: string): string {
		const name = new Bun.SHA256().update(conversationId).digest("hex");
		return path.join(this.#options.ledgerDir, `${name}.json`);
	}

	/** Atomically record the ledger beside omp's other state so an owned reopened session can reload. */
	#saveLedger(conversationId: string, ledger: Ledger, systemKey: string): void {
		const target = this.#ledgerPath(conversationId);
		const tmp = `${target}.${crypto.randomUUID()}.tmp`;
		try {
			fs.mkdirSync(this.#options.ledgerDir, { recursive: true });
			fs.writeFileSync(tmp, JSON.stringify({ type: "vibeCliLedger", conversationId, systemKey, ...ledger }), {
				mode: 0o600,
			});
			fs.renameSync(tmp, target);
		} catch (error) {
			try {
				fs.rmSync(tmp, { force: true });
			} catch {
				// Best-effort temp cleanup.
			}
			logger.debug("Vibe CLI ledger was not recorded", { error: String(error) });
		}
	}

	#deleteLedger(conversationId: string): void {
		try {
			fs.rmSync(this.#ledgerPath(conversationId), { force: true });
		} catch (error) {
			logger.debug("Vibe CLI ledger was not deleted", { error: String(error) });
		}
	}

	#readLedger(conversationId: string): { ledger: Ledger; systemKey: string } | undefined {
		const ownerId = this.#session?.ownerId;
		if (ownerId === undefined) return undefined;
		try {
			const value: unknown = JSON.parse(fs.readFileSync(this.#ledgerPath(conversationId), "utf8"));
			if (
				!isRecord(value) ||
				value.type !== "vibeCliLedger" ||
				value.conversationId !== conversationId ||
				value.ownerSessionId !== ownerId ||
				!Array.isArray(value.entries)
			) {
				return undefined;
			}
			const entries: LedgerEntry[] = [];
			for (const raw of value.entries) {
				const entry = parseLedgerEntry(raw);
				if (!entry) return undefined;
				entries.push(entry);
			}
			return {
				ledger: {
					entries,
					pendingToolCallId: typeof value.pendingToolCallId === "string" ? value.pendingToolCallId : undefined,
					ownerSessionId: ownerId,
				},
				systemKey: typeof value.systemKey === "string" ? value.systemKey : "",
			};
		} catch (error) {
			if (!isEnoent(error)) logger.debug("Vibe CLI ledger is unreadable", { error: String(error) });
			return undefined;
		}
	}

	/** Re-adopt the saved native conversation a reopened omp session last ran in, when the ledger is ours. */
	#reattach(messages: readonly Message[]): void {
		const id = latestConversationId(messages);
		if (!id || (this.#conversation?.loaded && this.#conversation.id !== id)) return;
		const saved = this.#readLedger(id);
		if (!saved) return;
		this.#ledger = saved.ledger;
		if (this.#conversation?.id !== id) {
			this.#conversation = { id, systemKey: saved.systemKey, loaded: false };
		}
	}

	async #loadConversation(id: string, systemKey: string, cwd: string): Promise<void> {
		const vibe = this.#requireProcess();
		await this.#unloadConversation();
		const loading = {};
		this.#loading = loading;
		try {
			const step = this.#step;
			const loaded = await vibe.connection.loadSession({
				sessionId: id,
				cwd,
				mcpServers: [vibe.mcpServer],
			});
			if (this.#process !== vibe || step !== this.#step || step?.controller.signal.aborted)
				throw new Error("Vibe CLI load was interrupted");
			const initial = readConfigOptions(loaded.configOptions, loaded.modes);
			this.#conversation = {
				id,
				systemKey,
				loaded: true,
				...initial,
				defaultEffort: initial.effort,
			};
			this.#contextTokens = 0;
		} finally {
			if (this.#loading === loading) this.#loading = undefined;
		}
	}

	async #configure(model: Model, effort: string | undefined): Promise<void> {
		const conversation = this.#conversation;
		if (!conversation) throw new Error("Vibe CLI conversation is unavailable");
		const connection = this.#requireProcess().connection;
		const apply = (
			response: { configOptions?: SessionConfigOption[] | null; modes?: SessionModeState | null },
			captureDefault = false,
		) => {
			const next = readConfigOptions(response.configOptions, response.modes);
			conversation.models = next.models ?? conversation.models;
			conversation.model = next.model ?? conversation.model;
			conversation.efforts = next.efforts ?? conversation.efforts;
			conversation.effort = next.effort ?? conversation.effort;
			if (captureDefault) conversation.defaultEffort = next.effort ?? conversation.defaultEffort;
			conversation.modes = next.modes ?? conversation.modes;
			conversation.mode = next.mode ?? conversation.mode;
		};
		if (conversation.model !== model.id) {
			const response = await connection.setSessionConfigOption({
				sessionId: conversation.id,
				configId: "model",
				value: model.id,
			});
			conversation.model = model.id;
			// The model switch response carries the newly selected model's opening thinking level.
			apply(response, true);
		}
		const desired = effort ?? conversation.defaultEffort;
		if (
			desired &&
			conversation.effort !== desired &&
			(!conversation.efforts || conversation.efforts.includes(desired))
		) {
			apply(
				await connection.setSessionConfigOption({
					sessionId: conversation.id,
					configId: "thinking",
					value: desired,
				}),
			);
		}
		conversation.requestedEffort = effort;
	}

	#prompt(modelId: string, blocks: ContentBlock[]): void {
		const conversation = this.#conversation;
		if (!conversation) throw new Error("Vibe CLI conversation is unavailable");
		const turn: Turn = {
			conversationId: conversation.id,
			modelId,
			response: Promise.withResolvers<PromptResponse>(),
			stopped: Promise.withResolvers<never>(),
			cancelling: false,
		};
		turn.stopped.promise.catch(() => undefined);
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
			void this.#requireProcess()
				.connection.prompt({ sessionId: conversation.id, prompt: blocks })
				.then(turn.response.resolve, turn.response.reject);
		} catch (error) {
			turn.response.reject(error);
		}
	}

	/** Add a prompt's totals to the unreported ones of the same conversation and model, or replace those. */
	#recordUsage(turn: Turn, usage: VibeUsage | null | undefined): void {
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
	#takeUnreportedUsage(conversationId: string, modelId: string): ReportedVibeUsage | undefined {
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

	/** Cancel the parked turn and answer its MCP call with a cancellation notice; the real result follows in a new turn. */
	#detach(pending: PendingCall): void {
		if (this.#pending !== pending || pending.state !== "parked") return;
		pending.expiry.cancel();
		this.#dropQueued(errorOutput("Tool call cancelled before execution: the turn was interrupted."));
		pending.state = "cancelling";
		pending.drain = this.#cancelTurn().then(() => {
			if (this.#pending !== pending) throw new Error("Vibe CLI tool call was interrupted during cancellation");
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
				"Vibe CLI did not confirm cancellation",
				this.#options.schedule,
			);
			if (response.stopReason !== "cancelled" || this.#turn !== turn)
				throw new Error("Vibe CLI cancellation was not acknowledged");
			this.#turn = undefined;
			this.#resetAnnouncements();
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

	async #onToolCall(token: object, name: string, args: unknown): Promise<McpToolOutput> {
		const vibe = this.#process;
		if (!vibe || vibe.token !== token) return errorOutput("Tool call belongs to a stopped process.");
		logger.debug("Vibe CLI tool call", { tool: name, sessionId: this.#conversation?.id });
		const tool = vibe.tools.get(name);
		if (!tool) {
			const shownName = name.slice(0, MAX_DIAGNOSTIC_TOOL_NAME);
			this.#fail(new Error(`Vibe CLI requested an unknown tool: ${shownName}`));
			return errorOutput(`Unknown tool: ${shownName}; no execution occurred.`);
		}
		const turn = this.#turn;
		// The announcement orders the call after the text Vibe streamed before it; ACP and MCP are separate channels.
		const announced = await this.#awaitAnnouncement(name);
		const step = this.#step;
		const live = step && !step.writer.done && !step.aborted ? step : undefined;
		const rejection = this.#rejectCall(vibe, turn, step);
		if (rejection) {
			logger.warn("Vibe CLI tool call rejected", {
				reason: rejection,
				tool: name,
				announced,
				conversationId: this.#conversation?.id,
				pendingState: this.#pending?.state,
				queued: this.#queued.length,
			});
			if (this.#process === vibe)
				this.#fail(new Error(`Vibe CLI requested a tool outside the active step (${rejection})`));
			return errorOutput("Tool call rejected; no execution occurred.");
		}
		if (!announced) {
			logger.warn("Vibe CLI tool call arrived before its announcement", {
				tool: name,
				timeoutMs: this.#options.announcementTimeoutMs,
			});
		}
		const validation = validateJsonSchemaValue(tool.inputSchema, args);
		if (!validation.success) return errorOutput(describeToolArguments(tool, args, validation));
		if (!isRecord(args)) return errorOutput(describeToolArguments(tool, args));
		const result = Promise.withResolvers<McpToolOutput>();
		const pending: PendingCall = {
			call: { type: "toolCall", id: `vibe_${crypto.randomUUID().replaceAll("-", "")}`, name, arguments: args },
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

	/**
	 * Why an MCP call from Vibe, received during `turn`, cannot run now, or undefined when it can park or queue.
	 * A call whose turn ended while it awaited its announcement belongs to no live prompt.
	 */
	#rejectCall(vibe: VibeProcess, turn: Turn | undefined, step: ActiveStep | undefined): string | undefined {
		if (this.#process !== vibe) return "process replaced";
		if (!this.#conversation?.id) return "no conversation";
		if (!this.#turn) return "no turn";
		if (this.#turn.cancelling) return "turn cancelling";
		// A sibling from the parked call's response waits its turn; any other call needs a live step.
		if (this.#pending) return this.#pending.state === "parked" ? undefined : `pending call ${this.#pending.state}`;
		if (this.#turn !== turn) return "turn replaced";
		if (!step) return "no step";
		if (step.aborted) return "step aborted";
		if (step.writer.done) return "step finished";
		return undefined;
	}

	/** Publish `pending` as the step's tool call and hold its MCP request until omp returns the result. */
	#park(pending: PendingCall, step: ActiveStep): void {
		const conversationId = this.#conversation?.id;
		if (!conversationId) throw new Error("Vibe CLI conversation is unavailable");
		this.#pending = pending;
		step.writer.toolCall(pending.call);
		step.writer.usage(this.#contextTokens, this.#takeUnreportedUsage(conversationId, step.writer.output.model));
		const transcript = [...step.messages, step.writer.output];
		const digest = transcriptDigest(transcript);
		step.writer.finish("toolUse", { type: "vibeCli", conversationId, digest });
		this.#commitLedger(conversationId, transcript, step.systemKey, pending.call.id);
		step.done.resolve();
		// Its hold limit passed while queued; omp still runs it and Vibe receives the result in a new turn.
		if (pending.expired) this.#detach(pending);
	}

	/** Answer every queued sibling call; none of them ran. */
	#dropQueued(output: McpToolOutput): void {
		for (const call of this.#queued.splice(0)) {
			call.expiry.cancel();
			call.settle(output);
		}
	}

	/** A finished prompt owes no announcements; dropping them keeps one turn's misses from delaying the next. */
	#resetAnnouncements(): void {
		for (const waiter of this.#announcementWaiters) waiter.finish(false);
		this.#announced.clear();
		this.#unannounced.clear();
	}

	/** Resolves false when Vibe's announcement misses the timeout or the turn stops first. */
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
		const timer = this.#options.schedule(this.#options.announcementTimeoutMs, () => {
			this.#unannounced.set(name, (this.#unannounced.get(name) ?? 0) + 1);
			waiter.finish(false);
		});
		this.#announcementWaiters.add(waiter);
		return result.promise;
	}

	#onUpdate(notification: SessionNotification): void {
		if (this.#loading || !this.#turn || notification.sessionId !== this.#conversation?.id || this.#turn.cancelling)
			return;
		const update = notification.update;
		const writer = this.#step?.aborted ? undefined : this.#step?.writer;
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
			case "agent_thought_chunk": {
				if (update.content.type !== "text") return;
				if (update.sessionUpdate === "agent_message_chunk") writer?.text(update.content.text);
				else writer?.thinking(update.content.text);
				return;
			}
			case "usage_update":
				this.#contextTokens = update.used;
				return;
			case "tool_call": {
				const name = bridgeToolName(update);
				if (!name) return;
				const late = this.#unannounced.get(name) ?? 0;
				if (late > 0) {
					this.#unannounced.set(name, late - 1);
					return;
				}
				const waiter = [...this.#announcementWaiters].find(candidate => candidate.name === name);
				if (waiter) waiter.finish(true);
				else this.#announced.set(name, (this.#announced.get(name) ?? 0) + 1);
				return;
			}
		}
	}

	#turnEnded(turn: Turn, response: PromptResponse): void {
		if (this.#turn !== turn || turn.cancelling) return;
		logger.debug("Vibe CLI turn ended", {
			sessionId: turn.conversationId,
			model: turn.modelId,
			stopReason: response.stopReason,
			hasStep: this.#step !== undefined,
			pending: this.#pending?.state,
		});
		this.#turn = undefined;
		this.#resetAnnouncements();
		const step = this.#step;
		if (!step || step.writer.done || this.#pending) {
			this.#fail(new Error("Vibe CLI ended a turn while its tool was still parked"));
			return;
		}
		if (response.stopReason === "cancelled") {
			this.#fail(new Error("Vibe CLI cancelled the request"));
			return;
		}
		const writer = step.writer;
		if (
			!writer.output.content.some(
				block => (block.type === "text" && block.text.trim().length > 0) || block.type === "toolCall",
			)
		) {
			this.#fail(new Error("Vibe CLI ended the request without a usable response"));
			return;
		}
		writer.usage(this.#contextTokens, this.#takeUnreportedUsage(turn.conversationId, turn.modelId));
		const transcript = [...step.messages, writer.output];
		const digest = transcriptDigest(transcript);
		const payload: VibeCliPayload = {
			type: "vibeCli",
			conversationId: turn.conversationId,
			digest,
		};
		writer.finish(response.stopReason === "max_tokens" ? "length" : "stop", payload);
		this.#commitLedger(turn.conversationId, transcript, step.systemKey);
		step.done.resolve();
	}

	#fail(error: unknown): void {
		logger.debug("Vibe CLI step failed", { error: error instanceof Error ? error.message : String(error) });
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
	usage: ReportedVibeUsage;
}

/** The sum of two of Vibe's per-prompt token totals; thought tokens stay absent until a prompt reports them. */
function addUsage(total: ReportedVibeUsage, usage: VibeUsage): ReportedVibeUsage {
	const cacheReadMissing =
		total.cacheReadMissing === true || total.cachedReadTokens == null || usage.cachedReadTokens == null;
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
		...(cacheReadMissing ? { cacheReadMissing: true } : {}),
	};
}

function isMessageRole(value: unknown): value is Message["role"] {
	return value === "user" || value === "developer" || value === "assistant" || value === "toolResult";
}

function parseLedgerPart(value: unknown): LedgerPart | undefined {
	if (!isRecord(value)) return undefined;
	if (value.type === "text" && typeof value.text === "string") return { type: "text", text: value.text };
	if (
		(value.type === "thinking" || value.type === "image" || value.type === "toolCall") &&
		typeof value.value === "string"
	) {
		return { type: value.type, value: value.value };
	}
	return undefined;
}

function parseLedgerEntry(value: unknown): LedgerEntry | undefined {
	if (!isRecord(value) || typeof value.digest !== "string" || !isMessageRole(value.role)) return undefined;
	let parts: LedgerPart[] | undefined;
	if (value.parts !== undefined) {
		if (!Array.isArray(value.parts)) return undefined;
		parts = [];
		for (const rawPart of value.parts) {
			const part = parseLedgerPart(rawPart);
			if (!part) return undefined;
			parts.push(part);
		}
	}
	if (value.turnDigest !== undefined && typeof value.turnDigest !== "string") return undefined;
	let toolResult: LedgerEntry["toolResult"];
	if (value.toolResult !== undefined) {
		if (
			!isRecord(value.toolResult) ||
			typeof value.toolResult.id !== "string" ||
			typeof value.toolResult.name !== "string" ||
			typeof value.toolResult.isError !== "boolean"
		) {
			return undefined;
		}
		toolResult = {
			id: value.toolResult.id,
			name: value.toolResult.name,
			isError: value.toolResult.isError,
		};
	}
	return {
		digest: value.digest,
		role: value.role,
		...(parts !== undefined ? { parts } : {}),
		...(value.turnDigest !== undefined ? { turnDigest: value.turnDigest } : {}),
		...(toolResult !== undefined ? { toolResult } : {}),
	};
}

/** Read model, thinking and mode choices from a Vibe session's `configOptions` and `modes`. */
function readConfigOptions(
	options: SessionConfigOption[] | null | undefined,
	modes?: SessionModeState | null,
): Partial<Conversation> {
	const select = (id: string) => {
		const option = options?.find(candidate => candidate.id === id);
		return option?.type === "select" ? option : undefined;
	};
	const model = select("model");
	const thinking = select("thinking");
	const mode = select("mode");
	const modeIds = modes?.availableModes.map(entry => entry.id) ?? mode?.options.map(choice => choice.value);
	return {
		model: model?.currentValue,
		models: model?.options.map(choice => choice.value),
		effort: thinking?.currentValue,
		efforts: thinking?.options.map(choice => choice.value),
		mode: mode?.currentValue ?? modes?.currentModeId,
		modes: modeIds,
	};
}

/** Vibe `tool_call` updates name host tools `mcp_omp.<name>` in `_meta.tool_name` and the title. */
function bridgeToolName(update: { title?: string | null; _meta?: Record<string, unknown> | null }): string | undefined {
	const meta = isRecord(update._meta) ? update._meta : undefined;
	const raw = typeof meta?.tool_name === "string" ? meta.tool_name : (update.title ?? "");
	return VIBE_MCP_TOOL_NAME.exec(raw)?.[1];
}

/** The host system prompt Vibe cannot take through `session/new`, sent as the first prompt block. */
function systemPromptBlocks(system: string): ContentBlock[] {
	if (!system.trim()) return [];
	return [{ type: "text", text: prompt.render(systemPromptTemplate, { system }) }];
}

/** Production ACP subprocess and its loopback MCP server. Every resource is closed if spawning or setup throws. */
async function startTransport(options: VibeTransportOptions): Promise<VibeTransport> {
	const binary = options.binary;
	options.signal.throwIfAborted();
	let vibe: VibeAcpProcess | undefined;
	const bridge = new McpHttpBridge(options.tools, options.onCall);
	try {
		vibe = spawnVibeAcp({ binary, cwd: options.cwd, onUpdate: options.onUpdate });
	} catch (error) {
		bridge.close();
		throw error;
	}
	const process = vibe;
	const mcpServer: McpServer = {
		type: "http",
		name: VIBE_MCP_SERVER_NAME,
		url: bridge.url,
		headers: bridge.headers,
	};
	return {
		connection: process.connection,
		mcpServer,
		exited: process.exited,
		close: () => {
			bridge.close();
			process.close();
		},
	};
}

/** Project a tool onto MCP `tools/list`; Vibe owns its tool naming and schema conversion. */
function toMcpTool(tool: Tool): McpToolDefinition {
	const schema: unknown = normalizeSchemaForMCP(toolWireSchema(tool));
	if (!isRecord(schema)) throw new Error(`Invalid schema for Vibe CLI tool ${tool.name}`);
	return { name: tool.name, description: tool.description, inputSchema: schema };
}

function errorOutput(text: string): McpToolOutput {
	return { content: [{ type: "text", text }], isError: true };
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

function scheduleTimer(delayMs: number, callback: () => void): VibeTimer {
	const timer = setTimeout(callback, delayMs);
	return { cancel: () => clearTimeout(timer) };
}

async function withTimeout<T>(operation: Promise<T>, ms: number, message: string, schedule: VibeScheduler): Promise<T> {
	const timeout = Promise.withResolvers<never>();
	const timer = schedule(ms, () => timeout.reject(new Error(message)));
	try {
		return await Promise.race([operation, timeout.promise]);
	} finally {
		timer.cancel();
	}
}
