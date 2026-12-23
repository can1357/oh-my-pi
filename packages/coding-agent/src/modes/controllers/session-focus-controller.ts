import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { type AgentLifecycleApi, AgentLifecycleManager } from "../../registry/agent-lifecycle";
import {
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	MAIN_AGENT_ID,
	type RegistryEvent,
} from "../../registry/agent-registry";
import {
	type AgentViewSession,
	isAgentViewSession,
	type ToolExecutionUpdateEvent,
} from "../../session/agent-session-handle";
import type { AgentSessionEvent } from "../../session/agent-session";
import { readColdTransiently } from "../../session/cold-store";
import { sameMessageContent, sessionMessagePersistenceKey } from "../../session/turn-persistence";
import {
	asyncJobState,
	backgroundJobIds,
	branchToolUpdates,
	isSettledJobFrame,
	matchesJobFrame,
	newerTaskFrame,
	replayJob,
} from "../../session/transcript/tool-execution";
import type { InteractiveModeContext, PendingTool } from "../types";

/** Cached terminal frames can present file changes even without a card. AgentSession
 * caches one frame per call ID. Index those frames so a long hidden history is
 * scanned at most once, even when many detached jobs finished while away. */
function replayableUpdates(
	updates: readonly ToolExecutionUpdateEvent[],
	hidden: readonly AgentMessage[] | undefined,
	visibleResults: ReadonlyMap<string, ToolResultMessage>,
	pendingTools: ReadonlyMap<string, PendingTool>,
): readonly ToolExecutionUpdateEvent[] {
	if (!hidden?.length) return updates;
	const candidates = new Map<string, { toolName: string; ids: Set<string> }>();
	for (const event of updates) {
		if (visibleResults.has(event.toolCallId) || !isSettledJobFrame(event.partialResult.details)) continue;
		candidates.set(event.toolCallId, {
			toolName: event.toolName,
			ids: new Set(backgroundJobIds(event.partialResult.details)),
		});
	}
	if (candidates.size) {
		for (const source of hidden) {
			if (source.role !== "toolResult") continue;
			const frame = candidates.get(source.toolCallId);
			if (!frame || frame.toolName !== source.toolName) continue;
			const { state, ids } = replayJob(source);
			if (state !== "running") continue;
			// As in matchesJobFrame, a missing ID on either side is a wildcard.
			if (frame.ids.size && ids.length && !ids.some(id => frame.ids.has(id))) continue;
			candidates.delete(source.toolCallId);
			if (!candidates.size) break;
		}
	}
	return updates.filter(event => {
		if (!isSettledJobFrame(event.partialResult.details)) return true;
		const visible = visibleResults.get(event.toolCallId);
		if (!visible) return candidates.has(event.toolCallId);
		if (visible.toolName !== event.toolName) return false;
		if (asyncJobState(visible.details) === "running")
			return matchesJobFrame(backgroundJobIds(visible.details), event.partialResult.details);
		// A returned task can wake and finish between restoring its card and reading the live cache.
		const card = pendingTools.get(event.toolCallId);
		const ids = card?.backgroundJobIds;
		const details = card?.call?.facts.result()?.details;
		if (!ids || asyncJobState(details) !== "running") return false;
		return !!newerTaskFrame(visible.toolName, visible.details, event, { ids, details });
	});
}

/** Whether a rebuild's own reads of the session already show `event`, the `arrival`-th it emitted. */
type ShownByRebuild = (event: AgentSessionEvent, arrival: number) => boolean;

/**
 * A message's identity candidate in both the rebuilt transcript and live events. An extension
 * message (`custom` or `hookMessage`) is persisted as a custom entry under its own timestamp and
 * rebuilt as a new `custom` object, so it is keyed by type and timestamp; the rest by persistence
 * key, else the object. The key can collide for distinct messages minted in the same millisecond,
 * so {@link replayedIncludes} confirms a hit by content, mirroring the persistence path.
 */
