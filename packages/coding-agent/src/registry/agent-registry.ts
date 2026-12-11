/**
 * AgentRegistry - Process-global registry of agents (the main session plus
 * every subagent), keyed by stable id.
 *
 * Tracks each agent's status and (when live) its AgentSession so peers can be
 * addressed by id (`agent://`, `task resume`, `history://`). Sessions are
 * registered explicitly at creation; finished agents stay registered as
 * `idle` (live) or `parked` (session disposed, ref + sessionFile retained for
 * revival) and are only removed on explicit release/teardown.
 */

import { logger } from "@oh-my-pi/pi-utils";
import type { MCPToolGrant } from "../mcp/manager";
import { ACTIVE_TIME_CUSTOM_TYPE, type ActiveTimeSummary, readActiveTime } from "../session/active-time";
import { type AgentSessionHandle, isLocalAgentSession } from "../session/agent-session-handle";
import type { AiuTotals } from "../session/aiu-billing";
import { type ProjectPathMove, remapMovePath } from "../session/move-control";
import { customSessionStorage, type SessionStorage } from "../session/session-storage";
import { AgentAwaits, type AgentAwaitsApi } from "./agent-awaits";
import { oneLineLabel } from "../task/task-details";
import { type AgentMetricsSummary, type AgentStatus, MAIN_AGENT_ID } from "./agent-hub-types";
import { noteAgentArrival } from "../ui/tools/agent-identity";
export { MAIN_AGENT_ID };
export type { AgentStatus, AgentMetricsSummary };

/**
 * - `main`/`sub`: the user-facing agent tree (driving agent + task subagents).
 * - `advisor`: a passive review transcript persisted like a subagent for usage
 *   attribution and Agent Hub observability, but never a peer — hidden from
 *   agent-facing rosters (`proc://`, `history://`) and not messageable/revivable.
 */
export type AgentKind = "main" | "sub" | "advisor";

/**
 * Run lifecycle milestones, stamped as they happen and scoped to the CURRENT
 * run: they are cleared when the ref re-enters `running` for a follow-up or
 * wake turn. Launch is the ref's `createdAt`; these are the post-launch
 * boundaries the parent needs to tell a genuinely working agent from one whose
 * accepted result never terminalized.
 */
export interface AgentRunLifecycle {
	/** When the run produced its final response (an accepted terminal `yield`). */
	responseAt?: number;
	/** When the run's final result was accepted by its driver. */
	acceptedAt?: number;
	/** When the ref last left `running` for a terminal status. */
	terminalAt?: number;
}

/** Historical identity and telemetry that remain available after the live session is disposed. */
export interface AgentHistorySummary {
	agent?: string;
	modelRole?: string;
	resolvedModel?: string;
	/** Whether the last resolved model was selected by retry fallback routing. */
	resolvedModelIsFallback?: boolean;
	metrics?: AgentMetricsSummary;
	/** Cumulative own-session assistant and model_usage cost, excluding nested task results. */
	directCost?: number;
	/** Cumulative own-session AI credits (assistant and model_usage calls), excluding nested task results. */
	directAiu?: AiuTotals;
	readOnly?: boolean;
	/** Id of the main session whose subagent tree this agent belongs to, recorded at spawn or restore. */
	rootSessionId?: string;
	/** Durable task output artifact, when the executor wrote one. */
	outputPath?: string;
	/** Captured isolated-worktree patch, when patch capture succeeded. */
	patchPath?: string;
	/** Isolated branch identity, when branch-mode capture succeeded. */
	branchName?: string;
	/** Captured nested-repo patches (`<id>.nested-<n>-<path>.patch`), one per nested repository the agent changed. */
	nestedPatchPaths?: string[];
	/**
	 * The MCP tools the agent's view saw when its session last closed (see `MCPManagerApi.closeToolScope`);
	 * its revive reopens exactly that view. A view with none shares {@link NO_MCP_TOOL_GRANTS}.
	 */
	mcpToolGrants?: readonly MCPToolGrant[];
}

