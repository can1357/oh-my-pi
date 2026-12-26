/**
 * Agents an extension runs elsewhere (a remote host, a job queue), shown as subagents.
 *
 * Such an agent is the three things a spawned subagent already is, with no local session:
 * - a `task` job carrying its `agentId` per turn: the run, and the only source of truth for whether it is running;
 * - a `kind: "sub"` registry ref with `session: null` and a core-owned transcript (`<id>.jsonl` beside the owner's
 *   session file), which `agent://`, `history://`, the Agent Hub and RPC subagent channels read as for any subagent;
 * - `task:subagent:*` frames for the HUD and RPC subagent channels.
 * Messages reach the extension through an {@link IrcBusApi.attachReceiver} receiver: mid-turn to `onMessage`, and,
 * with `onFollowUp`, to an idle agent as a new turn (a `<id>-N` job, like a subagent's wake turn). The transcript
 * never gets a `session_init` entry, so a closed agent stays a readable, non-revivable `parked` (or killed `aborted`)
 * row.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import type { AsyncJobManagerApi, AsyncJobRun } from "../../async/job-manager";
import { formatModelSelectorValue } from "../../config/model-selector";
import type { IrcBusApi, IrcReceiver } from "../../irc/bus";
import { OPERATOR_SENDER_ID } from "../../irc/irc-types";
import type { AgentExecution } from "../../registry/agent-hub-types";
import type { AgentLifecycleApi } from "../../registry/agent-lifecycle";
import type { AgentRegistryApi } from "../../registry/agent-registry";
import { EXTENSION_AGENT_ENTRY } from "../../registry/persisted-agents";
import { SessionManager } from "../../session/session-manager";
import { customSessionStorage } from "../../session/session-storage";
import type { AgentOutputManager } from "../../task/output-manager";
import {
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	type SubagentRunEnd,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../../task/session-observer-registry";
import type { AgentProgress } from "../../task/task-details";
import { parseThinkingLevel } from "../../thinking/levels";
import { enforceInlineByteCap } from "../../tools/streaming-output";
import {
	capExtensionJobError,
	type ExtensionJobHost,
	extensionJobResultCap,
	extensionJobText,
	isShutdownAbort,
} from "./async-jobs";
import type {
	ExtensionAgentExecution,
	ExtensionAgentIncomingMessage,
	ExtensionAgentMessage,
	ExtensionAgentRunContext,
	ExtensionAgentSpec,
	ExtensionAgentStarted,
} from "./types";

/** Session services `ctx.startAgent` needs beyond the job manager. */
export interface ExtensionAgentAccess {
	registry: AgentRegistryApi;
	/** The process bus, looked up when an agent starts (a worker installs its proxy at bootstrap). */
	bus: () => IrcBusApi;
	/** Releases a killed agent with a tombstone; absent with a custom registry the global lifecycle does not manage. */
	lifecycle: (() => AgentLifecycleApi) | undefined;
	/** Names agents like `task` spawns, so ids and transcript files never collide. */
	outputManager: AgentOutputManager;
	/** Publish a `task:subagent:*` frame on the session's buses. */
	emitFrame(channel: string, payload: unknown): void;
}

/** Where {@link startExtensionAgent} registers. */
export interface ExtensionAgentHost extends ExtensionJobHost, ExtensionAgentAccess {
	manager: Pick<AsyncJobManagerApi, "register" | "cancel" | "getJob" | "onJobSettled">;
	/** The owner's session: its file places the transcript, its backend stores it, and it saves capped-result artifacts. */
	sessionManager: Pick<SessionManager, "saveArtifact" | "getSessionFile" | "getStorage">;
	cwd: string;
	/** Run `close` when the owner's session shuts down; returns the unregister. */
	onTeardown(close: () => Promise<void>): () => void;
}

const MESSAGE_ROLES: Record<string, true> = { user: true, assistant: true, toolResult: true };
/** Tool rows and output lines a progress frame keeps, as a spawned subagent's does. */
const RECENT_TOOLS = 5;
const RECENT_OUTPUT_LINES = 8;

/** A reported text field as one display line: `null` clears it, and anything but a non-blank string keeps `last`. */
function reportedText(value: unknown, last: string | undefined): string | undefined {
	if (value === null) return undefined;
	return (typeof value === "string" && extensionJobText(value)) || last;
}

/** The largest distance from the epoch a `Date` holds, in milliseconds. */
const MAX_DATE_MS = 8.64e15;