function transcriptKey(message: AgentMessage): unknown {
	if (message.role === "custom" || message.role === "hookMessage") {
		// The journal can stamp an incoming IRC record later than the bus did.
		if (message.customType === "irc:incoming" && isRecord(message.details) && typeof message.details.id === "string")
			return `irc:incoming:id:${message.details.id}`;
		return `custom:${message.customType}:${message.timestamp}`;
	}
	return sessionMessagePersistenceKey(message) ?? message;
}

function sameReplayMessage(source: AgentMessage, message: AgentMessage): boolean {
	if (
		(source.role === "custom" || source.role === "hookMessage") &&
		(message.role === "custom" || message.role === "hookMessage") &&
		(source.display !== message.display || !Bun.deepEquals(source.details, message.details))
	)
		return false;
	return sameMessageContent(source, message);
}

/** Whether the rebuilt transcript (grouped by {@link transcriptKey}) already shows this exact message. */
function replayedIncludes(replayed: ReadonlyMap<unknown, readonly AgentMessage[]>, message: AgentMessage): boolean {
	return replayed.get(transcriptKey(message))?.some(candidate => sameReplayMessage(candidate, message)) ?? false;
}

/**
 * Match only events already consumed by this particular cut. Execution ends arrive in
 * completion order, persisted messages in call order. A retry may reuse a call ID, even
 * before focus returns, so consume arrival numbers rather than blacklisting IDs.
 */
function hiddenReplayEvents(
	queue: readonly AgentSessionEvent[],
	hidden: readonly AgentMessage[],
	target: AgentViewSession,
	attachedAt: string | null,
): Set<number> {
	const consumed = new Set<number>();
	const results = new Map<unknown, ToolResultMessage[]>();
	// Index the short attachment queue, not the entire hidden history. Replaying a
	// prompt twice would also reset the visible turn's usage, even for a silent row.
	const queued = new Map<unknown, { arrival: number; message: AgentMessage }[]>();
	for (const [index, event] of queue.entries()) {
		if (event.type !== "message_start" && event.type !== "message_end" && event.type !== "irc_message") continue;
		if (event.type === "irc_message" && event.message.customType !== "irc:incoming") continue;
		const key = transcriptKey(event.message);
		if (event.message.role === "toolResult") results.set(key, []);
		else {
			const item = { arrival: index + 1, message: event.message };
			const group = queued.get(key);
			if (group) group.push(item);
			else queued.set(key, [item]);
		}
	}
	if (!queued.size && !results.size) return consumed;
	for (const source of hidden) {
		if (source.role === "toolResult") results.get(transcriptKey(source))?.push(source);
		else {
			const group = queued.get(transcriptKey(source));
			if (!group) continue;
			for (const { arrival, message } of group) {
				if (sameReplayMessage(source, message)) consumed.add(arrival);
			}
		}
	}
	if (!results.size) return consumed;
	// A repeated result already in the journal when we subscribed owns its
	// message events, never the start/end of a newer attempt with the same ID.
	// Compare journal positions, since dispatch may have rewritten the tool args.
	const added = attachedAt ? new Set<AgentMessage>() : undefined;
	if (added) {
		const branch = target.sessionManager.getBranch();
		const boundary = branch.findLastIndex(entry => entry.id === attachedAt);
		if (boundary >= 0) {
			for (let i = boundary + 1; i < branch.length; i++) {
				const entry = branch[i];
				if (entry.type === "message" && entry.message.role === "toolResult") added.add(entry.message);
			}
		}
	}
	// A preview can precede the start. Only a persisted result proves a completion
	// belongs to this cut: parallel batches may delay another attempt's identical output.
	interface Attempt {
		name: string;
		arrivals: number[];
		started: boolean;
		error?: boolean;
		hidden?: boolean;
	}
	const pending = new Map<string, Attempt>();
	const finish = (call: Attempt) => {
		if (call.hidden) for (const number of call.arrivals) consumed.add(number);
	};
	const matched = new Set<ToolResultMessage>();
	for (const [index, event] of queue.entries()) {
		const arrival = index + 1;
		if (event.type === "message_start" || event.type === "message_end") {
			const message = event.message;
			if (message.role !== "toolResult") continue;
			const source = results
				.get(transcriptKey(message))
				?.find(
					candidate =>
						candidate.isError === message.isError &&
						matchesJobFrame(backgroundJobIds(candidate.details), message.details) &&
						sameMessageContent(candidate, message),
				);
			if (source) consumed.add(arrival);
			// A repeated message must not consume a later invocation of the same ID.
			if (source && (matched.has(source) || (added && !added.has(source)))) continue;
			if (source) matched.add(source);
			const call = pending.get(message.toolCallId);
			if (!call || call.name !== message.toolName || call.error === undefined) continue;
			// A stale copy can arrive before a fresh result with the same ID. Leave
			// the attempt live if either result is outside the committed snapshot.
			if (source && call.error === source.isError) call.hidden = true;
			else pending.delete(message.toolCallId);
		} else if (
			event.type === "tool_execution_start" ||
			event.type === "tool_execution_end" ||
			event.type === "tool_stream_update"
		) {
			let call = pending.get(event.toolCallId);
			if (
				!call ||
				call.name !== event.toolName ||
				call.error !== undefined ||
				(call.started && event.type === "tool_execution_start")
			) {
				if (call) finish(call);
				call = { name: event.toolName, arrivals: [], started: false };
				pending.set(event.toolCallId, call);
			}
			call.arrivals.push(arrival);
			if (event.type === "tool_execution_start") call.started = true;
			if (event.type === "tool_execution_end") call.error = !!event.isError;
		}
	}
	for (const call of pending.values()) finish(call);
	return consumed;
}