/** The grants of every record whose MCP view had none: one frozen array, not one per record. */
const NO_MCP_TOOL_GRANTS: readonly MCPToolGrant[] = Object.freeze([]);

// Keep backend instances off the wire: thread bridges serialize refs.
const kTranscriptStorage = Symbol("agent-registry.transcript-storage");

export interface AgentRef {
	id: string;
	/** Unique per ref object, minted by the owning registry; `register`/`reopen` mint a new one. */
	readonly generation: number;
	displayName: string;
	kind: AgentKind;
	parentId?: string;
	/** Identity of the live spawner, independent of its registry name. */
	parentSessionKey?: string;
	/** Main transcript identity that owns this agent tree, when known. */
	rootSessionId?: string;
	status: AgentStatus;
	/** Null exactly when parked/aborted. */
	session: AgentSessionHandle | null;
	sessionFile: string | null;
	createdAt: number;
	lastActivity: number;
	/** Short gist of what the agent is currently doing (latest intent or tool), for the work-aware roster. Display-only. */
	activity?: string;
	/** Persisted identity and telemetry restored after the live observer is gone. */
	history?: AgentHistorySummary;
	/** Run lifecycle milestones (launch is {@link createdAt}). */
	lifecycle?: AgentRunLifecycle;
	/**
	 * Driven by an extension that runs it elsewhere (`ctx.startAgent`): it never has a local session, its `status` is
	 * the truth about whether it runs, its transcript is `sessionFile`, and messages reach it through its bus receiver.
	 */
	runsElsewhere?: true;
	/** Completed observed windows plus the current live window; retained while parked. */
	activeTime?: ActiveTimeSummary;
	[kTranscriptStorage]?: SessionStorage;
}

/**
 * The custom backend owning this ref's transcript, retained after its session detaches. A ref without a
 * transcript file has none: an unsaved session's in-memory store holds nothing another reader could open.
 */
export function agentTranscriptStorage(ref: AgentRef): SessionStorage | undefined {
	return ref.sessionFile ? ref[kTranscriptStorage] : undefined;
}

function localTranscriptStorage(session: AgentSessionHandle | null): SessionStorage | undefined {
	return session && isLocalAgentSession(session) ? session.sessionManager?.getStorage?.() : undefined;
}

function setTranscriptStorage(ref: AgentRef, storage: SessionStorage | undefined): void {
	storage = customSessionStorage(storage);
	if (storage) {
		Object.defineProperty(ref, kTranscriptStorage, { value: storage, configurable: true });
	} else if (ref[kTranscriptStorage]) {
		delete ref[kTranscriptStorage];
	}
}

export type AgentRefExpectation = AgentRef | AgentSessionHandle;

const kMintedRef = Symbol("agent-registry.ref");

/** Whether `value` is a ref object minted by an {@link AgentRegistry} on this thread (thread bridges encode these). */
export function isMintedAgentRef(value: unknown): value is AgentRef {
	return typeof value === "object" && value !== null && Reflect.get(value, kMintedRef) === true;
}

/**
 * Whether messaging `ref` resumes it: a live `idle` agent, or a `parked` or
 * killed one whose transcript is on disk. Task summaries use it to tell the
 * parent to resume a stopped agent instead of redoing its work.
 */
export function isResumable(ref: AgentRef | undefined): boolean {
	if (ref?.status === "idle") return true;
	return (ref?.status === "parked" || ref?.status === "aborted") && ref.sessionFile !== null;
}

export type RegistryEvent =
	| { type: "registered"; ref: AgentRef }
	| { type: "status_changed"; ref: AgentRef }
	| { type: "metadata_changed"; ref: AgentRef }
	| { type: "removed"; ref: AgentRef };

/** Listener for {@link AgentRegistryApi.onChange}. */
export type RegistryListener = (event: RegistryEvent) => void;

