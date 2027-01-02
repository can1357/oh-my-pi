/**
 * One stateful agy ACP conversation across omp's per-step stream calls.
 * MCP tool calls park between steps. A deadline cancels and drains the ACP
 * prompt before releasing its MCP response; the actual late result is sent
 * only in a subsequent prompt. Failed drains kill the process and reseed.
 */
import { $which, isRecord, logger, stableStringifyJson } from "@oh-my-pi/pi-utils";
import type {
	ContentBlock,
	ClientSideConnection,
	PromptResponse,
	SessionConfigOption,
	SessionNotification,
	Usage as AgyUsage,
} from "@oh-my-pi/pi-utils/acp";
import type {
	AntigravityCliCheckpoint,
	Context,
	Message,
	Model,
	ProviderSessionState,
	Tool,
	ToolCall,
} from "../../types";
import { normalizeSchemaForMCP, toolWireSchema } from "../../utils/schema";
import { type JsonSchemaValidationResult, validateJsonSchemaValue } from "../../utils/schema/json-schema-validator";
import {
	type AgyAcpProcess,
	FINAL_NOTICE,
	mapAgyError,
	quotaNotice,
	rateLimitError,
	spawnAgyAcp,
	writeAgentDefinition,
} from "./acp";
import agentDefinition from "./agent.md" with { type: "text" };
import { resolveAgyBinary } from "./binary";
import {
	appendLedger,
	conversationStorePath,
	deleteConversation,
	forkConversation,
	isConversationAtCheckpoint,
	locateConversation,
	readConversationCheckpoint,
	readLedger,
} from "./conversation-store";
import { type McpCallHandler, McpBridge, type McpToolDefinition, type McpToolOutput } from "./mcp-bridge";
import {
	inputBlocks,
	type Ledger,
	lateToolResultPrompt,
	latestConversationId,
	ledgerEntries,
	planTurn,
	replayPrompt,
	ReplayLimitError,
	toolResultDelivery,
	transcriptDigest,
} from "./reconcile";
import type { StepWriter } from "./step-writer";

const AGENT_NAME = "bridge";
const STARTUP_TIMEOUT_MS = 60_000;
const ANNOUNCEMENT_TIMEOUT_MS = 2_000;
// Leave enough time to force-stop a process that never acknowledges cancellation.
const HOLD_LIMIT_MS = 165_000;
const CANCEL_TIMEOUT_MS = 5_000;
// agy accepts a steer by settling its in-flight prompt, which waits out the whole model call.
const STEER_TIMEOUT_MS = 120_000;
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
	/** Account-scoped agy configuration and conversation directory; a session's conversation follows it. */
	geminiDir: string;
	cwd?: string;
	reasoning?: string;
	signal?: AbortSignal;
	/** Non-secret credential revision; a changed revision restarts agy's native token cache. */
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
}

/** Arguments for the production transport or an isolated test transport. */
export interface AgyTransportOptions {
	geminiDir: string;
	cwd: string;
	tools: readonly McpToolDefinition[];
	/** Resolved agy executable, installed before the setup deadline starts. */
	binary: string;
	signal: AbortSignal;
	onCall: McpCallHandler;
	onUpdate(notification: SessionNotification): void;
}

/** A scheduled host deadline; cancellation must be idempotent. */
export interface AgyTimer {
	cancel(): void;
}

/** Clock seam keeps lifecycle tests isolated from global timers. */
export type AgyScheduler = (delayMs: number, callback: () => void) => AgyTimer;

/** Dependency seam for deterministic ACP lifecycle tests, not an alternative inference API. */
export interface AgyHostOptions {
	/**
	 * Resolves the agy binary, installing the managed release if needed, before the
	 * ACP setup deadline starts. The download has its own stall timeout and may
	 * outlast `startupTimeoutMs`; while it waits, the step's stream tracks it as
	 * local work so the stream watchdog does not read the silence as a stall.
	 */
	resolveBinary?: () => Promise<string>;
	startTransport?: (options: AgyTransportOptions) => Promise<AgyTransport>;
	holdLimitMs?: number;
	cancelTimeoutMs?: number;
	/**
	 * How long a steering prompt may wait for agy to settle its in-flight prompt; accepting a
	 * steer waits out the entire previous model call. Independent of the parked tool's hold
	 * limit: the hold-limit expiry timer is cancelled before the steer is sent, so it cannot
	 * backstop this wait.
	 */
	steerTimeoutMs?: number;
	announcementTimeoutMs?: number;
	startupTimeoutMs?: number;
	/** Stop an idle, turn-free ACP process after this long; disk history reloads on the next turn. */
	idleStopMs?: number;
	schedule?: AgyScheduler;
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
	/** `model` value last sent to agy; differs from `model` for effort-suffixed rosters. */
	agyModel?: string;
	/** `model` values agy advertises; undefined when it reported none. */
	agyModels?: string[];
	effort?: string;
	defaultEffort?: string;
	requestedEffort?: string;
}