/**
 * SessionFocusController - Weak retargeting primitive between the rendering/
 * input layer and the AgentSession it displays.
 *
 * Focusing re-points the transcript, streaming event subscription, status
 * line, and editor prompt/interrupt at a subagent's live AgentSession (from
 * AgentRegistry) without touching the main session underneath; unfocusing
 * re-attaches the main session, catching its parked transcript up to new entries
 * or replaying its authoritative state when the parked history no longer matches.
 */
export class SessionFocusController {
	#focusedAgentId: string | undefined;
	/** Session currently attached while focused; undefined when unfocused. */
	#attachedSession: AgentViewSession | undefined;
	#focusAttachment: Promise<void> | undefined;
	#registryUnsubscribe: (() => void) | undefined;
	#attachGeneration = 0;
	/** Monotonic focus-request id: a request that resolves after a newer one drops instead of clobbering the view. */
	#focusRequestSeq = 0;
	/** Agent last reported through `agent_view_changed`; undefined for the main session. */
	#shownAgentId: string | undefined;
	/**
	 * When the focused agent's last run handed its result over, if that run was already over when
	 * the view focused it: only a later handover ends the agent.
	 */
	#handedOverAt: number | undefined;

	constructor(
		private ctx: InteractiveModeContext,
		private registry: AgentRegistryApi = AgentRegistry.global(),
		private lifecycle: () => AgentLifecycleApi = () => AgentLifecycleManager.global(),
	) {}

	get focusedAgentId(): string | undefined {
		return this.#focusedAgentId;
	}

	/** Focused live session, undefined when unfocused. */
	get target(): AgentViewSession | undefined {
		return this.#attachedSession;
	}
	/** Focus the main view on an agent's live session. Throws an Error with a user-displayable message. */
	async focusAgent(id: string): Promise<void> {
		if (this.ctx.collabGuest) throw new Error("Viewing agents is unavailable in a collab session.");
		if (id === MAIN_AGENT_ID) return this.unfocus();
		if (this.registry.get(id)?.runsElsewhere) {
			throw new Error(`Agent ${id} runs outside this session: open its transcript in the Agent Hub.`);
		}
		return this.#focus(id, ++this.#focusRequestSeq);
	}