export interface RegisterInput {
	id: string;
	displayName: string;
	kind: AgentKind;
	parentId?: string;
	/** Live identity of the session that spawned this agent. */
	parentSessionKey?: string;
	rootSessionId?: string;
	session: AgentSessionHandle | null;
	sessionFile?: string | null;
	/** Backend of a restored transcript without an attached session. */
	sessionStorage?: SessionStorage;
	status?: AgentStatus;
	/** Last persisted task summary, when restoring a historical agent. */
	activity?: string;
	/** Original registration timestamp, when known from persisted history. */
	createdAt?: number;
	/** Last transcript activity timestamp, when known from persisted history. */
	lastActivity?: number;
	/** Persisted identity and telemetry restored after the live observer is gone. */
	history?: AgentHistorySummary;
	/** Run lifecycle milestones restored from persisted history, when known. */
	lifecycle?: AgentRunLifecycle;
	/** See {@link AgentRef.runsElsewhere}. */
	runsElsewhere?: true;
}

/** Public surface of the process-global agent registry, implemented locally on main and by a proxy in workers. */
export interface AgentRegistryApi {
	/** Which of these agents are blocked until others finish. */
	readonly awaits: AgentAwaitsApi;
	/** Register (or replace) the ref for `input.id`; always mints a new generation. */
	register(input: RegisterInput): AgentRef;
	/** Register an absent id, or reuse the exact detached `parked` ref `expected`. */
	registerIfAvailable(input: RegisterInput, expected: AgentRef | null): AgentRef | undefined;
	/** Start a fresh `parked` generation for the killed ref `expected`. */
	reopen(id: string, expected: AgentRef): AgentRef | undefined;
	/**
	 * Reserve `id` for a fresh launch in one step, or confirm a reservation. Without `token`: when no launch holds a
	 * reservation of `id` and no agent holds it, reserve it and return a new token; a parked agent without a session
	 * lets the reservation through, since only `freeAgentIdForSpawn`, which the launch runs while it holds the
	 * reservation, can tell a dead one it reclaims from one that is revivable (a refusal there releases the
	 * reservation). Else `undefined`. With `token`: `token` when it holds the reservation of `id`, else `undefined`.
	 */
	reserveLaunch(id: string, token?: string): string | undefined;
	/** Release the launch reservation of `id` when `token` holds it. */
	releaseLaunch(id: string, token: string): void;
	/** Attach transcript-derived identity and telemetry without changing lifecycle state. */
	setHistory(id: string, history: AgentHistorySummary, expectedSessionFile?: string): boolean;
	adoptProjectPaths(token: string, paths: readonly ProjectPathMove[]): void;
	/** Transition `id` to `status` when it still matches `expected`. */
	setStatus(id: string, status: AgentStatus, expected?: AgentRefExpectation): boolean;
	/** Record that the current run handed over its final result. */
	markResultAccepted(id: string, expected?: AgentRefExpectation, responseAt?: number): boolean;
	/** Accepted-but-running refs whose run already finished. */
	staleAcceptedRuns(): AgentRef[];
	/** Record a roster heartbeat for `id` when it still matches `expected`. */
	setActivity(id: string, activity: string, expected?: AgentRefExpectation): void;
	/** Attach a live session to `id` when it still matches `expected`. */
	attachSession(
		id: string,
		session: AgentSessionHandle,
		sessionFile?: string | null,
		expected?: AgentRefExpectation,
	): boolean;
	/** Detach the live session of `id` when it still matches `expected`. */
	detachSession(id: string, expected?: AgentRefExpectation): boolean;
	/** Remove `id` when it still matches `expected`. */
	unregister(id: string, expected?: AgentRefExpectation): boolean;
	/** The current ref for `id`. */
	get(id: string): AgentRef | undefined;
	/** Every registered ref, in registration order; a shared snapshot, so never mutate it. */
	list(): readonly AgentRef[];
	/** Every alive non-advisor agent except `id`. */
	listVisibleTo(id: string): AgentRef[];
	/** Whether a ref's claimed running state is corroborated by its attached live session's open run. */
	isRunning(ref: AgentRef): boolean;
	/** Mirror a session's run-state notifications into ref `id`; returns the unsubscribe function. */
	syncSessionStatus(id: string, session: AgentSessionHandle): () => void;
	/** Subscribe to registry events; returns the unsubscribe function. */
	onChange(listener: RegistryListener): () => void;
}