interface ActiveStep {
	writer: StepWriter;
	messages: readonly Message[];
	done: PromiseWithResolvers<void>;
	interrupted: PromiseWithResolvers<never>;
	/** Resolves once an abort's turn cancellation has settled (acknowledged or failed); retries wait on it. */
	aborting: PromiseWithResolvers<void>;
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

/** The session-state map entry holding a host, so the host can drop itself when its session is released. */
export interface AgyHostSession {
	id: string;
	key: string;
	states: Map<string, ProviderSessionState>;
	/** Explicit caller-supplied session id; omitted when `id` is a fallback like `"default"`. */
	ownerId?: string;
}

/** Owns one ACP process and its live ledger; callers must retain it between tool steps. */
export class AgyHost implements ProviderSessionState {
	#geminiDir = "";
	readonly #options: Required<AgyHostOptions>;
	readonly #session: AgyHostSession | undefined;
	/** Conversations this host created, by the account directory holding them. */
	readonly #ownedConversations = new Map<string, string>();
	/** Pre-existing stores belonging to this session that may reload in place (never deleted by dispose). */
	readonly #resumedConversations = new Map<string, string>();
	readonly #exits = new Set<Promise<number>>();
	#process: AgyProcess | undefined;
	#conversation: Conversation | undefined;
	#ledger: Ledger | undefined;
	/** Ledger entries already recorded on disk for a conversation. */
	#recorded: { conversationId: string; entries: number } | undefined;
	#pending: PendingCall | undefined;
	/** Sibling calls from the parked call's model response, in agy's order; omp receives each as its own step. */
	readonly #queued: PendingCall[] = [];
	#step: ActiveStep | undefined;
	#turn: Turn | undefined;
	readonly #turns = new Set<Turn>();
	/** The in-flight loadSession RPC: updates are its history replay while set, and an abort drains it. */
	#loading: Promise<unknown> | undefined;
	/** The in-flight closeSession RPC: an abort drains it. */
	#closing: Promise<unknown> | undefined;
	/** The in-flight #configure operation, tracked apart from the #setup race so an abort can drain it. */
	#configuring: Promise<void> | undefined;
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
	/** Calls that ran before their announcement; each late announcement is absorbed instead of credited to a later call. */
	#unannounced = new Map<string, number>();
	#announcementWaiters = new Set<{ name: string; finish(announced: boolean): void }>();