/** A reported epoch: `null` clears it, and anything but a number a `Date` holds (from an untyped extension) keeps `last`. */
function reportedTime(value: unknown, last: number | undefined): number | undefined {
	if (value === null) return undefined;
	return typeof value === "number" && Math.abs(value) <= MAX_DATE_MS ? value : last;
}

/**
 * - `running`: a turn's job runs; messages go to `onMessage`.
 * - `settling`: a turn is ending; messages are refused.
 * - `idle`: between turns (only with `onFollowUp`); a direct message starts the next turn.
 * - `closed`: the transcript is closed and the ref is parked or aborted for good.
 */
type Phase = "running" | "settling" | "idle" | "closed";
type TurnEnd = { kind: "completed"; text: string } | { kind: "failed" } | { kind: "cancelled" } | { kind: "shutdown" };
/** How a closed agent ends: `aborted` is a kill (tombstoned), `shutdown` the session ending under it. */
type CloseAs = "parked" | "aborted" | "shutdown";

/**
 * Register an agent run elsewhere as a subagent of `host.ownerId` and start `run` as its first turn's `task` job.
 * Resolves once it is registered; rejects (leaving nothing behind) at the running-job limit.
 */
export async function startExtensionAgent(
	host: ExtensionAgentHost,
	spec: ExtensionAgentSpec,
	run: (agent: ExtensionAgentRunContext) => Promise<string>,
): Promise<ExtensionAgentStarted> {
	const { registry, manager, ownerId } = host;
	const agent = (spec.agent && extensionJobText(spec.agent)) || "external";
	const description = (spec.description && extensionJobText(spec.description)) || undefined;
	/** The model and effort it runs on, from `spec`, then each {@link ExtensionAgentRunContext.setExecution}. */
	let model = (spec.model && extensionJobText(spec.model)) || undefined;
	let effort: ThinkingLevel | undefined;
	/**
	 * Where it runs, as the extension reports it: undefined until a report names a field, then an object (empty once
	 * every field is cleared, so it replaces what history holds). Replaced, never mutated: published progress shares it.
	 */
	let execution: AgentExecution | undefined;
	const takeExecution = (update: ExtensionAgentExecution): void => {
		const next = Object.fromEntries(
			Object.entries({
				host: reportedText(update.host, execution?.host),
				jobId: reportedText(update.jobId, execution?.jobId),
				sessionId: reportedText(update.sessionId, execution?.sessionId),
				startedAt: reportedTime(update.startedAt, execution?.startedAt),
				finishedAt: reportedTime(update.finishedAt, execution?.finishedAt),
			}).filter(([, value]) => value !== undefined),
		) as AgentExecution;
		if (execution || Object.keys(next).length > 0) execution = next;
		if (typeof update.model === "string") model = extensionJobText(update.model) || model;
		effort = (typeof update.effort === "string" && parseThinkingLevel(update.effort)) || effort;
	};
	if (spec.execution) takeExecution(spec.execution);

	await host.outputManager.reserve(registry.list().map(ref => ref.id));
	const id = await host.outputManager.allocate(spec.name);
	const ownerSessionFile = host.sessionManager.getSessionFile();
	// Where a spawned subagent's transcript goes: the owner's session folder.
	const sessionFile = ownerSessionFile ? path.join(ownerSessionFile.slice(0, -6), `${id}.jsonl`) : null;
	const storage = host.sessionManager.getStorage();
	let transcript: SessionManager;
	if (sessionFile) {
		await fs.mkdir(path.dirname(sessionFile), { recursive: true });
		transcript = await SessionManager.open(sessionFile, undefined, storage, {
			initialCwd: host.cwd,
			parentSession: ownerSessionFile,
			forkTrigger: "task",
			suppressBreadcrumb: true,
		});
		// Marks the transcript as one driven elsewhere, for a scan after a restart (it never gets a `session_init`).
		transcript.appendCustomEntry(EXTENSION_AGENT_ENTRY, { agent });
		// A new session file is written lazily, at its first assistant message; readers need it now.
		try {
			await transcript.ensureOnDisk();
		} catch (error) {
			await transcript.close().catch(() => {});
			await storage.unlink(sessionFile).catch(() => {});
			throw error;
		}
	} else {
		transcript = SessionManager.inMemory(host.cwd);
	}
	if (spec.task) transcript.appendMessage({ role: "user", content: spec.task, timestamp: Date.now() });

	const discardTranscript = async (): Promise<void> => {
		await transcript.close().catch(() => {});
		if (sessionFile) await storage.unlink(sessionFile).catch(() => {});
	};
	const ref = registry.registerIfAvailable(
		{
			id,
			displayName: id,
			kind: "sub",
			parentId: ownerId,
			session: null,
			sessionFile,
			// Storage cannot cross threads: only a custom backend's owner is pinned to the registry's thread.
			sessionStorage: sessionFile ? customSessionStorage(storage) : undefined,
			status: "running",
			activity: description,
			history: {
				agent,
				resolvedModel: model && formatModelSelectorValue(model, effort),
				...(execution ? { execution } : {}),
			},
			runsElsewhere: true,
		},
		null,
	);
	if (!ref) {
		await discardTranscript();
		throw new Error(`Agent id "${id}" is already registered.`);
	}

	/** Time spent in turns, not idle between them: what `durationMs` reports. */
	let activeMs = 0;
	let turnStartedAt: number | undefined;
	const activeDuration = (): number => activeMs + (turnStartedAt === undefined ? 0 : Date.now() - turnStartedAt);
	const progress: AgentProgress = {
		index: 0,
		id,
		agent,
		agentSource: "user",
		status: "running",
		task: spec.task ?? description ?? agent,
		...(description ? { description } : {}),
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
		...(execution ? { execution } : {}),
	};
	/** Shows `identity` and the reported effort as a spawned subagent's resolved model. */
	const showModel = (identity: string): void => {
		progress.resolvedModel = formatModelSelectorValue(identity, effort);
		progress.resolvedModelIdentity = identity;
		progress.resolvedThinkingLevel = effort;
	};
	if (model) showModel(model);
	let reportJobProgress: ((text: string, details: { progress: AgentProgress[] }) => Promise<void>) | undefined;
	const publishProgress = (): void => {
		progress.durationMs = activeDuration();
		const snapshot: AgentProgress = {
			...progress,
			recentTools: [...progress.recentTools],
			recentOutput: [...progress.recentOutput],
		};
		const payload: SubagentProgressPayload = {
			index: 0,
			agent,
			agentSource: "user",
			task: progress.task,
			progress: snapshot,
			...(sessionFile ? { sessionFile } : {}),
			detached: true,
		};
		host.emitFrame(TASK_SUBAGENT_PROGRESS_CHANNEL, payload);
		// Through a worker's job proxy this is a link call, which rejects once the link is gone.
		reportJobProgress?.(progress.lastIntent ?? progress.currentTool ?? "", { progress: [snapshot] }).catch(() => {});
	};
	const lifecycleFrame = (status: SubagentLifecyclePayload["status"]): void => {
		const payload: SubagentLifecyclePayload = {
			id,
			agent,
			agentSource: "user",
			...(description ? { description } : {}),
			status,
			...(sessionFile ? { sessionFile } : {}),
			index: 0,
			detached: true,
		};
		host.emitFrame(TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload);
	};
	const fold = (message: ExtensionAgentMessage): void => {
		if (message.role === "assistant") {
			progress.requests += 1;
			const usage = message.usage;
			progress.tokens += (usage?.input ?? 0) + (usage?.output ?? 0) + (usage?.cacheWrite ?? 0);
			progress.cost += usage?.cost?.total ?? 0;
			if (!model && message.model) showModel(message.model);
			let text = "";
			for (const block of message.content) {
				if (block.type === "toolCall") {
					progress.toolCount += 1;
					progress.currentTool = block.name;
				} else if (block.type === "text") {
					text += `${block.text}\n`;
				}
			}
			const lines = text.split("\n").filter(line => line.trim());
			if (lines.length > 0) progress.recentOutput = lines.slice(-RECENT_OUTPUT_LINES).reverse();
		} else if (message.role === "toolResult") {
			if (progress.currentTool === message.toolName) progress.currentTool = undefined;
			const entry = { tool: message.toolName, args: "", isError: message.isError, endMs: Date.now() };
			progress.recentTools = [entry, ...progress.recentTools].slice(0, RECENT_TOOLS);
		}
	};
	/** Our generation of the ref, when it is still ours. */
	const ownRef = () => {
		const current = registry.get(id);
		return current?.generation === ref.generation ? current : undefined;
	};

	let phase: Phase = "running";
	/** Set once our ref was killed or removed; whatever phase it lands in, the agent then closes. */
	let killed = false;
	let turnJobId: string | undefined;
	/**
	 * Set when the owner's session shut down. `session_shutdown` runs before the session cancels its jobs, so a turn
	 * that completes in between must not take the agent idle under an owner that is going away: it parks instead.
	 */
	let sessionEnded = false;
	/** Set by the extension's `close()`: a turn this cancels ends the agent parked, not killed. */
	let closedByExtension = false;
	/** Stops waiting for a settling turn's job row; see `enterIdle`. */
	let stopWatchingTurn: () => void = () => {};
	let unsubscribe: () => void = () => {};
	let detachReceiver: () => void = () => {};
	let unregisterTeardown: () => void = () => {};

	/** Detach the bus receiver; in a worker this crosses the link, which throws once the link is gone. */
	const safeDetachReceiver = (): void => {
		try {
			detachReceiver();
		} catch (error) {
			logger.debug("Extension agent receiver detach failed", { id, error: String(error) });
		}
	};
	const closed = Promise.withResolvers<void>();
	let closing: Promise<void> | undefined;
	/** End the agent for good. Total: it never rejects. */
	const close = (as: CloseAs): Promise<void> => {
		closing ??= (async () => {
			phase = "closed";
			stopWatchingTurn();
			unsubscribe();
			unregisterTeardown();
			try {
				await transcript.flush();
			} catch (error) {
				logger.warn("Extension agent transcript flush failed", { id, error: String(error) });
			}
			await transcript.close().catch(error => {
				logger.warn("Extension agent transcript close failed", { id, error: String(error) });
			});
			try {
				const current = ownRef();
				if (current && current.status !== "aborted") {
					if (as === "aborted") {
						// A kill (Hub, `cancel`) already left the ref `aborted`; a bare job cancel leaves the tombstone to us.
						let released = false;
						try {
							released = (await host.lifecycle?.().release(id, ref, { tombstone: true })) ?? false;
						} catch (error) {
							logger.warn("Extension agent tombstone release failed", { id, error: String(error) });
						}
						if (!released) registry.setStatus(id, "aborted", ref);
					} else {
						// No local session to keep: a finished (or detached, at shutdown) agent is a readable transcript.
						registry.setStatus(id, "parked", ref);
					}
				}
			} catch (error) {
				logger.warn("Extension agent registry update failed", { id, error: String(error) });
			}
			// Last: until the status change, the receiver refuses messages where a detached one would let an
			// `agent://` write park a message for a "starting" agent that never takes it.
			safeDetachReceiver();
		})()
			.catch(error => {
				logger.warn("Extension agent close failed", { id, error: String(error) });
				safeDetachReceiver();
			})
			.finally(() => closed.resolve());
		return closing;
	};
	/** A kill after the agent's last turn already reported its end: observers see it end aborted. */
	const killAfterTurn = (): void => {
		void close("aborted").then(() => lifecycleFrame("aborted"));
	};

	const cap = extensionJobResultCap(host);
	/** Start a turn running `fn` as a `task` job; returns its job id. Throws (phase unchanged) at the job cap. */
	const startTurn = (fn: (turn: ExtensionAgentRunContext) => Promise<string>, before?: () => void): string => {
		let turnEnded = false;
		let ending: Promise<boolean> | undefined;
		/** End this turn once, by whichever comes first: `fn` settling, or the job's abort. Never rejects. */
		const endTurn = (end: TurnEnd, jobId: string): Promise<boolean> => {
			ending ??= (async () => {
				turnEnded = true;
				phase = "settling";
				if (turnStartedAt !== undefined) activeMs += Date.now() - turnStartedAt;
				turnStartedAt = undefined;
				let outputPath: string | undefined;
				if (end.kind === "completed" && sessionFile) {
					const candidate = path.join(path.dirname(sessionFile), `${id}.md`);
					try {
						await Bun.write(candidate, end.text);
						outputPath = candidate;
					} catch (error) {
						logger.warn("Failed to persist extension agent output", {
							id,
							path: candidate,
							error: String(error),
						});
					}
				}
				// The extension's own `close()` parks the agent: observers read that turn as ended, not killed.
				const reported: SubagentRunEnd =
					end.kind === "completed" || (end.kind === "cancelled" && closedByExtension)
						? "completed"
						: end.kind === "failed"
							? "failed"
							: "aborted";
				progress.status = reported;
				progress.currentTool = undefined;
				try {
					if (ownRef()) {
						registry.setHistory(
							id,
							{
								agent,
								resolvedModel: progress.resolvedModel,
								execution,
								outputPath,
								metrics: {
									tokens: progress.tokens,
									requests: progress.requests,
									tools: progress.toolCount,
									cost: progress.cost,
									durationMs: activeDuration(),
									durationKind: "active",
								},
							},
							sessionFile ?? undefined,
						);
					}
				} catch (error) {
					logger.warn("Extension agent history update failed", { id, error: String(error) });
				}
				const aborted = end.kind === "cancelled" || end.kind === "shutdown";
				if (aborted || killed || sessionEnded || closedByExtension || !spec.onFollowUp || !ownRef()) {
					// Any cancel is a kill (the agent ends for good, as cancelling a task job does), except the
					// extension's own `close()`, which parks it.
					await close(
						end.kind === "cancelled" && !closedByExtension
							? "aborted"
							: end.kind === "shutdown" || sessionEnded
								? "shutdown"
								: "parked",
					);
				} else {
					try {
						await transcript.flush();
					} catch (error) {
						logger.warn("Extension agent transcript flush failed", { id, error: String(error) });
					}
					// Idle only once this turn's job row settled (the body returns after this), so a message never
					// starts a turn beside it and a cancel never lands on a turn that already ended.
					const enterIdle = (): void => {
						const status = manager.getJob(jobId)?.status;
						if (status === "running") return;
						stopWatchingTurn();
						stopWatchingTurn = () => {};
						// A cancel that reached the row after the turn ended dropped its result: still a kill.
						if (killed || (status === "cancelled" && !closedByExtension)) {
							killAfterTurn();
						} else if (sessionEnded) {
							void close("shutdown");
						} else if (closedByExtension) {
							void close("parked");
						} else if (phase === "settling") {
							phase = "idle";
							turnJobId = undefined;
							try {
								registry.setStatus(id, "idle", ref);
							} catch (error) {
								logger.warn("Extension agent registry update failed", { id, error: String(error) });
							}
						}
					};
					stopWatchingTurn = manager.onJobSettled(enterIdle);
				}
				if (end.kind !== "shutdown") lifecycleFrame(reported);
				return outputPath !== undefined;
			})().catch(error => {
				logger.warn("Extension agent turn end failed", { id, error: String(error) });
				return false;
			});
			return ending;
		};

		const body: AsyncJobRun = async ({ jobId, signal, reportProgress }) => {
			reportJobProgress = reportProgress;
			const aborted = Promise.withResolvers<never>();
			const onAbort = (): void => {
				void endTurn({ kind: isShutdownAbort(signal) ? "shutdown" : "cancelled" }, jobId);
				aborted.reject(signal.reason ?? new Error("Turn aborted"));
			};
			// Observed so a turn that ends any other way leaves no unhandled rejection behind.
			aborted.promise.catch(() => {});
			signal.addEventListener("abort", onAbort, { once: true });
			turnStartedAt = Date.now();
			before?.();
			lifecycleFrame("started");
			publishProgress();
			const context: ExtensionAgentRunContext = {
				id,
				jobId,
				signal,
				isShutdown: () => isShutdownAbort(signal),
				append: messages => {
					const list: readonly ExtensionAgentMessage[] = Array.isArray(messages) ? messages : [messages];
					for (const message of list) {
						const role = (message as { role?: unknown } | null)?.role;
						if (typeof role !== "string" || !Object.hasOwn(MESSAGE_ROLES, role)) {
							throw new TypeError("append takes user, assistant and tool-result messages only.");
						}
					}
					if (turnEnded) return;
					for (const message of list) {
						transcript.appendMessage(message);
						fold(message);
					}
					publishProgress();
				},
				setActivity: text => {
					if (turnEnded) return;
					const line = extensionJobText(text);
					progress.lastIntent = line || undefined;
					registry.setActivity(id, line, ref);
					publishProgress();
				},
				setExecution: update => {
					if (turnEnded) return;
					takeExecution(update);
					progress.execution = execution;
					// The effort applies to the model shown, whether the spec, an update or a message named it.
					const identity = model ?? progress.resolvedModelIdentity;
					if (identity) showModel(identity);
					publishProgress();
				},
			};
			try {
				let raw: string;
				try {
					// Normalised: an untyped extension may return a plain value or throw synchronously.
					const work = (async () => fn(context))();
					// A run that ignores its signal outlives its turn: its late settle must not reject unhandled.
					work.catch(() => {});
					// The turn ends at its abort even when the run ignores the signal, so the job row settles now.
					raw = await Promise.race([work, aborted.promise]);
				} catch (error) {
					await endTurn(
						signal.aborted ? { kind: isShutdownAbort(signal) ? "shutdown" : "cancelled" } : { kind: "failed" },
						jobId,
					);
					throw await capExtensionJobError(error, cap);
				}
				const published = await endTurn({ kind: "completed", text: raw }, jobId);
				return { text: await enforceInlineByteCap(raw, cap), agentOutputPublished: published };
			} finally {
				signal.removeEventListener("abort", onAbort);
			}
		};

		const wasIdle = phase === "idle";
		phase = "running";
		progress.status = "running";
		if (wasIdle) registry.setStatus(id, "running", ref);
		try {
			// A held `<id>` job id gets a `-N` suffix, which `agentRunOf` maps back to this agent.
			turnJobId = manager.register("task", description ?? id, body, { id, ownerId, agentId: id });
		} catch (error) {
			if (wasIdle) {
				phase = "idle";
				registry.setStatus(id, "idle", ref);
			}
			throw error;
		}
		return turnJobId;
	};

	const receive: IrcReceiver = async message => {
		const operator = message.from === OPERATOR_SENDER_ID;
		const incoming: ExtensionAgentIncomingMessage = {
			from: operator ? "user" : message.from,
			text: message.body,
			...(operator ? { operator: true as const } : {}),
			...(message.broadcast ? { broadcast: true as const } : {}),
		};
		// A broadcast asks nothing of this agent: it reaches `onMessage` mid-turn, and is dropped otherwise rather than
		// failing a line of every broadcast report.
		if (incoming.broadcast && (phase !== "running" || !spec.onMessage)) return;
		// The operator's text joins the transcript (as a native agent's would), unless the extension records it.
		const record = (): void => {
			if (operator && spec.recordOperatorMessages !== false && phase !== "closed") {
				transcript.appendMessage({ role: "user", content: message.body, timestamp: Date.now() });
			}
		};
		switch (phase) {
			case "running":
				if (!spec.onMessage) {
					throw new Error(
						spec.onFollowUp
							? `Agent "${id}" takes no messages mid-turn; message it once its turn ends.`
							: `Agent "${id}" does not accept messages.`,
					);
				}
				await spec.onMessage(incoming);
				record();
				return;
			case "settling":
				throw new Error(
					spec.onFollowUp
						? `Agent "${id}" is finishing its turn; retry.`
						: `Agent "${id}" has finished; start a new agent to continue.`,
				);
			case "idle": {
				const onFollowUp = spec.onFollowUp;
				if (!onFollowUp) throw new Error(`Agent "${id}" does not accept messages.`);
				// Recorded as the turn starts, ahead of anything its run appends.
				startTurn(
					turn => onFollowUp(incoming, turn),
					() => {
						// Running again, it has not finished: the last turn's reported finish no longer holds.
						if (execution?.finishedAt !== undefined) {
							takeExecution({ finishedAt: null });
							progress.execution = execution;
						}
						record();
					},
				);
				return;
			}
			case "closed":
				throw new Error(`Agent "${id}" has finished; start a new agent to continue.`);
		}
	};

	let firstJobId: string;
	try {
		detachReceiver = host.bus().attachReceiver(id, receive);
		// A kill that reaches only the registry (Agent Hub, `cancel`'s registration kill, a release) stops the agent.
		unsubscribe = registry.onChange(event => {
			if (event.ref.id !== id || event.ref.generation !== ref.generation) return;
			if (event.type !== "removed" && !(event.type === "status_changed" && event.ref.status === "aborted")) return;
			killed = true;
			if (phase === "idle") killAfterTurn();
			else if (phase === "running" && turnJobId !== undefined) manager.cancel(turnJobId);
		});
		firstJobId = startTurn(run);
	} catch (error) {
		phase = "closed";
		detachReceiver();
		unsubscribe();
		registry.unregister(id, ref);
		await discardTranscript();
		throw error;
	}
	// Agents between turns have no job a teardown would abort; close them with the session.
	unregisterTeardown = host.onTeardown(async () => {
		sessionEnded = true;
		if (phase === "idle" || (phase === "settling" && spec.onFollowUp)) await close("shutdown");
	});
	return {
		id,
		jobId: firstJobId,
		close: async () => {
			closedByExtension = true;
			// Called from a turn's first synchronous stretch, that turn's job is not registered yet: let `register`
			// return (and `turnJobId` be set) before cancelling it.
			await Promise.resolve();
			if (phase === "idle") void close("parked");
			else if (phase === "running" && turnJobId !== undefined) manager.cancel(turnJobId);
			// A settling turn sees `closedByExtension` once it ends.
			await closed.promise;
		},
	};
}