export class AgentRegistry implements AgentRegistryApi {
	static #global: AgentRegistryApi | undefined;
	#lastProjectMove?: string;

	/** The installed registry; lazily a local {@link AgentRegistry} unless a worker installed a proxy. */
	static global(): AgentRegistryApi {
		if (!AgentRegistry.#global) {
			AgentRegistry.#global = new AgentRegistry();
		}
		return AgentRegistry.#global;
	}

	/** Install the process-global registry. Worker bootstrap only. */
	static installGlobal(registry: AgentRegistryApi): void {
		AgentRegistry.#global = registry;
	}

	/** Reset the global registry. Test-only. */
	static resetGlobalForTests(): void {
		AgentRegistry.#global = new AgentRegistry();
	}

	readonly #refs = new Map<string, AgentRef>();
	/** {@link list}'s snapshot until a ref is added or removed. */
	#snapshot: readonly AgentRef[] | undefined;
	readonly #listeners = new Set<RegistryListener>();
	/** Last generation minted for a ref object of this registry. */
	#generation = 0;
	/** Launch reservations: the token of the launch holding each reserved id. */
	readonly #launches = new Map<string, string>();
	/** Which of these agents are blocked until others finish. */
	readonly awaits: AgentAwaitsApi = new AgentAwaits();
	readonly #sessionStatusSync = new WeakMap<AgentRef, { session: AgentSessionHandle; dispose: () => void }>();