	constructor(options: AgyHostOptions = {}, session?: AgyHostSession) {
		this.#session = session;
		this.#options = {
			// A host given an injected transport (tests) owns its own binary; only the
			// production transport needs the managed install resolved here.
			resolveBinary:
				options.resolveBinary ?? (options.startTransport ? async () => "agy" : () => resolveAgyBinary()),
			startTransport: options.startTransport ?? startTransport,
			holdLimitMs: options.holdLimitMs ?? HOLD_LIMIT_MS,
			cancelTimeoutMs: options.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS,
			steerTimeoutMs: options.steerTimeoutMs ?? STEER_TIMEOUT_MS,
			announcementTimeoutMs: options.announcementTimeoutMs ?? ANNOUNCEMENT_TIMEOUT_MS,
			startupTimeoutMs: options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS,
			idleStopMs: options.idleStopMs ?? IDLE_STOP_MS,
			schedule: options.schedule ?? scheduleTimer,
		};
		if (
			this.#options.holdLimitMs <= 0 ||
			this.#options.cancelTimeoutMs <= 0 ||
			this.#options.steerTimeoutMs <= 0 ||
			this.#options.holdLimitMs + this.#options.cancelTimeoutMs >= 180_000
		) {
			throw new Error("Antigravity CLI cancellation must finish before its 180s MCP deadline");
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
	async step(model: Model, context: Context, options: AgyStepOptions, writer: StepWriter): Promise<void> {
		const prior = this.#step;
		// A superseded step's cancellation may still be settling after its step() rejected;
		// wait for its acknowledgement before touching the turn it is cancelling.
		if (prior?.aborted) await prior.aborting.promise;
		else if (prior) throw new Error("Antigravity CLI is already running a request for this session");
		if (this.#step && this.#step !== prior)
			throw new Error("Antigravity CLI is already running a request for this session");
		this.#cancelIdleStop();
		const step: ActiveStep = {
			writer,
			messages: context.messages,
			done: Promise.withResolvers<void>(),
			interrupted: Promise.withResolvers<never>(),
			aborting: Promise.withResolvers<void>(),
			controller: new AbortController(),
			aborted: false,
		};
		step.done.promise.catch(() => undefined);
		step.interrupted.promise.catch(() => undefined);
		this.#step = step;
		// A new account directory also changes the credential, which restarts agy there.
		this.#geminiDir = options.geminiDir;
		const onAbort = () => {
			if (step.aborted) return;
			step.aborted = true;
			const error = new Error("Request was aborted");
			step.controller.abort(error);
			step.interrupted.reject(error);
			step.done.reject(error);
			// Cancel the in-flight turn so agy settles, but keep the process and ledger:
			// a caller abort says nothing about their health. Unresponsive agy cannot be trusted.
			// The parked call settles only after the cancellation is acknowledged, like
			// #detach/#abandonTurn; a retry waits on `aborting` so it cannot race the ack.
			const cancelled = errorOutput("Tool call cancelled: the host stopped this turn.");
			void (async () => {
				try {
					if (this.#turn) await this.#cancelTurn();
					// A configure racing this abort still lands its cache writes once the RPC settles;
					// draining it here (before `aborting` resolves) makes a retry re-configure against
					// the model's actual native state instead of prompting on the abandoned model.
					// A reload still replays history until it replies, which must not reach the retry.
					// A rejected drain keeps cache and native in agreement (writes follow a successful
					// RPC only), and the retry re-attempts the operation, so it is not a host failure.
					// One that never replies is: the process cannot be trusted.
					const inFlight: Promise<unknown> | undefined = this.#configuring ?? this.#loading ?? this.#closing;
					if (inFlight) {
						await withTimeout(
							inFlight.catch(() => undefined),
							this.#options.cancelTimeoutMs,
							"Antigravity CLI did not finish session setup after cancellation",
							this.#options.schedule,
						);
					}
					// Keep the settled call as a detached token: the caller's actual tool
					// result reaches agy exactly once via the late-result prompt on retry,
					// instead of downgrading the retry to a fresh replay.
					const pending = this.#pending;
					if (pending?.state === "parked") {
						pending.expiry.cancel();
						pending.state = "detached";
						pending.settle(cancelled);
					}
					this.#dropQueued(cancelled);
				} catch {
					this.#fail(error);
				} finally {
					step.aborting.resolve();
				}
			})();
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
			const agy = this.#process;
			const processMoves = !agy || agy.toolsKey !== toolsKey || agy.cwd !== cwd;
			const credentialChanged = agy?.credentialVersion !== options.credentialVersion;
			const locations = new Map<string, string | undefined>();
			const locate = (id: string): string | undefined => {
				if (locations.has(id)) return locations.get(id);
				const found = locateConversation(this.#geminiDir, id);
				locations.set(id, found);
				return found;
			};
			const hasConversation = (id: string): boolean => {
				try {
					return locate(id) !== undefined;
				} catch (error) {
					logger.debug("Antigravity CLI conversation store is unreadable", { error: String(error) });
					return false;
				}
			};
			const recordedLedger = (id: string): Ledger | undefined => this.#recordedLedger(id)?.ledger;
			const reattached = !this.#ledger ? this.#reattach(context.messages) : undefined;
			let plan = planTurn(context.messages, this.#ledger, recordedLedger, hasConversation);
			if (reattached && plan.kind === "resume") {
				// A failed prompt may have left its input in the store; a checkpoint at the ledger's end rewinds it exactly.
				// When this session owns the store in the current account directory and no rows follow the checkpoint,
				// resuming in place preserves the conversation id (and prompt cache) without a fork.
				const exact = planTurn(context.messages, undefined, recordedLedger, hasConversation);
				if (exact.kind === "restore" && exact.replay.length === plan.input.length + (plan.toolResult ? 1 : 0)) {
					if (
						reattached.ownerMatches &&
						exact.conversationId === reattached.conversationId &&
						isConversationAtCheckpoint(this.#geminiDir, exact.conversationId, {
							checkpoint: exact.checkpoint,
							digest: exact.digest,
						})
					) {
						this.#resumedConversations.set(exact.conversationId, this.#geminiDir);
					} else {
						plan = exact;
					}
				}
			}
			const parkedTurnMoves =
				this.#pending?.state !== "detached" &&
				this.#pending !== undefined &&
				(processMoves ||
					this.#conversation?.systemKey !== systemKey ||
					this.#conversation.model !== model.id ||
					this.#conversation.requestedEffort !== options.reasoning);
			// A loaded conversation owes a tool result only to its parked call; a reloaded one takes it late.
			if (
				plan.kind === "resume" &&
				(!this.#conversation || parkedTurnMoves || (plan.toolResult && !this.#pending && this.#conversation.loaded))
			) {
				plan = planTurn(context.messages, undefined, recordedLedger, hasConversation);
			}
			// Validate the replay before abandoning the live turn: an oversized replay is a
			// pre-send local error, so reject this step without wiping process, ledger, or conversation.
			const buildReplay = (replayMessages: readonly Message[]): ContentBlock[] => {
				try {
					return replayPrompt(replayMessages);
				} catch (error) {
					if (!(error instanceof ReplayLimitError)) throw error;
					step.controller.abort(error);
					step.interrupted.reject(error);
					step.done.reject(error);
					throw error;
				}
			};
			let replay: ContentBlock[] | undefined;
			if (plan.kind !== "resume") replay = buildReplay(plan.replay);
			// The fallback replay (all supplied messages) is built only where restoration
			// actually falls back to it (fork or load failure): a healthy checkpoint restore
			// sends only its suffix, so an oversized full transcript must not block it.
			// #abandonTurn has already cleared the ledger by then, so snapshot it (and the
			// process, and the absence of a parked call it would settle) to restore on a
			// ReplayLimitError, keeping the pre-send rejection free of any host fail-wipe.
			const restoreLedger = plan.kind === "restore" ? this.#ledger : undefined;
			const restoreProcess = this.#process;
			const buildFallbackReplay = (): ContentBlock[] => {
				try {
					return buildReplay(context.messages);
				} catch (error) {
					if (
						error instanceof ReplayLimitError &&
						restoreLedger &&
						!restoreLedger.pendingToolCallId &&
						this.#process === restoreProcess &&
						!this.#pending
					)
						this.#ledger = restoreLedger;
					throw error;
				}
			};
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
				if (!conversation) throw new Error("Antigravity CLI conversation was lost");
				if (!conversation.loaded || conversation.systemKey !== systemKey) loadId = conversation.id;
			} else if (plan.kind === "restore") {
				try {
					const from = locate(plan.conversationId);
					if (!from) throw new Error("Antigravity CLI checkpoint store is missing");
					const { checkpoint, digest } = plan;
					loadId = this.#own(forkConversation(from, plan.conversationId, this.#geminiDir, { checkpoint, digest }));
				} catch {
					logger.debug("Antigravity CLI checkpoint unavailable; replaying the supplied transcript");
					plan = { kind: "fresh", replay: [...context.messages] };
					replay = buildFallbackReplay();
				}
			}
			if (loadId) {
				try {
					await this.#setup(this.#loadConversation(this.#claim(loadId), system, systemKey, cwd));
				} catch (error) {
					if (step.controller.signal.aborted) throw error;
					// A store can outlive an incompatible native CLI version. Do not reuse a partial load.
					// Build the fallback replay before stopping the process, which restoring the
					// ledger on an oversized replay requires; the process stops either way.
					let fallbackReplay: ContentBlock[];
					try {
						fallbackReplay = buildFallbackReplay();
					} finally {
						this.#stopProcess();
					}
					await this.#startProcess(tools, toolsKey, cwd, step, options.credentialVersion);
					plan = { kind: "fresh", replay: [...context.messages] };
					replay = fallbackReplay;
				}
			}
			if (plan.kind === "fresh") {
				await this.#setup(this.#unloadConversation());
				const created = await this.#setup(
					this.#requireProcess().connection.newSession({ cwd, mcpServers: [], _meta: systemMeta(system) }),
				);
				conversationStorePath(this.#geminiDir, created.sessionId);
				this.#own(created.sessionId);
				this.#conversation = {
					id: created.sessionId,
					systemKey,
					loaded: true,
					agyModels: modelValues(created.configOptions),
					defaultEffort: thoughtLevel(created.configOptions),
				};
				this.#contextTokens = 0;
				this.#unreportedUsage = undefined;
			}
			await this.#setup(this.#configure(model, options.reasoning));
			step.controller.signal.throwIfAborted();
			if (plan.kind === "resume") {
				const pending = this.#pending;
				if (pending?.drain) await this.#setup(pending.drain);
				if (plan.toolResult && (!pending || pending.state === "detached")) {
					this.#releasePending();
					this.#prompt(model.id, [...lateToolResultPrompt(plan.toolResult), ...plan.input.flatMap(inputBlocks)]);
				} else {
					pending?.expiry.cancel();
					const delivery = plan.toolResult && toolResultDelivery(plan.toolResult);
					const steer = [...(delivery?.prompt ?? []), ...plan.input.flatMap(inputBlocks)];
					if (!delivery && steer.length === 0)
						throw new Error("Antigravity CLI has nothing new to send for this request");
					if (steer.length > 0) {
						const previous = this.#turn;
						this.#prompt(model.id, steer);
						// The old prompt settling proves agy accepted the steer before the held tool resumes.
						if (previous) await this.#awaitSteerAcceptance(previous);
					}
					if (pending?.drain) await this.#setup(pending.drain);
					if (delivery) {
						if (this.#pending !== pending || !pending || pending.state !== "parked")
							throw new Error("Antigravity CLI tool continuation was interrupted");
						this.#releasePending()?.settle(delivery.mcp);
						// agy awaits every sibling call of one response, so the next one becomes this step's tool call.
						const sibling = this.#queued.shift();
						if (sibling) this.#park(sibling, step);
					}
				}
			} else {
				if (!replay?.length) throw new Error("Antigravity CLI has nothing new to send for this request");
				this.#prompt(model.id, replay);
			}
			await step.done.promise;
		} catch (error) {
			if (error instanceof ReplayLimitError && !step.aborted) throw error;
			// A caller abort already cancelled the turn without tearing down the host;
			// #fail from there would kill a process agy may still be settling on.
			if (!step.aborted) this.#fail(error);
			throw step.aborted ? new Error("Request was aborted") : mapAgyError(error);
		} finally {
			options.signal?.removeEventListener("abort", onAbort);
			if (this.#step === step) {
				if (step.aborted) {
					// Stay registered until the abort settles so a retry awaits `aborting`
					// instead of racing the still-unacknowledged cancellation.
					void step.aborting.promise.then(() => {
						if (this.#step === step) this.#step = undefined;
						this.#armIdleStop();
					});
				} else this.#step = undefined;
			}
			this.#armIdleStop();
		}
	}

	/** A finished side request: forget its map entry, stop agy and delete the conversations this host created. */
	releaseSession(sessionId: string): Promise<void> | undefined {
		const session = this.#session;
		if (session?.id !== sessionId) return;
		session.states.delete(session.key);
		return this.dispose().catch(error => {
			logger.debug("Antigravity CLI released session did not dispose cleanly", { error: String(error) });
		});
	}

	/** Immediately stop all work and settle promises/timers; retained disk history can still be forked. */
	close(): void {
		this.#cancelIdleStop();
		this.#fail(new Error("Antigravity CLI session closed"));
		this.#conversation = undefined;
		this.#unreportedUsage = undefined;
	}

	/** Stop first, await process exit, then remove only conversations this host created (never fork sources). */
	async dispose(): Promise<void> {
		this.close();
		await withTimeout(
			Promise.all(this.#exits),
			this.#options.cancelTimeoutMs,
			"Antigravity CLI did not exit",
			this.#options.schedule,
		);
		await Promise.all([...this.#ownedConversations].map(([id, dir]) => deleteConversation(dir, id)));
		this.#ownedConversations.clear();
		this.#resumedConversations.clear();
	}

	async #setup<T>(operation: Promise<T>): Promise<T> {
		const step = this.#step;
		if (!step) throw new Error("Antigravity CLI request ended during setup");
		return withTimeout(
			Promise.race([operation, step.interrupted.promise]),
			this.#options.startupTimeoutMs,
			"Antigravity CLI setup timed out",
			this.#options.schedule,
		);
	}

	/**
	 * Steer acceptance waits out the whole previous model call, so it uses its own
	 * `steerTimeoutMs` instead of the `startupTimeoutMs` cap that #setup enforces.
	 */
	async #awaitSteerAcceptance(previous: Turn): Promise<void> {
		const step = this.#step;
		if (!step) throw new Error("Antigravity CLI request ended during setup");
		await Promise.race([
			withTimeout(
				previous.response.promise,
				this.#options.steerTimeoutMs,
				"Antigravity CLI did not accept steering",
				this.#options.schedule,
			),
			step.interrupted.promise,
		]);
	}

	#requireProcess(): AgyProcess {
		if (!this.#process) throw new Error("Antigravity CLI process is unavailable");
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
		// Resolve the managed binary before arming the ACP setup deadline: a slow
		// download refreshes its own stall timer on every chunk and may outlast
		// `startupTimeoutMs`, which still bounds spawning and initialization.
		// Tracked as local work so the stream watchdog likewise waits it out,
		// and raced with the step's interruption so a cancelled request does not
		// wait for an install that continues in the background.
		const binary = await step.writer.trackLocalWork(
			Promise.race([this.#options.resolveBinary(), step.interrupted.promise]),
		);
		const token = {};
		const starting = this.#options.startTransport({
			geminiDir: this.#geminiDir,
			cwd,
			tools,
			binary,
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
		});
		void starting.then(
			transport => {
				if (step.controller.signal.aborted) transport.close();
			},
			() => undefined,
		);
		const transport = await this.#setup(starting);
		const agy: AgyProcess = {
			connection: transport.connection,
			exited: transport.exited,
			close: () => transport.close(),
			token,
			toolsKey,
			credentialVersion,
			tools: new Map(tools.map(tool => [tool.name, tool])),
			cwd,
			onClosed: () => {
				if (this.#process === agy) this.#fail(new Error("Antigravity CLI ACP connection closed"));
			},
		};
		this.#exits.add(transport.exited);
		void transport.exited.then(
			code => {
				this.#exits.delete(transport.exited);
				if (this.#process === agy) this.#fail(new Error(`Antigravity CLI exited with code ${code}`));
			},
			() => {
				if (this.#process === agy) this.#fail(new Error("Antigravity CLI process exit failed"));
			},
		);
		// Assign #process only after initialize resolves: an abort during startup skips
		// #fail, so a half-started process must never become the reusable live one.
		// The token checks above keep callbacks inert while unassigned; if initialize
		// fails (or the step aborts) the transport is closed and never exits-registered
		// as the live process.
		try {
			await this.#setup(
				agy.connection.initialize({
					protocolVersion: 1,
					clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
					clientInfo: { name: "bridge", title: "Host tool bridge", version: "1" },
				}),
			);
		} catch (error) {
			transport.close();
			throw error;
		}
		if (step.controller.signal.aborted) {
			transport.close();
			throw new Error("Antigravity CLI startup was aborted");
		}
		this.#process = agy;
		agy.connection.signal.addEventListener("abort", agy.onClosed, { once: true });
		if (agy.connection.signal.aborted) agy.onClosed();
	}

	#stopProcess(): void {
		const agy = this.#process;
		this.#process = undefined;
		if (this.#turn || this.#pending) this.#ledger = undefined;
		this.#turn?.stopped.reject(new Error("Antigravity CLI turn stopped"));
		this.#turn = undefined;
		for (const turn of this.#turns) {
			const error = new Error("Antigravity CLI turn stopped");
			turn.stopped.reject(error);
			turn.response.reject(error);
		}
		this.#turns.clear();
		const cancelled = errorOutput("Tool call cancelled: the host stopped this turn.");
		this.#releasePending()?.settle(cancelled);
		this.#dropQueued(cancelled);
		this.#resetAnnouncements();
		// Operations on a stopped process may never settle; no later abort should drain them.
		this.#configuring = undefined;
		this.#loading = undefined;
		this.#closing = undefined;
		if (this.#conversation) this.#conversation.loaded = false;
		if (agy) {
			agy.connection.signal.removeEventListener("abort", agy.onClosed);
			agy.close();
		}
	}

	async #unloadConversation(): Promise<void> {
		const conversation = this.#conversation;
		if (conversation?.loaded) {
			const closing = this.#requireProcess().connection.closeSession({ sessionId: conversation.id });
			this.#closing = closing;
			try {
				await closing;
				conversation.loaded = false;
			} finally {
				if (this.#closing === closing) this.#closing = undefined;
			}
		}
	}

	/** The ledger recorded for conversation `id` and the account directory that holds it; undefined when unreadable. */
	#recordedLedger(id: string): { from: string; ledger: Ledger } | undefined {
		try {
			const from = locateConversation(this.#geminiDir, id);
			const ledger = from ? readLedger(from, id) : undefined;
			return from && ledger ? { from, ledger } : undefined;
		} catch (error) {
			logger.debug("Antigravity CLI conversation ledger is unreadable", { error: String(error) });
			return undefined;
		}
	}

	/**
	 * Without a live ledger, take up the on-disk conversation the newest step ran in, as its
	 * recorded ledger describes it; `planTurn` resumes it only while that ledger still holds.
	 * The store may also hold the input of a prompt that failed after the ledger was recorded;
	 * resuming then delivers that input again.
	 */
	#reattach(messages: readonly Message[]): { conversationId: string; ownerMatches: boolean } | undefined {
		const id = latestConversationId(messages);
		// Only another live conversation keeps the host. A stopped one yields, such as a fork whose first
		// step failed before any published step named it.
		if (!id || (this.#conversation?.loaded && this.#conversation.id !== id)) return undefined;
		const recorded = this.#recordedLedger(id);
		if (!recorded) return undefined;
		const { from, ledger } = recorded;
		const ownerId = this.#session?.ownerId;
		const ownerMatches = from === this.#geminiDir && ownerId !== undefined && ledger.ownerSessionId === ownerId;
		if (this.#conversation?.id !== id) this.#conversation = { id, systemKey: "", loaded: false };
		this.#ledger = ledger;
		this.#recorded = { conversationId: id, entries: ledger.entries.length };
		return { conversationId: id, ownerMatches };
	}

	/**
	 * The conversation to load for `id`. A conversation this host created — or resumed for the same omp
	 * session — in the current account directory loads in place, preserving its `cascade_id` and prompt
	 * cache; a rotated account or another session sharing the transcript forks its own copy.
	 */
	#claim(id: string): string {
		if (this.#ownedConversations.get(id) === this.#geminiDir) return id;
		if (this.#resumedConversations.get(id) === this.#geminiDir) return id;
		const from = locateConversation(this.#geminiDir, id);
		if (!from) throw new Error("Antigravity CLI conversation store is missing");
		return this.#own(forkConversation(from, id, this.#geminiDir));
	}

	#own(id: string): string {
		this.#ownedConversations.set(id, this.#geminiDir);
		return id;
	}

	/** Hold `transcript` as the conversation's content and record what is new in its on-disk ledger. */
	#commitLedger(conversationId: string, transcript: readonly Message[], pendingToolCallId?: string): void {
		const ownerId = this.#session?.ownerId;
		const ledger: Ledger = {
			entries: ledgerEntries(transcript),
			pendingToolCallId,
			...(ownerId !== undefined ? { ownerSessionId: ownerId } : {}),
		};
		this.#ledger = ledger;
		const recorded = this.#recorded?.conversationId === conversationId ? this.#recorded.entries : 0;
		try {
			appendLedger(this.#geminiDir, conversationId, ledger, recorded);
			this.#recorded = { conversationId, entries: ledger.entries.length };
		} catch (error) {
			this.#recorded = undefined;
			logger.debug("Antigravity CLI ledger was not recorded", { error: String(error) });
		}
	}

	async #loadConversation(id: string, system: string, systemKey: string, cwd: string): Promise<void> {
		conversationStorePath(this.#geminiDir, id);
		const agy = this.#requireProcess();
		// Captured before the close: a retry may own #step by the time it replies.
		const step = this.#step;
		const interrupted = () => this.#process !== agy || step !== this.#step || step?.controller.signal.aborted;
		await this.#unloadConversation();
		if (interrupted()) throw new Error("Antigravity CLI load was interrupted");
		const loading = agy.connection.loadSession({
			sessionId: id,
			cwd,
			mcpServers: [],
			_meta: systemMeta(system),
		});
		this.#loading = loading;
		try {
			const loaded = await loading;
			if (interrupted()) throw new Error("Antigravity CLI load was interrupted");
			this.#conversation = {
				id,
				systemKey,
				loaded: true,
				agyModels: modelValues(loaded.configOptions),
				defaultEffort: thoughtLevel(loaded.configOptions),
			};
			this.#contextTokens = 0;
		} finally {
			if (this.#loading === loading) this.#loading = undefined;
		}
	}

	async #configure(model: Model, effort: string | undefined): Promise<void> {
		// Track the underlying operation, not the #setup race over it: an abort rejects
		// the race at once, but the RPC and its cache writes continue on the retained
		// transport, and the abort drain awaits this promise before a retry may proceed.
		const operation = this.#configureSession(model, effort);
		this.#configuring = operation;
		try {
			await operation;
		} finally {
			if (this.#configuring === operation) this.#configuring = undefined;
		}
	}

	async #configureSession(model: Model, effort: string | undefined): Promise<void> {
		const conversation = this.#conversation;
		if (!conversation) throw new Error("Antigravity CLI conversation is unavailable");
		const connection = this.#requireProcess().connection;
		const agyModel = agyModelValue(model, effort, conversation.agyModels);
		if (conversation.agyModel !== agyModel) {
			const response = await connection.setSessionConfigOption({
				sessionId: conversation.id,
				configId: "model",
				value: agyModel,
			});
			conversation.agyModel = agyModel;
			conversation.agyModels = modelValues(response.configOptions) ?? conversation.agyModels;
			conversation.defaultEffort = thoughtLevel(response.configOptions) ?? conversation.defaultEffort;
			conversation.effort = thoughtLevel(response.configOptions);
		}
		conversation.model = model.id;
		// An effort-suffixed model value already pins the thought level.
		const desired = agyModel === model.id ? (effort ?? conversation.defaultEffort) : undefined;
		if (desired && conversation.effort !== desired) {
			await connection.setSessionConfigOption({
				sessionId: conversation.id,
				configId: "thought_level",
				value: desired,
			});
			conversation.effort = desired;
		}
		conversation.requestedEffort = effort;
	}

	#prompt(modelId: string, blocks: ContentBlock[]): void {
		const conversation = this.#conversation;
		if (!conversation) throw new Error("Antigravity CLI conversation is unavailable");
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
			void this.#requireProcess()
				.connection.prompt({ sessionId: conversation.id, prompt: blocks })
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
				throw new Error("Antigravity CLI tool call was interrupted during cancellation");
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
				"Antigravity CLI did not confirm cancellation",
				this.#options.schedule,
			);
			if (response.stopReason !== "cancelled" || this.#turn !== turn)
				throw new Error("Antigravity CLI cancellation was not acknowledged");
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

	async #onToolCall(token: object, name: string, args: unknown, callerId: string | undefined): Promise<McpToolOutput> {
		const agy = this.#process;
		if (!agy || agy.token !== token) return errorOutput("Tool call belongs to a stopped process.");
		const tool = agy.tools.get(name);
		if (!tool) {
			const shownName = name.slice(0, MAX_DIAGNOSTIC_TOOL_NAME);
			this.#fail(new Error(`Antigravity CLI requested an unknown tool: ${shownName}`));
			return errorOutput(`Unknown tool: ${shownName}; no execution occurred.`);
		}
		const turn = this.#turn;
		// The announcement orders the call after the text agy streamed before it; ACP and MCP are separate channels.
		const announced = await this.#awaitAnnouncement(name);
		const step = this.#step;
		const live = step && !step.writer.done && !step.aborted ? step : undefined;
		const rejection = this.#rejectCall(agy, callerId, turn, step);
		if (rejection) {
			logger.warn("Antigravity CLI tool call rejected", {
				reason: rejection,
				tool: name,
				announced,
				callerId: callerId?.slice(0, MAX_DIAGNOSTIC_TOOL_NAME),
				conversationId: this.#conversation?.id,
				pendingState: this.#pending?.state,
				queued: this.#queued.length,
			});
			if (this.#process === agy)
				this.#fail(new Error(`Antigravity CLI requested a tool outside the active step (${rejection})`));
			return errorOutput("Tool call rejected; no execution occurred.");
		}
		if (!announced) {
			logger.warn("Antigravity CLI tool call arrived before its announcement", {
				tool: name,
				timeoutMs: this.#options.announcementTimeoutMs,
			});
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

	/**
	 * Why an MCP call from `agy`, received during `turn`, cannot run now, or undefined when it can park or queue.
	 * A call whose turn ended while it awaited its announcement belongs to no live prompt.
	 */
	#rejectCall(
		agy: AgyProcess,
		callerId: string | undefined,
		turn: Turn | undefined,
		step: ActiveStep | undefined,
	): string | undefined {
		if (this.#process !== agy) return "process replaced";
		const conversationId = this.#conversation?.id;
		if (!conversationId) return "no conversation";
		if (callerId !== undefined && callerId !== conversationId) return "foreign conversation";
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
		if (!conversationId) throw new Error("Antigravity CLI conversation is unavailable");
		this.#pending = pending;
		this.#releaseHeld(step.writer);
		step.writer.toolCall(pending.call);
		step.writer.usage(this.#contextTokens, this.#takeUnreportedUsage(conversationId, step.writer.output.model));
		const transcript = [...step.messages, step.writer.output];
		const digest = transcriptDigest(transcript);
		step.writer.finish("toolUse", { type: "antigravityCli", conversationId, digest });
		this.#commitLedger(conversationId, transcript, pending.call.id);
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

	/** A finished prompt owes no announcements; dropping them keeps one turn's misses from delaying the next. */
	#resetAnnouncements(): void {
		for (const waiter of this.#announcementWaiters) waiter.finish(false);
		this.#announced.clear();
		this.#unannounced.clear();
	}

	/** Resolves false when agy's announcement misses the timeout or the turn stops first. */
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
				const name = MCP_TOOL_NAME.exec(update.title)?.[1];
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

	/**
	 * ACP may split a retry notice across chunks, so the unfinished last line is withheld
	 * until it either reads as a quota notice or can no longer become one. A trailing
	 * warning line is withheld until the turn continues past it or ends on it.
	 */
	#stream(kind: "text" | "thinking", chunk: string, writer: StepWriter | undefined): void {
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
		this.#resetAnnouncements();
		const step = this.#step;
		if (!step || step.writer.done || this.#pending) {
			this.#fail(new Error("Antigravity CLI ended a turn while its tool was still parked"));
			return;
		}
		if (response.stopReason === "cancelled") {
			this.#fail(new Error("Antigravity CLI cancelled the request"));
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
			this.#fail(new Error("Antigravity CLI ended the request without a usable response"));
			return;
		}
		writer.usage(this.#contextTokens, this.#takeUnreportedUsage(turn.conversationId, turn.modelId));
		const transcript = [...step.messages, writer.output];
		const digest = transcriptDigest(transcript);
		let checkpoint: AntigravityCliCheckpoint | undefined;
		if (response.stopReason === "end_turn") {
			try {
				checkpoint = readConversationCheckpoint(this.#geminiDir, turn.conversationId, digest);
			} catch {
				logger.debug("Antigravity CLI has no durable turn checkpoint; live continuation remains available");
			}
		}
		writer.finish(response.stopReason === "max_tokens" ? "length" : "stop", {
			type: "antigravityCli",
			conversationId: turn.conversationId,
			digest,
			checkpoint,
		});
		this.#commitLedger(turn.conversationId, transcript);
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

/** Production ACP subprocess. Every resource is closed if spawning or setup throws. */
async function startTransport(options: AgyTransportOptions): Promise<AgyTransport> {
	const binary = options.binary;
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

function systemMeta(system: string): Record<string, unknown> {
	return { antigravity: { systemPrompt: { append: system } } };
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
function toMcpTool(tool: Tool): McpToolDefinition {
	const schema: unknown = normalizeSchemaForMCP(toolWireSchema(tool));
	if (!isRecord(schema)) throw new Error(`Invalid schema for Antigravity CLI tool ${tool.name}`);
	return { name: tool.name, description: tool.description, inputSchema: schema };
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