	/** Focus agent `id` as focus request `request`, which drops once a newer request is made. */
	async #focus(id: string, request: number): Promise<void> {
		let session: AgentViewSession;
		try {
			const live = await this.lifecycle().ensureLive(id);
			// Main-thread handles are local sessions or mirrors of worker-homed ones, both viewable; only a
			// worker's peer handle (a session homed on another thread, seen from a worker) is not.
			if (!isAgentViewSession(live)) {
				throw new Error(`Agent ${id} is homed on another thread and can only be viewed from the main thread.`);
			}
			session = live;
		} catch (error) {
			// A newer request owns the view now: a stale revive failure must
			// not surface after the winner already focused.
			if (request !== this.#focusRequestSeq) return;
			throw error;
		}
		// A newer focus request (e.g. a second click while a parked agent was
		// still reviving) wins: drop the stale completion instead of letting
		// the slower revive replace the view.
		if (request !== this.#focusRequestSeq) return;
		const sameSession = id === this.#focusedAgentId && session === this.#attachedSession;
		let attachment = this.#focusAttachment;
		// Reuse an in-flight rebuild without discarding unpersisted tool cards.
		if (sameSession) {
			if (!attachment) return;
		} else {
			++this.#attachGeneration;
			this.#focusedAgentId = id;
			this.#attachedSession = session;
			const ref = this.registry.get(id);
			this.#handedOverAt = ref?.status === "running" ? undefined : ref?.lifecycle?.acceptedAt;
			this.#registryUnsubscribe ??= this.registry.onChange(e => this.#onRegistryEvent(e));
			attachment = this.#attach(session);
			this.#focusAttachment = attachment;
		}
		try {
			await attachment;
		} catch (error) {
			if (request !== this.#focusRequestSeq) return;
			throw error;
		} finally {
			if (this.#focusAttachment === attachment) this.#focusAttachment = undefined;
		}
	}

	/** Focus the focused agent's parent agent, falling back to the main session. No-op when unfocused. */
	async focusParent(): Promise<void> {
		if (!this.#focusedAgentId) return;
		const parentId = this.registry.get(this.#focusedAgentId)?.parentId;
		if (parentId && parentId !== MAIN_AGENT_ID && this.registry.get(parentId)) {
			return this.focusAgent(parentId);
		}
		return this.unfocus();
	}

	/** Return to the main session. No-op when unfocused. */
	async unfocus(): Promise<void> {
		// Explicit leave-main invalidates pending focus requests: without this,
		// an Esc pressed while a parked agent is still reviving would be
		// followed by the delayed focus landing anyway.
		this.#focusRequestSeq++;
		return this.#detachToMain();
	}

	/**
	 * Detach back to the main session without invalidating pending focus
	 * requests. Reactive teardown (a focused agent dying under us) must not
	 * cancel a newer explicit focus the way an explicit leave-main does.
	 */
	async #detachToMain(): Promise<void> {
		if (!this.#focusedAgentId) return;
		this.#focusedAgentId = undefined;
		this.#attachedSession = undefined;
		await this.#attach(this.ctx.session);
	}

	dispose(): void {
		this.ctx.syncIdleMaintenanceView(null);
		// A pending revive — or a running attachment — must not land during
		// teardown: invalidate both generations the way leave-main does.
		this.#focusRequestSeq++;
		++this.#attachGeneration;
		this.#registryUnsubscribe?.();
		this.#registryUnsubscribe = undefined;
	}
	/**
	 * Drop pending focus requests without touching the current view. Clicking
	 * the already-focused agent reaffirms it: that newer explicit act must win
	 * over an older still-reviving request.
	 */
	invalidatePendingFocus(): void {
		this.#focusRequestSeq++;
	}
	#runSerialized(generation: number, run: () => Promise<void>): Promise<void> {
		return this.ctx.eventController.runSerialized(async () => {
			if (generation !== this.#attachGeneration) return;
			await run();
		});
	}

	#onRegistryEvent(event: RegistryEvent): void {
		const ref = event.ref;
		if (ref.id !== this.#focusedAgentId) return;
		const state = this.#ended(event);
		if (!state) return;
		void this.#leave(ref).then(to => {
			if (to) this.ctx.showStatus(`Agent ${ref.id} is ${state}; returned to ${to}`);
		});
	}

	/**
	 * How `event` ends the focused agent: `gone`, `parked`, `aborted`, or `done` once a run handed
	 * its result over to whoever gave it the work. A run that hands nothing over (a reply to what
	 * the user sent it from the view) keeps the view. Undefined while it is still on.
	 */
	#ended(event: RegistryEvent): string | undefined {
		const ref = event.ref;
		if (event.type === "removed") return "gone";
		if (event.type === "status_changed" && (ref.status === "parked" || ref.status === "aborted")) return ref.status;
		// The handover may land before the run's end (`status_changed`) or after it (`metadata_changed`).
		const handedOverAt = ref.lifecycle?.acceptedAt;
		if (ref.status === "idle" && handedOverAt !== undefined && handedOverAt !== this.#handedOverAt) return "done";
		return undefined;
	}

	/**
	 * Leave the focused agent `ref`, which ended, for its parent agent while that is live (its run
	 * open or idle), else for the main session. Reactive, as a teardown is: a pending explicit
	 * focus still wins. Resolves to where the view went; undefined when something else moved it.
	 */
	async #leave(ref: AgentRef): Promise<string | undefined> {
		const parentId = ref.parentId === MAIN_AGENT_ID ? undefined : ref.parentId;
		const parent = parentId ? this.registry.get(parentId) : undefined;
		if (parent && (parent.status === "running" || parent.status === "idle")) {
			try {
				await this.#focus(parent.id, this.#focusRequestSeq);
			} catch {
				// Not viewable after all (homed on another thread, gone meanwhile): main below.
			}
			if (this.#focusedAgentId === parent.id) return parent.id;
		}
		if (this.#focusedAgentId !== ref.id) return undefined;
		await this.#detachToMain();
		return "main session";
	}

	/** Retarget core, both directions: swap subscription, transcript, and status line onto `target`. */
	async #attach(target: AgentViewSession): Promise<void> {
		const generation = ++this.#attachGeneration;
		this.ctx.hud.status.background.inView.set(target === this.ctx.session);
		this.ctx.hud.jobs.inView.set(target === this.ctx.session);
		this.ctx.hud.tangents.viewed.set(target === this.ctx.session ? undefined : this.#focusedAgentId);
		this.ctx.syncIdleMaintenanceView(target);
		const queue: AgentSessionEvent[] = [];
		let collecting = true;
		try {
			// Ahead of the view's own subscription: a start records its row before the view draws it.
			this.ctx.eventController.watchCompactionRows(target);
			this.ctx.unsubscribe?.();
			// Leaving main keeps its view to show again; the reset below would end it.
			if (target !== this.ctx.session) this.ctx.parkView();
			this.ctx.clearTransientSessionUi({ viewOnly: true });
			this.ctx.eventController.resetTranscriptAnchors();
			let assistantStreamSynced = false;
			const restoreAssistant = async (message: AssistantMessage): Promise<void> => {
				if (generation !== this.#attachGeneration) return;
				if (!assistantStreamSynced) {
					assistantStreamSynced = true;
					await this.ctx.eventController.handleEvent({ type: "message_start", message });
					if (generation !== this.#attachGeneration) return;
				}
				await this.ctx.eventController.syncAssistantMessage(message);
				if (generation === this.#attachGeneration) this.ctx.eventController.restorePendingToolResults();
			};
			// Events are numbered as they arrive and queued behind the rebuild, which is queued in
			// this same tick: no handler runs in the middle of it, and it drops each event its own
			// reads of `target` already show, so nothing is drawn twice or into a replaced chat.
			let arrivals = 0;
			const attachedAt = target.sessionManager?.getLeafId?.() ?? null;
			let shown: ShownByRebuild | undefined;
			this.ctx.unsubscribe = target.subscribe(event => {
				const arrival = ++arrivals;
				if (collecting) queue.push(event);
				const streamMessage = target.agent.state.streamMessage;
				return this.#runSerialized(generation, async () => {
					if (shown?.(event, arrival)) {
						if (event.type === "tool_execution_end") this.ctx.eventController.applyToolEndEffects(event);
						return;
					}
					if (event.type === "message_start" && event.message.role === "assistant") {
						assistantStreamSynced = true;
					} else if (
						(event.type === "message_update" || event.type === "message_end") &&
						event.message.role === "assistant" &&
						!assistantStreamSynced
					) {
						if (event.type === "message_end") await restoreAssistant(event.message);
						else {
							assistantStreamSynced = true;
							// A replay `start` opens the message itself via the restart path.
							if (event.assistantMessageEvent?.type !== "start") {
								await this.ctx.eventController.handleEvent({ type: "message_start", message: event.message });
							}
						}
						if (generation !== this.#attachGeneration) return;
					} else if (
						event.type === "tool_execution_start" &&
						!assistantStreamSynced &&
						streamMessage?.role === "assistant"
					) {
						await restoreAssistant(streamMessage);
						if (generation !== this.#attachGeneration) return;
					}
					if (event.type === "message_end" && event.message.role === "assistant") assistantStreamSynced = false;
					await this.ctx.eventController.handleEvent(event);
				});
			});
			this.ctx.eventController.watchRequests(target);
			let restored: Promise<void> | undefined;
			await this.#runSerialized(generation, async () => {
				const rebuilt = await this.#rebuild(target, generation, queue, attachedAt, restoreAssistant);
				collecting = false;
				queue.length = 0;
				shown = rebuilt?.shown;
				restored = rebuilt?.restored;
			});
			await restored;
			if (generation !== this.#attachGeneration) return;
			await this.ctx.reloadTodos(target);
			if (generation !== this.#attachGeneration) return;
			this.ctx.updatePendingMessagesDisplay();
			this.ctx.updateEditorBorderColor();
			this.#reportViewChange(target);
		} catch (error) {
			if (generation === this.#attachGeneration) {
				this.#focusedAgentId = undefined;
				this.#attachedSession = undefined;
				// Keep a failed main replay subscribed; never recursively recover it.
				if (target !== this.ctx.session) {
					try {
						await this.#attach(this.ctx.session);
					} catch (recoveryError) {
						throw new AggregateError(
							[error, recoveryError],
							"Focus attachment and main-session recovery both failed",
						);
					}
				}
			}
			throw error;
		} finally {
			// A failed main replay deliberately leaves its subscription active.
			collecting = false;
			queue.length = 0;
		}
	}

	/** Tell the main session's extensions which agent the view now shows, once per actual change. */
	#reportViewChange(target: AgentViewSession): void {
		const agentId = this.#focusedAgentId;
		const previousAgentId = this.#shownAgentId;
		if (agentId === previousAgentId) return;
		this.#shownAgentId = agentId;
		void this.ctx.session.extensionRunner?.emit({
			type: "agent_view_changed",
			agentId,
			previousAgentId,
			sessionId: target.sessionManager.getSessionId(),
		});
	}

	/**
	 * Rebuild the view of `target` from its own state (run status, transcript, buffered tool
	 * results) as one run of the serialized dispatch chain, and queue the restore of its live reply
	 * and running tools (`restored`) behind the events that arrived by then, so an older reply
	 * ending in between is drawn first. `shown` says which events, numbered by `arrivals` as they
	 * came in, those reads already show. Undefined when a newer attachment took over.
	 */
	async #rebuild(
		target: AgentViewSession,
		generation: number,
		queue: readonly AgentSessionEvent[],
		attachedAt: string | null,
		restoreAssistant: (message: AssistantMessage) => Promise<void>,
	): Promise<{ shown: ShownByRebuild; restored: Promise<void> } | undefined> {
		// A tool result emitted while nothing listened must be in the transcript rebuilt below.
		await target.settleInFlightMessagePersistence();
		if (generation !== this.#attachGeneration) return undefined;
		this.ctx.statusLine.setSession(target, this.#focusedAgentId);
		// Reset run bookkeeping before replay populates pending tool handles.
		const statusRead = queue.length;
		// A run paused between loops (awaiting jobs, child agents or queued input) is
		// still active: its working row stays, not idle because nothing streams.
		const runOpen = target.isStreaming || target.runStartedAt !== undefined;
		this.ctx.eventController.retargetView(target, runOpen);
		if (runOpen) {
			await this.ctx.eventController.handleEvent({ type: "agent_start" });
			if (generation !== this.#attachGeneration) return undefined;
			if (!target.isStreaming) this.ctx.eventController.showAsyncWait();
			else this.ctx.eventController.restoreAdvisorWait();
		}
		if (!target.isCompacting) {
			this.ctx.eventController.clearStaleAutoCompactionSpec(target);
		} else {
			const tracked = this.ctx.eventController.compactionWorkingSpec(target);
			if (tracked) {
				this.ctx.showWorking(tracked.kind, {
					...tracked.spec,
					interruptKey: this.ctx.maintenanceInterruptKey(),
				});
			}
		}
		if (generation !== this.#attachGeneration) return undefined;
		const replayed = new Map<unknown, AgentMessage[]>();
		const resultTools = new Map<string, ToolResultMessage>();
		let hidden: readonly AgentMessage[] | undefined;
		await this.ctx.renderInitialMessages({
			clearTerminalHistory: true,
			renew: true,
			focus: true,
			onCommit: context => {
				// A cut can show only a tool call or account for a hidden step in usageBefore.
				// Match the canonical event, never a different reply resembling the shortened row.
				hidden = context.replaySources?.hidden;
				for (const [index, row] of context.messages.entries()) {
					const message = context.replaySources?.original.get(index) ?? row;
					const key = transcriptKey(message);
					const colliding = replayed.get(key);
					if (colliding) colliding.push(message);
					else replayed.set(key, [message]);
					if (message.role === "toolResult") resultTools.set(message.toolCallId, message);
				}
			},
		});
		if (generation !== this.#attachGeneration) return undefined;
		this.ctx.eventController.restorePendingToolResults();

		// Read and queued in one tick: every event up to `liveRead` runs before the restore, every
		// later one after it.
		const liveRead = queue.length;
		const consumed = readColdTransiently(() =>
			hidden?.length ? hiddenReplayEvents(queue, hidden, target, attachedAt) : undefined,
		);
		const live = target.agent.state.streamMessage;
		const running = replayableUpdates(
			branchToolUpdates(target.sessionManager, target.activeToolExecutionUpdates()),
			hidden,
			resultTools,
			this.ctx.pendingTools,
		);
		const restored = this.#runSerialized(generation, async () => {
			// The queued events have drained. Do not retain the hidden history in the subscription.
			hidden = undefined;
			consumed?.clear();
			if (live?.role === "assistant") await restoreAssistant(live);
			else this.ctx.eventController.restorePendingReply(target);
			for (const event of running) {
				if (generation !== this.#attachGeneration) return;
				await this.ctx.eventController.handleEvent(event);
			}
		});
		const shown: ShownByRebuild = (event, arrival) => {
			if (consumed?.has(arrival)) return true;
			switch (event.type) {
				case "agent_start":
					// The status read started this run, or found it already over.
					return arrival <= statusRead;
				case "tool_execution_start":
					// The replay drew this call with its result. Its updates and end still count (a
					// detached task's persisted result says "running" and its job keeps reporting), as
					// does a later retry of the same call id.
					return arrival <= liveRead && resultTools.has(event.toolCallId);
				case "tool_execution_update":
					// `running` holds each running tool's newest update.
					return arrival <= liveRead;
				case "irc_message":
					return (
						arrival <= liveRead &&
						event.message.customType === "irc:incoming" &&
						replayedIncludes(replayed, event.message)
					);
				case "message_start":
				case "message_update":
				case "message_end":
					// The replay drew this message as persisted. A reply still streaming at `liveRead`
					// is `live`, drawn by the restore; one that ended by then is drawn by its own end.
					return (
						replayedIncludes(replayed, event.message) ||
						(event.message.role === "assistant" && event.type !== "message_end" && arrival <= liveRead)
					);
				default:
					return false;
			}
		};
		return { shown, restored };
	}
}