	#matchesExpected(ref: AgentRef, expected?: AgentRefExpectation): boolean {
		return expected === undefined || ref === expected || ref.session === expected;
	}

	#rejectStatusUpdate(id: string, status: AgentStatus, reason: string): false {
		logger.debug("Agent registry status update rejected", { id, status, reason });
		return false;
	}

	register(input: RegisterInput): AgentRef {
		const previous = this.#refs.get(input.id);
		if (previous) this.#sessionStatusSync.get(previous)?.dispose();
		const now = Date.now();
		const ref: AgentRef = {
			id: input.id,
			generation: ++this.#generation,
			displayName: input.displayName,
			kind: input.kind,
			parentId: input.parentId,
			parentSessionKey: input.parentSessionKey,
			rootSessionId: input.rootSessionId,
			status: input.status ?? "running",
			session: input.session,
			sessionFile: input.sessionFile ?? null,
			createdAt: input.createdAt ?? now,
			lastActivity: input.lastActivity ?? now,
			activity: input.activity,
			history: input.history,
			lifecycle: input.lifecycle,
			...(input.runsElsewhere ? { runsElsewhere: true as const } : {}),
		};
		setTranscriptStorage(ref, input.sessionStorage ?? localTranscriptStorage(input.session));
		Object.defineProperty(ref, kMintedRef, { value: true });
		this.#refs.set(ref.id, ref);
		this.#snapshot = undefined;
		// Name colours follow arrival order; a re-registered or restored ref keeps its original `createdAt`.
		if (ref.kind === "sub") noteAgentArrival(this);
		this.#emit({ type: "registered", ref });
		return ref;
	}

	/**
	 * Register a new id only when it is absent, or reuse the exact detached
	 * `parked` ref a revival was authorized to revive. A missing, replaced, or
	 * terminal expected ref is a failed CAS: delayed revivers must never claim an
	 * id after its prior generation disappeared or was hard-killed.
	 */
	registerIfAvailable(input: RegisterInput, expected: AgentRef | null): AgentRef | undefined {
		const current = this.#refs.get(input.id);
		if (expected === null) return current ? undefined : this.register(input);
		return current === expected && current.status === "parked" && !current.session ? current : undefined;
	}

	reserveLaunch(id: string, token?: string): string | undefined {
		const held = this.#launches.get(id);
		if (token !== undefined) return held === token ? token : undefined;
		if (held !== undefined) return undefined;
		const current = this.#refs.get(id);
		if (current && (current.status !== "parked" || current.session)) return undefined;
		const reserved = crypto.randomUUID();
		this.#launches.set(id, reserved);
		return reserved;
	}

	releaseLaunch(id: string, token: string): void {
		if (this.#launches.get(id) === token) this.#launches.delete(id);
	}

	/**
	 * Start a fresh `parked` generation for a killed (`aborted`, detached) ref so
	 * {@link AgentLifecycleManager.ensureLive} can rebuild it from its transcript.
	 * The killed ref object is retired, not mutated, so delayed work bound to it
	 * still fails every expected-ref check. Returns undefined when `expected` is
	 * no longer this id's detached tombstone.
	 */
	reopen(id: string, expected: AgentRef): AgentRef | undefined {
		const current = this.#refs.get(id);
		if (current !== expected || current.status !== "aborted" || current.session) return undefined;
		return this.register({
			id,
			displayName: current.displayName,
			kind: current.kind,
			parentId: current.parentId,
			parentSessionKey: current.parentSessionKey,
			rootSessionId: current.rootSessionId,
			session: null,
			sessionFile: current.sessionFile,
			sessionStorage: agentTranscriptStorage(current),
			status: "parked",
			createdAt: current.createdAt,
			history: current.history,
		});
	}

	/** File identity and history survive relocation; don't detach/re-register the agent or reset its spend. */
	adoptProjectPaths(token: string, paths: readonly ProjectPathMove[]): void {
		if (token === this.#lastProjectMove) return;
		const map = (value: string): string => remapMovePath(value, paths);
		for (const ref of this.#refs.values()) {
			const file = ref.sessionFile && map(ref.sessionFile);
			const history = ref.history;
			const output = history?.outputPath && map(history.outputPath);
			const patch = history?.patchPath && map(history.patchPath);
			const nested = history?.nestedPatchPaths;
			if (
				file === ref.sessionFile &&
				output === history?.outputPath &&
				patch === history?.patchPath &&
				!nested?.some(p => map(p) !== p)
			)
				continue;
			ref.sessionFile = file;
			if (history)
				ref.history = { ...history, outputPath: output, patchPath: patch, nestedPatchPaths: nested?.map(map) };
			this.#emit({ type: "metadata_changed", ref });
		}
		this.#lastProjectMove = token;
	}

	/** Attach transcript-derived identity and telemetry without changing lifecycle state. */
	setHistory(id: string, history: AgentHistorySummary, expectedSessionFile?: string): boolean {
		const ref = this.#refs.get(id);
		if (!ref || (expectedSessionFile !== undefined && ref.sessionFile !== expectedSessionFile)) return false;
		const definedHistory = Object.fromEntries(
			Object.entries(history).filter(([, value]) => value !== undefined),
		) as AgentHistorySummary;
		const previousDirectCost = ref.history?.directCost;
		const incomingDirectCost = definedHistory.directCost;
		// Both writes are cumulative snapshots of this exact transcript. A delayed
		// scan must not replace a newer park-time snapshot; unscoped updates retain
		// their normal last-write semantics.
		if (
			expectedSessionFile !== undefined &&
			typeof previousDirectCost === "number" &&
			Number.isFinite(previousDirectCost) &&
			previousDirectCost >= 0 &&
			typeof incomingDirectCost === "number" &&
			Number.isFinite(incomingDirectCost) &&
			incomingDirectCost >= 0
		) {
			definedHistory.directCost = Math.max(previousDirectCost, incomingDirectCost);
		}
		const previousAiu = ref.history?.directAiu;
		const incomingAiu = definedHistory.directAiu;
		if (expectedSessionFile !== undefined && previousAiu && incomingAiu) {
			definedHistory.directAiu = {
				nano: Math.max(previousAiu.nano, incomingAiu.nano),
				unknownCalls: Math.max(previousAiu.unknownCalls, incomingAiu.unknownCalls),
			};
		}
		// Every empty grant list, a worker's copy included, becomes the one shared array.
		if (definedHistory.mcpToolGrants?.length === 0) definedHistory.mcpToolGrants = NO_MCP_TOOL_GRANTS;
		ref.history = { ...ref.history, ...definedHistory };
		this.#emit({ type: "metadata_changed", ref });
		return true;
	}

	setStatus(id: string, status: AgentStatus, expected?: AgentRefExpectation): boolean {
		const ref = this.#refs.get(id);
		if (!ref) return this.#rejectStatusUpdate(id, status, "missing-ref");
		if (!this.#matchesExpected(ref, expected)) {
			return this.#rejectStatusUpdate(id, status, "session-ownership-changed");
		}
		// `aborted` is terminal for its generation: delayed progress/revival work
		// from the killed ref must never transition it back to a live status. A
		// deliberate revival goes through `reopen`, which mints a new ref.
		if (ref.status === "aborted") {
			return status === "aborted" || this.#rejectStatusUpdate(id, status, "aborted-is-terminal");
		}
		if (ref.status === status) return true;
		const leftRunning = ref.status === "running";
		ref.status = status;
		// Activity describes current work; it is meaningless once the agent
		// leaves `running`, so drop it to avoid showing stale work in rosters.
		if (status !== "running") ref.activity = undefined;
		ref.lastActivity = Date.now();
		if (status === "running") {
			// Milestones are run-scoped. A ref reused by a follow-up or wake
			// turn must not carry the previous run's response/acceptance into
			// the new run, or a later yield-less turn would look accepted.
			ref.lifecycle = undefined;
		} else if (leftRunning) {
			ref.lifecycle = { ...ref.lifecycle, terminalAt: ref.lastActivity };
		}
		this.#emit({ type: "status_changed", ref });
		return true;
	}

	/**
	 * Record that this agent's run produced and handed over its final result,
	 * and terminalize the ref when its session's run is closed. Acceptance is
	 * the executor's run boundary: the result is settled, so a ref still
	 * `running` with no open run is a missed terminal transition the parent's
	 * `wait` would otherwise keep blocking on. A ref whose session still has a
	 * run open (a wake turn started at the boundary, or the run is paused on
	 * background work) stays `running`; the run's own end reports `idle`, and
	 * {@link staleAcceptedRuns} surfaces it if that never comes.
	 *
	 * Milestones are run-scoped: `responseAt` is the CURRENT call's response
	 * time (never a previous run's, which {@link setStatus} cleared when the
	 * ref re-entered `running`).
	 *
	 * Returns false when the id is gone, aborted, or no longer owned by
	 * `expected`; those cases must not stamp a newer generation.
	 */
	markResultAccepted(id: string, expected?: AgentRefExpectation, responseAt?: number): boolean {
		const ref = this.#refs.get(id);
		if (!ref || ref.status === "aborted" || !this.#matchesExpected(ref, expected)) return false;
		const now = Date.now();
		ref.lifecycle = {
			...ref.lifecycle,
			responseAt: responseAt ?? now,
			acceptedAt: now,
		};
		if (ref.status === "running" && !this.isRunning(ref)) {
			this.setStatus(id, "idle", ref);
		} else {
			this.#emit({ type: "metadata_changed", ref });
		}
		return true;
	}

	/**
	 * Accepted-but-running refs: the run's final result was handed over but the
	 * ref never left `running`, and its session has no run open. This is the lifecycle
	 * leak the `proc://` running-agents roster reports so the parent can cancel it
	 * instead of waiting on a run that already finished.
	 */
	staleAcceptedRuns(): AgentRef[] {
		return this.list().filter(
			ref => ref.status === "running" && ref.lifecycle?.acceptedAt !== undefined && !this.isRunning(ref),
		);
	}

	/**
	 * Record a short activity gist for the work-aware roster. Display-only and
	 * read on demand (`irc list`, peer roster), so it emits no event — keeping
	 * the per-tool-call update rate off the registry listener path (same as
	 * `attachSession`, which also bumps `lastActivity` without emitting). Only a
	 * `running` agent has current work: a heartbeat for any other status is
	 * dropped, so a late progress flush can't resurrect activity on a ref that
	 * `setStatus` just cleared. Every running heartbeat refreshes `lastActivity`
	 * — even when the gist text is unchanged — so the roster's "active … ago" and
	 * recency sort track real work, not just the last status change.
	 * The gist is normalized to one bounded line (`oneLineLabel`) so model-derived
	 * intent text can neither break the roster nor smuggle terminal escapes —
	 * every caller is safe without sanitizing at its own call site.
	 */
	setActivity(id: string, activity: string, expected?: AgentRefExpectation): void {
		const ref = this.#refs.get(id);
		if (!ref || ref.status !== "running" || !this.#matchesExpected(ref, expected)) return;
		const gist = oneLineLabel(activity);
		ref.lastActivity = Date.now();
		if (ref.activity === gist) return;
		ref.activity = gist;
	}

	attachSession(
		id: string,
		session: AgentSessionHandle,
		sessionFile?: string | null,
		expected?: AgentRefExpectation,
	): boolean {
		const ref = this.#refs.get(id);
		// Never attach a late-created session to a hard-killed tombstone. This
		// closes the race between a parked reviver claiming the ref and finishing
		// createAgentSession after an explicit kill.
		if (!ref || ref.status === "aborted" || !this.#matchesExpected(ref, expected)) return false;
		if (ref.session !== session) this.#sessionStatusSync.get(ref)?.dispose();
		ref.session = session;
		if (isLocalAgentSession(session)) setTranscriptStorage(ref, localTranscriptStorage(session));
		if (sessionFile !== undefined) {
			// A replacement transcript starts a new cumulative-cost identity.
			if (
				ref.sessionFile !== sessionFile &&
				(ref.history?.directCost !== undefined || ref.history?.directAiu !== undefined)
			) {
				ref.history = { ...ref.history, directCost: undefined, directAiu: undefined };
			}
			ref.sessionFile = sessionFile;
		}
		ref.lastActivity = Date.now();
		this.#emit({ type: "metadata_changed", ref });
		return true;
	}

	detachSession(id: string, expected?: AgentRefExpectation): boolean {
		const ref = this.#refs.get(id);
		if (!ref || !this.#matchesExpected(ref, expected)) return false;
		this.#sessionStatusSync.get(ref)?.dispose();
		ref.session = null;
		return true;
	}

	unregister(id: string, expected?: AgentRefExpectation): boolean {
		const ref = this.#refs.get(id);
		if (!ref || !this.#matchesExpected(ref, expected)) return false;
		this.#sessionStatusSync.get(ref)?.dispose();
		this.#refs.delete(id);
		this.#snapshot = undefined;
		this.#emit({ type: "removed", ref });
		return true;
	}

	get(id: string): AgentRef | undefined {
		return this.#refs.get(id);
	}

	list(): readonly AgentRef[] {
		this.#snapshot ??= Object.freeze([...this.#refs.values()]);
		return this.#snapshot;
	}

	/**
	 * Returns every alive agent (running | idle) except the caller. Advisor refs
	 * are observability-only transcripts, never peers, so they are excluded.
	 * Flat namespace: every other agent is visible.
	 */
	listVisibleTo(id: string): AgentRef[] {
		return this.list().filter(
			ref => ref.id !== id && ref.kind !== "advisor" && (ref.status === "running" || ref.status === "idle"),
		);
	}

	/**
	 * Whether a ref's claimed running state is corroborated by its attached live session:
	 * its run is open, streaming or paused until a job, child or peer message resumes it.
	 */
	isRunning(ref: AgentRef): boolean {
		if (ref.status !== "running") return false;
		// An agent run elsewhere has no local session to corroborate; its extension keeps `status` true.
		return ref.runsElsewhere === true || ref.session?.runStartedAt !== undefined;
	}

	/**
	 * Mirror authoritative run-state notifications and durably record true running
	 * windows. SDK attachment installs this for every session; executor/revival
	 * callers may repeat it without adding observers or counting a window twice.
	 * A worker-homed mirror exposes no transcript ownership or session-change hooks
	 * on this thread, so it mirrors status only and reports no active time.
	 */
	syncSessionStatus(id: string, session: AgentSessionHandle): () => void {
		if (!isLocalAgentSession(session)) {
			return session.subscribeRunState(status => {
				this.setStatus(id, status, session);
			});
		}
		const ref = this.#refs.get(id);
		if (!ref || ref.session !== session || session.isDisposed) return () => {};
		const existing = this.#sessionStatusSync.get(ref);
		if (existing?.session === session) return existing.dispose;
		existing?.dispose();

		let disposed = false;
		const ownsSession = () => this.#refs.get(id) === ref && ref.session === session;
		const transition = (running: boolean): boolean => {
			const activeTime = ref.activeTime!;
			if (running === (activeTime.runningSince !== undefined)) return false;
			const now = Date.now();
			ref.activeTime = running
				? { ...activeTime, runningSince: now }
				: {
						durationMs: activeTime.durationMs + Math.max(0, now - activeTime.runningSince!),
						historicalUnavailable: activeTime.historicalUnavailable,
					};
			// Store a distinct immutable snapshot: later live transitions must not
			// mutate an earlier custom entry retained by the SessionManager.
			session.sessionManager.appendCustomEntry(ACTIVE_TIME_CUSTOM_TYPE, { ...ref.activeTime });
			return true;
		};
		const restore = () => {
			ref.activeTime = readActiveTime(session.sessionManager.getBranch());
			if (ref.kind === "main") ref.rootSessionId = session.sessionManager.getSessionId();
			if (session.isStreaming) transition(true);
			this.#emit({ type: "metadata_changed", ref });
		};
		const unsubscribe = session.subscribeRunState(status => {
			if (disposed || !ownsSession()) return;
			// The authoritative idle notification precedes prompt-wrapper unwind;
			// isStreaming is only the initial observation, not a veto on this event.
			const changed = transition(status === "running");
			const previousStatus = ref.status;
			this.setStatus(id, status, session);
			if (changed && previousStatus === ref.status) this.#emit({ type: "metadata_changed", ref });
		});
		const unregisterSessionChange = session.registerSessionChangeCallback(() => {
			if (!disposed && ownsSession()) restore();
		});
		const dispose = () => {
			if (disposed) return;
			disposed = true;
			unsubscribe();
			unregisterSessionChange();
			// Detach/park can precede AgentSession.dispose(). Finalize while the
			// transcript and exact ref/session ownership are still available.
			if (ownsSession() && transition(false)) this.#emit({ type: "metadata_changed", ref });
			if (this.#sessionStatusSync.get(ref)?.dispose === dispose) this.#sessionStatusSync.delete(ref);
		};
		this.#sessionStatusSync.set(ref, { session, dispose });
		session.addDisposer(dispose);
		restore();
		return dispose;
	}

	onChange(listener: RegistryListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#emit(event: RegistryEvent): void {
		for (const listener of this.#listeners) {
			try {
				listener(event);
			} catch {
				// listeners must not break the dispatch loop
			}
		}
	}
}
