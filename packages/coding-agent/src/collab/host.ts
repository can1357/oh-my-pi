/**
 * Host side of a collab live session.
 *
 * Taps the host session's event stream and SessionManager append chokepoint,
 * broadcasting entries/events/state to guests through the relay. Guests prompt
 * and abort through us; the host machine runs the agent and tools. The host's
 * subagent ecosystem is mirrored too: task EventBus traffic (observer HUD),
 * agent-registry snapshots (Agent Hub table), hub chat/kill/revive commands,
 * and incremental subagent-transcript reads.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs/promises";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type {
	BusChannel,
	CollabUiRequest,
	CollabUiRequestDraft,
	CollabUiResponseValue,
	TranscriptFileIdentity,
	AgentEvent as WireAgentEvent,
	SessionEntry as WireSessionEntry,
} from "@oh-my-pi/pi-wire";
import { cfgContinueShortcuts } from "../modes/settings";
import type { InteractiveModeContext } from "../modes/types";
import { AgentLifecycleManager } from "../registry/agent-lifecycle";
import { sendOperatorMessage } from "../registry/agent-chat";
import { type AgentRef, AgentRegistry } from "../registry/agent-registry";
import type { AgentSessionEvent } from "../session/agent-session";
import { toWireEvent } from "../session/loop-end-wire";
import { stripImagesFromMessage, USER_INTERRUPT_LABEL } from "../session/messages";
import { describeFallbackApplied } from "../session/retry-fallback-reason";
import type { SessionEntry as StoredSessionEntry } from "../session/session-entries";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL, TASK_SUBAGENT_PROGRESS_CHANNEL } from "../task/types";
import { generateRoomKey, generateWriteToken, importRoomKey } from "./crypto";
import { collabDisplayName } from "./display-name";
import {
	type AgentSnapshot,
	COLLAB_PROMPT_MESSAGE_TYPE,
	COLLAB_PROTO,
	type CollabFrame,
	type CollabParticipant,
	type CollabPromptDetails,
	type CollabSessionState,
	encodeEntryFrame,
	encodeEventFrame,
	encodeFrame,
	encodeSnapshotChunk,
	type EncodedFrame,
	formatCollabLink,
	formatCollabWebLink,
	generateRoomId,
	parseCollabLink,
} from "./protocol";
import {
	type CollabAccess,
	type CollabHostPublication,
	type CollabHostRegistrySource,
	type CollabHostSnapshot,
	type CollabInputKind,
	publishCollabHost,
} from "./registry";
import { CollabSocket } from "./relay-client";
import {
	COLLAB_ENTRY_OMITTED_CUSTOM_TYPE,
	copyForReplication,
	MAX_REPLICATED_PAYLOAD_BYTES,
	oversizedEntryNotice,
	type ReplicatedEntry,
	serializeReplicatedEntry,
	serializeReplicatedEvent,
} from "./replication-shrink";

/** Events that change the footer state guests render. */
const STATE_TRIGGER_EVENTS: Record<string, true> = {
	agent_start: true,
	agent_pause: true,
	agent_end: true,
	message_end: true,
	tool_execution_end: true,
	thinking_level_changed: true,
	model_changed: true,
	advisor_cost_changed: true,
	auto_compaction_end: true,
	auto_compaction_start: true,
	manual_compaction_end: true,
	manual_compaction_start: true,
	auto_retry_start: true,
	auto_retry_end: true,
};

const STATE_DEBOUNCE_MS = 100;
const AGENTS_DEBOUNCE_MS = 100;
/** Retry period for a resync notice the queue refused; a shed guest has no timer of its own. */
const RESYNC_RETRY_MS = 1_000;
const STREAMING_STATE_INTERVAL_MS = 2000;
const WELCOME_IMAGE_STRIP_THRESHOLD = 24 * 1024 * 1024;
const WIRE_AGENT_EVENT_TYPES: Record<WireAgentEvent["type"], true> = {
	agent_start: true,
	agent_end: true,
	turn_start: true,
	turn_end: true,
	message_start: true,
	message_update: true,
	message_end: true,
	tool_execution_start: true,
	tool_execution_update: true,
	tool_execution_end: true,
	notice: true,
	auto_compaction_start: true,
	auto_compaction_end: true,
	auto_retry_start: true,
	auto_retry_end: true,
	thinking_level_changed: true,
};

const WIRE_SESSION_ENTRY_TYPES: Record<Exclude<WireSessionEntry["type"], "custom">, true> = {
	message: true,
	custom_message: true,
	compaction: true,
	branch_summary: true,
	model_change: true,
	thinking_level_change: true,
};
const COLLAB_BUS_CHANNELS = [
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
] as const satisfies readonly BusChannel[];

function isWireAgentEvent(event: AgentSessionEvent): event is AgentSessionEvent & WireAgentEvent {
	return event.type in WIRE_AGENT_EVENT_TYPES;
}

function isWireSessionEntry(entry: StoredSessionEntry): entry is StoredSessionEntry & WireSessionEntry {
	return entry.type in WIRE_SESSION_ENTRY_TYPES;
}

/**
 * The nearest of entry `id` and its ancestors that guests receive ({@link isWireSessionEntry}); `id` itself when
 * the host holds no such entry. Null when the walk reaches the root, a `/clear` boundary (the host's context
 * starts after it, and guests never receive it), or the first repeat of a parent cycle, which a corrupt file can
 * hold and where the host's own walks stop too.
 */
function wireAncestorId(id: string | null, getEntry: (id: string) => StoredSessionEntry | undefined): string | null {
	let current = id;
	let seen: Set<string> | undefined;
	while (current !== null) {
		const entry = getEntry(current);
		if (!entry || isWireSessionEntry(entry)) return current;
		if (entry.type === "reset_boundary") return null;
		seen ??= new Set();
		if (seen.has(current)) return null;
		seen.add(current);
		current = entry.parentId;
	}
	return null;
}

/**
 * `entry` as guests receive it: its `parentId`, and its `activeLeafId` when that names an entry, is the nearest
 * ancestor guests receive. Guests receive no other entry (the `tool_execution_start` record before each tool
 * result, model usage, a mode change), so a link to one would name an entry no guest holds, and each walk of a
 * guest's parent links (the replica a guest resumes, the context it builds again after a compaction) would stop
 * there. The host holds the whole tree, so the link follows the host's own branch, also after a `/tree` move,
 * and is null past a `/clear` boundary, where the host's context starts ({@link wireAncestorId}).
 * Returns a copy when a link changes, else `entry` itself; never changes `entry`.
 */
function linkToWireAncestors<E extends StoredSessionEntry>(
	entry: E,
	getEntry: (id: string) => StoredSessionEntry | undefined,
): E {
	const parentId = wireAncestorId(entry.parentId, getEntry);
	if (typeof entry.activeLeafId !== "string") return parentId === entry.parentId ? entry : { ...entry, parentId };
	const activeLeafId = wireAncestorId(entry.activeLeafId, getEntry);
	if (parentId === entry.parentId && activeLeafId === entry.activeLeafId) return entry;
	return { ...entry, parentId, activeLeafId };
}

/**
 * The queue key one subagent's progress frames share: its agent id, which is unique where index and parent tool
 * call are not (eval `agent()` and workpool spawns all report index 0 with no parent call). Undefined for an
 * unkeyable payload, which then goes out unsuperseded.
 */
function progressKey(data: unknown): string | undefined {
	if (!isRecord(data) || !isRecord(data.progress) || typeof data.progress.id !== "string") return undefined;
	return `bus-progress:${data.progress.id}`;
}
const CONNECT_TIMEOUT_MS = 15_000;
/** Max bytes served per fetch-transcript reply (guest re-requests from `newSize`). */
export const TRANSCRIPT_READ_CAP = 4 * 1024 * 1024;
const TRANSCRIPT_ENTRY_TOO_LARGE_ERROR = `transcript entry exceeds transcript fetch cap (${TRANSCRIPT_READ_CAP} bytes)`;
/**
 * Soft byte cap per `snapshot-chunk` frame. The first MB of a snapshot takes
 * ~3s through the default relay, so a 512 KB chunk lands well under the
 * guest's 30 s per-chunk progress timeout; oversized single entries still
 * ship in a chunk of their own. Measured in UTF-8 bytes — the unit the relay
 * and the seal step care about — not UTF-16 code units (#11433).
 */
const SNAPSHOT_CHUNK_BYTES = 512 * 1024;
const MAX_PENDING_UI_REQUESTS = 64;
const RESYNC_MESSAGE = "the host discarded your backlog; rejoin to resync";
/**
 * Outcome of {@link CollabHost.requestGuestUi}. `answered` carries the guest's
 * response (an `undefined` value is a genuine guest cancel); `unavailable`
 * means delivery was refused or interrupted; neither is a guest cancel.
 * `legacy` means a form needs a per-field fallback for a legacy writer.
 */
export type CollabGuestUiResult =
	| { kind: "answered"; value: CollabUiResponseValue }
	| { kind: "unavailable" }
	| { kind: "legacy" };

interface PendingCollabUiRequest {
	reqId: number;
	kind: CollabUiRequest["kind"];
	frame: EncodedFrame;
	promise: Promise<CollabGuestUiResult>;
	settle(result: CollabGuestUiResult): void;
	responsePending?: boolean;
	retriesPending?: number;
	/** Peers that were handed this dialog and can still answer it. */
	recipients: Set<number>;
	holders: Set<number>;
	audience?: "legacy" | "form";
	signal?: AbortSignal;
	retainOnReconnect?: boolean;
	inputKind: CollabInputKind;
	validate?: (value: CollabUiResponseValue) => boolean;
	canDeliverForm?: () => boolean;
	formDeliveryChecked?: boolean;
}

/**
 * Identity a host publishes to the local registry. The controller that owns
 * hosting supplies a process-lifetime `instanceId` and bumps `generation` for
 * every room it starts; `access` caps what the registry hands out for this
 * room (the room itself always carries a write token for its own links).
 */
export interface CollabHostOptions {
	instanceId?: string;
	generation?: number;
	access?: CollabAccess;
	/**
	 * Whether guests may drive the session yet: prompts, interrupts, and agent
	 * commands are refused with an error frame while this returns false. Joins,
	 * transcript fetches, and dialog answers are always accepted, so a writer
	 * can still answer a question raised while the session is starting up.
	 * Defaults to always ready.
	 */
	guestActionsReady?: () => boolean;
	/**
	 * Called once when the relay ends the room for good after it opened —
	 * a non-retryable close or fatal socket failure (e.g. send backlog), not
	 * `stop()`. Teardown has already begun; the owner may start a successor.
	 */
	onEnded?: () => void;
}

/**
 * `start()` rejects with this when `stop()` deliberately ends the room while it
 * is still connecting (session switch, access upgrade, `/collab stop`,
 * shutdown), as opposed to a relay failure.
 */
export class CollabHostStoppedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CollabHostStoppedError";
	}
}

/**
 * `start()` rejects with this when the relay never opened the room: the first
 * connection closed or timed out. The room was never joinable or published, so
 * an owner may retry it without guests or the registry having seen it.
 */
export class CollabRelayUnavailableError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CollabRelayUnavailableError";
	}
}

export class CollabHost {
	#ctx: InteractiveModeContext;
	#socket: CollabSocket | null = null;
	#link = "";
	#webLink = "";
	#viewLink = "";
	#webViewLink = "";
	#writeToken: Uint8Array | null = null;
	#sessionId: string;
	#startedAt = 0;
	readonly #instanceId: string;
	readonly #generation: number;
	readonly #guestActionsReady: () => boolean;
	readonly #onEnded: (() => void) | undefined;
	readonly #access: CollabAccess;
	#relayConnected = false;
	#registryPublication: CollabHostPublication | null = null;
	/** Publication still being created; teardown awaits and withdraws it. */
	#pendingPublication: Promise<CollabHostPublication | null> | null = null;
	/** Set by the first teardown (explicit stop or fatal relay close); every later stop() awaits it. */
	#teardownDone: Promise<void> | null = null;
	/** Rejects the in-flight first-open wait when `stop()` overtakes `start()`. */
	#abortStart: ((reason: Error) => void) | null = null;
	#unsubscribe?: () => void;
	/**
	 * Guest identity and permission, keyed by relay peer id. Drives the
	 * participant list, notices, the status segment and the writable-peer fan-out.
	 * Deliverability is not its job: {@link CollabSocket.isServing} owns that, and
	 * the two disagree on purpose while a peer is connected but has not said hello
	 * yet, and after a shed, when the peer leaves the participant list but is
	 * still owed a resync error.
	 */
	#peers = new Map<number, { name: string; canWrite: boolean; capabilities: string[] }>();
	/**
	 * Never reset, including across a room recreation: ids must not be reissued, or
	 * a late `ui-response` carrying an old id would settle an unrelated new request.
	 * An old id that maps to nothing is harmless.
	 */
	#uiReqSeq = 0;
	#pendingUi = new Map<number, PendingCollabUiRequest>();
	#oversizeForms = new Map<AbortSignal, () => boolean>();
	#lastStateJson = "";
	#stateDebounce: Timer | null = null;
	/** An end edge was seen whose settled snapshot has not gone out yet; see `#scheduleStateBroadcast`. */
	#compactionEndSeen = false;
	#retryEndSeen = false;
	/** Shed peers whose resync notice the queue refused, retried until one is admitted. */
	#unnotified = new Set<number>();
	#resyncRetry: Timer | null = null;
	#streamingInterval: Timer | null = null;
	#agentsDebounce: Timer | null = null;
	#busUnsubscribers: (() => void)[] = [];
	#registryUnsubscribe?: () => void;
	/** Set the moment `stop()` begins; `#stopped` follows once teardown has run. */
	#stopping = false;
	/** The in-flight or finished `stop()`; concurrent callers share it. */
	#stopDone: Promise<void> | undefined;
	#stopped = false;
	/** Bumped on every `message_start`; keys a streaming message's superseding updates. */
	#messageSeq = 0;

	constructor(ctx: InteractiveModeContext, options: CollabHostOptions = {}) {
		this.#ctx = ctx;
		this.#instanceId = options.instanceId ?? randomBytes(8).toString("hex");
		this.#generation = options.generation ?? 1;
		this.#access = options.access ?? "control";
		this.#guestActionsReady = options.guestActionsReady ?? (() => true);
		this.#onEnded = options.onEnded;
		// The room mirrors the session that is active when it is created; the
		// frame guard and the registry snapshot compare against this from then on.
		this.#sessionId = ctx.sessionManager.getSessionId();
	}

	/** Registry identity shared by every room this process hosts. */
	get instanceId(): string {
		return this.#instanceId;
	}

	/** Registry generation of this room; a later room in the same process has a higher one. */
	get generation(): number {
		return this.#generation;
	}

	/** Highest access the registry hands out for this room. */
	get access(): CollabAccess {
		return this.#access;
	}

	/** Session this room mirrors; fixed at `start()`. */
	get sessionId(): string {
		return this.#sessionId;
	}

	get stopped(): boolean {
		return this.#stopped;
	}

	/**
	 * The room is ending or gone. Checked before any guest action or mirrored
	 * frame: `stop()` drains the goodbye and awaits registry withdrawal before
	 * the socket closes, and no guest prompt, abort, answer, or join may reach
	 * the session — nor may any frame reach guests — once it has begun. The
	 * controller treats an ending room as absent, so `/collab` starts a new
	 * room instead of re-printing one that is about to close.
	 */
	get ending(): boolean {
		return this.#stopping || this.#stopped;
	}

	/** True while a host-side question is retained for (or shown to) a writable guest. */
	get inputRequired(): boolean {
		return this.#pendingUi.size > 0;
	}

	#inputKind(): CollabHostSnapshot["inputKind"] {
		let kind: CollabInputKind | null = null;
		for (const { inputKind } of this.#pendingUi.values()) {
			if (inputKind === "approval") return inputKind;
			if (inputKind === "ask") kind = inputKind;
			else kind ??= inputKind;
		}
		return kind;
	}

	get relayConnected(): boolean {
		return this.#relayConnected;
	}

	get link(): string {
		return this.#link;
	}

	/** Browser deep link for the configured collab web UI. */
	get webLink(): string {
		return this.#webLink;
	}

	/** Read-only variant of {@link link}: bare room key, no write token. */
	get viewLink(): string {
		return this.#viewLink;
	}

	/** Read-only variant of {@link webLink}. */
	get webViewLink(): string {
		return this.#webViewLink;
	}

	get participants(): CollabParticipant[] {
		const list: CollabParticipant[] = [{ name: collabDisplayName(this.#ctx), role: "host" }];
		for (const peer of this.#peers.values()) {
			list.push({ name: peer.name, role: "guest", readOnly: peer.canWrite ? undefined : true });
		}
		return list;
	}

	/**
	 * Mirror a host-side question to writable guests. Requests are retained while
	 * connecting. A form returns `legacy` when only legacy writers are available.
	 * Before the first form delivery, `canDeliverForm` can refuse delivery. A form's
	 * non-cancel response must pass `validate`, when supplied.
	 * Set `retainOnReconnect` only for a request backed by a local dialog whose
	 * lifetime still owns the signal: authenticated writers can then resume it
	 * after a transport reconnect. Stop and session replacement always discard it.
	 * All current production callers opt in. The false default is a safeguard for
	 * future guest-only callers without a local dialog to own cancellation: their
	 * waits settle as unavailable when the relay recreates the room.
	 *
	 * Refused, and the room ended, once the active session is no longer the
	 * one this room mirrors: `/resume` runs the new session's `session_switch`
	 * hooks before the session-change callbacks fire, so a dialog raised there
	 * must stay local rather than reach the previous session's guests.
	 */
	requestGuestUi(
		request: CollabUiRequestDraft,
		signal?: AbortSignal,
		options?: {
			retainOnReconnect?: boolean;
			ask?: boolean;
			validate?: (value: CollabUiResponseValue) => boolean;
			canDeliverForm?: () => boolean;
			audience?: "legacy" | "form";
		},
	): Promise<CollabGuestUiResult> | null {
		if (!this.#guestTrafficAllowed() || signal?.aborted || this.#pendingUi.size >= MAX_PENDING_UI_REQUESTS)
			return null;
		if (request.kind === "form" && !options?.audience && !this.#hasFormPeers() && this.#hasWritablePeers())
			return Promise.resolve({ kind: "legacy" });
		const formDeliveryChecked = request.kind === "form" && this.#hasFormPeers();
		if (formDeliveryChecked && options?.canDeliverForm && !options.canDeliverForm())
			return Promise.resolve({ kind: "unavailable" });
		const reqId = ++this.#uiReqSeq;
		const fullRequest: CollabUiRequest = { ...request, reqId };
		// Never send or retain a truncated approval. Measure the actual JSON (including
		// escaping and options); an already oversized title needn't be serialized at all.
		const frame =
			request.title.length <= MAX_REPLICATED_PAYLOAD_BYTES
				? encodeFrame({ t: "ui-request", request: fullRequest })
				: undefined;
		if (!frame || Buffer.byteLength(frame) > MAX_REPLICATED_PAYLOAD_BYTES) {
			if (request.kind === "form" && options?.canDeliverForm && !formDeliveryChecked && signal) {
				this.#oversizeForms.set(signal, options.canDeliverForm);
				signal.addEventListener("abort", () => this.#oversizeForms.delete(signal), { once: true });
			}
			this.#ctx.session.emitNotice("warning", "Prompt too large to share; answer on the host terminal.", "collab");
			return null;
		}
		const { promise, resolve } = Promise.withResolvers<CollabGuestUiResult>();
		const recipients = new Set<number>();
		const holders = new Set<number>();
		let settled = false;
		const settle = (result: CollabGuestUiResult): void => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			this.#pendingUi.delete(reqId);
			this.#endUiRequest(reqId, holders);
			resolve(result);
		};
		const onAbort = (): void => settle({ kind: "unavailable" });
		signal?.addEventListener("abort", onAbort, { once: true });
		// The queue can refuse a targeted frame and the caller has no timeout, so track
		// who actually holds the dialog. With no writer connected yet, the ask waits for
		// the first one to join; writers that all refused it can never answer.
		const hadWritable = this.#hasEligiblePeers(options?.audience ?? (request.kind === "form" ? "form" : undefined));
		for (const peerId of this.#sendWritablePeers(frame, undefined, options?.audience, request.kind === "form")) {
			recipients.add(peerId);
			holders.add(peerId);
		}
		this.#pendingUi.set(reqId, {
			reqId,
			kind: request.kind,
			frame,
			promise,
			recipients,
			holders,
			audience: options?.audience,
			signal,
			retainOnReconnect: options?.retainOnReconnect,
			inputKind: request.kind === "select" && request.approval ? "approval" : options?.ask ? "ask" : "dialog",
			settle,
			validate: options?.validate,
			canDeliverForm: options?.canDeliverForm,
			formDeliveryChecked,
		});
		if (hadWritable && recipients.size === 0) settle({ kind: "unavailable" });
		return promise;
	}

	/** Allow form-capable writers to take an existing legacy field request. */
	allowFormPeersForFields(signal: AbortSignal): void {
		if (signal.aborted) return;
		for (const pending of this.#pendingUi.values()) {
			if (pending.signal !== signal || pending.audience !== "legacy") continue;
			pending.audience = undefined;
			if (pending.responsePending) continue;
			for (const peer of this.#sendWritablePeers(pending.frame, pending.recipients)) {
				pending.recipients.add(peer);
				pending.holders.add(peer);
			}
			if (pending.recipients.size === 0 && this.#hasWritablePeers()) pending.settle({ kind: "unavailable" });
		}
	}

	#hasWritablePeers(): boolean {
		for (const peer of this.#peers.values()) {
			if (peer.canWrite) return true;
		}
		return false;
	}

	#hasFormPeers(): boolean {
		for (const peer of this.#peers.values()) {
			if (peer.canWrite && peer.capabilities.includes("form-v2")) return true;
		}
		return false;
	}

	#hasEligiblePeers(audience?: "legacy" | "form"): boolean {
		for (const peer of this.#peers.values()) {
			if (peer.canWrite && (!audience || peer.capabilities.includes("form-v2") === (audience === "form")))
				return true;
		}
		return false;
	}

	/** @returns the writable peers outside {@link skip} the frame was admitted for. */
	#sendWritablePeers(frame: CollabFrame | EncodedFrame, skip?: ReadonlySet<number>, audience?: "legacy" | "form", form = false): number[] {
		const socket = this.#socket;
		if (!socket || this.#sendSuppressed(frame)) return [];
		const admitted: number[] = [];
		for (const [peerId, peer] of this.#peers) {
			if (!peer.canWrite || skip?.has(peerId)) continue;
			if (audience && peer.capabilities.includes("form-v2") !== (audience === "form")) continue;
			if (form && !peer.capabilities.includes("form-v2")) continue;
			if (socket.send(frame, peerId)) admitted.push(peerId);
		}
		return admitted;
	}

	/**
	 * Dismiss a settled ask on every holder. A holder the queue refused for capacity
	 * alone would keep the dialog open with nothing left to close it, so the end falls
	 * back to a broadcast, which replica-bearing admission delivers or ends the room
	 * over. Guests ignore an end for a request they never held. A holder that left or
	 * was shed needs none: its rejoin clears every presentation.
	 */
	#endUiRequest(reqId: number, recipients: ReadonlySet<number>): void {
		const frame: CollabFrame = { t: "ui-request-end", reqId };
		const socket = this.#socket;
		if (!socket || this.#sendSuppressed(frame)) return;
		for (const peerId of recipients) {
			if (!this.#peers.get(peerId)?.canWrite || socket.send(frame, peerId) || !socket.isAdmitting(peerId)) continue;
			this.#broadcast(frame);
			return;
		}
	}

	/**
	 * Drop {@link peer} from every outstanding ask once it can no longer answer
	 * (departure, shed, or demotion). An ask left with no holder follows the posting
	 * rule in {@link requestGuestUi}: writers still present refused it, so it settles;
	 * with none, it waits for the next writer, which a shed guest's rejoin is. An
	 * answer awaiting a session transition owns the outcome instead.
	 */
	#dropAskRecipient(peer: number, formOnly = false): void {
		const writersRemain = this.#hasWritablePeers();
		const formWritersRemain = this.#hasFormPeers();
		for (const pending of this.#pendingUi.values()) {
			if (formOnly && pending.kind !== "form") continue;
			pending.holders.delete(peer);
			if (!pending.recipients.delete(peer) || pending.recipients.size > 0) continue;
			if (pending.responsePending || pending.retriesPending) continue;
			if (pending.kind === "form" && !pending.audience && !formWritersRemain && writersRemain)
				pending.settle({ kind: "legacy" });
			else if (this.#hasEligiblePeers(pending.audience ?? (pending.kind === "form" ? "form" : undefined)))
				pending.settle({ kind: "unavailable" });
		}
	}

	async start(relayUrl: string, webUrl = ""): Promise<void> {
		if (this.ending) throw new CollabHostStoppedError("collab host already stopped");
		const rawKey = generateRoomKey();
		const writeToken = generateWriteToken();
		const roomId = generateRoomId();
		this.#writeToken = writeToken;
		this.#link = formatCollabLink(relayUrl, roomId, rawKey, writeToken);
		this.#webLink = formatCollabWebLink(relayUrl, roomId, rawKey, writeToken, webUrl);
		this.#viewLink = formatCollabLink(relayUrl, roomId, rawKey);
		this.#webViewLink = formatCollabWebLink(relayUrl, roomId, rawKey, undefined, webUrl);
		const parsed = parseCollabLink(this.#link);
		if ("error" in parsed) throw new Error(parsed.error);
		const firstOpen = Promise.withResolvers<void>();
		// stop() may reject this before start() reaches its await (during key
		// import); mark the rejection handled so it can only surface at the await.
		firstOpen.promise.catch(() => {});
		this.#abortStart = firstOpen.reject;
		const key = await importRoomKey(rawKey);
		if (this.ending) throw new CollabHostStoppedError("collab host stopped before connecting");

		const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "host", key });
		this.#socket = socket;

		const relayStatus = { key: "collab-relay" };
		let opened = false;
		socket.onOpen = () => {
			this.#relayConnected = true;
			if (opened) {
				if (!this.ending) this.#ctx.showStatus("Collab relay reconnected", relayStatus);
			} else {
				opened = true;
				firstOpen.resolve();
			}
		};
		socket.onRoomRecreated = () => this.#handleRoomRecreated();
		socket.onPeerOverload = peer => this.#handlePeerOverload(peer);
		socket.onFrame = (frame, fromPeer) => this.#handleFrame(frame, fromPeer);
		socket.onControl = msg => {
			if (msg.t === "peer-left") this.#handlePeerLeft(msg.peer);
		};
		socket.onClose = (reason, willReconnect) => {
			this.#relayConnected = false;
			if (this.#stopping || this.#stopped) return;
			if (!opened) {
				// A close the socket would retry (unreachable relay, dropped handshake)
				// means the relay is unavailable; a fatal one means it refused the room.
				firstOpen.reject(willReconnect ? new CollabRelayUnavailableError(reason) : new Error(reason));
				return;
			}
			if (willReconnect) {
				this.#ctx.showStatus(`Collab relay connection lost (${reason}), reconnecting…`, relayStatus);
			} else {
				void this.#teardown();
				this.#ctx.session.emitNotice("warning", `Collab ended: ${reason}`, "collab");
				this.#onEnded?.();
			}
		};
		socket.connect();

		const timeout = setTimeout(
			() => firstOpen.reject(new CollabRelayUnavailableError("timed out connecting to relay")),
			CONNECT_TIMEOUT_MS,
		);
		try {
			await firstOpen.promise;
		} catch (err) {
			this.#stopped = true;
			socket.close();
			this.#socket = null;
			// A question retained while connecting has no room to reach anymore.
			for (const pending of this.#pendingUi.values()) pending.settle({ kind: "unavailable" });
			this.#pendingUi.clear();
			throw err;
		} finally {
			clearTimeout(timeout);
			this.#abortStart = null;
		}

		this.#startedAt = Date.now();
		// Subscribe as soon as the relay is open. A guest can join as soon as the
		// link is visible (auto-start installs the room before this resolves).
		// Frames are mirrored only while #broadcastAllowed() holds (at least one
		// peer); a joining guest's welcome snapshot covers everything before that.
		// The local registry work below is independent of this.
		this.#unsubscribe = this.#ctx.session.subscribe(event => {
			// Guests speak the per-loop `agent_end` wire shape (see loop-end-wire.ts).
			const wireEvent = toWireEvent(event);
			if (isWireAgentEvent(wireEvent)) this.#broadcastEvent(wireEvent);
			this.#onEventForState(event);
			// `retry_fallback_applied` is not a wire event, so a guest never sees the warning the host terminal draws for
			// it. Guests get the same text as a source-less notice, which they draw as the host does. It goes to guests
			// only: `session.emitNotice` would make the host terminal draw the warning a second time.
			if (event.type === "retry_fallback_applied" && this.#broadcastAllowed()) {
				this.#broadcastEvent({ type: "notice", level: "warning", message: describeFallbackApplied(event) });
			}
		});
		// Subagent frames publish on the session tree's observability bus at
		// any spawn depth; mirroring from it is what lets nested agents reach
		// guests at all. Embedders on the previous constructor signature only
		// wire a session bus — fall back to it so depth-1 frames keep flowing.
		const observabilityBus = this.#ctx.subagentEventBus ?? this.#ctx.eventBus;
		if (observabilityBus) {
			for (const channel of COLLAB_BUS_CHANNELS) {
				this.#busUnsubscribers.push(
					observabilityBus.on(channel, data => {
						if (!this.#broadcastAllowed()) return;
						// A progress frame is the subagent's whole progress so far, so a newer one
						// supersedes any still queued for the same subagent (as message_update does):
						// a busy host's subagents can't fill the queue behind a slow welcome.
						const key = channel === TASK_SUBAGENT_PROGRESS_CHANNEL ? progressKey(data) : undefined;
						if (key) this.#socket?.sendLatest(key, { t: "bus", channel, data });
						else this.#send({ t: "bus", channel, data });
					}),
				);
			}
		}
		this.#registryUnsubscribe = AgentRegistry.global().onChange(() => this.#scheduleAgentsBroadcast());
		this.#ctx.sessionManager.onEntryAppended = entry => {
			if (isWireSessionEntry(entry) && this.#broadcastAllowed()) {
				const bounded = serializeReplicatedEntry(
					linkToWireAncestors(entry, id => this.#ctx.sessionManager.getEntry(id)),
				);
				const shrunk = bounded.value;
				if (shrunk.type === "custom_message" && shrunk.customType === COLLAB_ENTRY_OMITTED_CUSTOM_TYPE) {
					// The live path also emits a guest-visible notice: guests only
					// apply `message` entries to their agent context, so without
					// this the substitution would be silently invisible there
					// (PR #11999 review). Notices never enter agent state.
					this.#send({ t: "event", event: oversizedEntryNotice(entry.type) });
				}
				this.#socket?.send(encodeEntryFrame(bounded.json));
			}
			// Model/thinking/title changes land as entries while idle; refresh
			// guest state promptly (debounce + JSON diff dedupe).
			this.#scheduleStateBroadcast();
		};
		this.#updateStatusSegment();

		// Publish to the local host registry only after the relay connection
		// succeeded. Publication failure warns but never breaks hosting (#6099).
		// The in-flight task is tracked so a stop() that overtakes it withdraws
		// the result before resolving: a successor room reuses this endpoint.
		const publishing = publishCollabHost(this.#registrySource(), { instanceId: this.#instanceId }).then(
			publication => publication,
			err => {
				logger.warn("Collab host registry publication failed", { error: String(err) });
				this.#ctx.showStatus("Collab host discovery unavailable (omp collab list will not show this session)", {
					dim: true,
				});
				return null;
			},
		);
		this.#pendingPublication = publishing;
		const publication = await publishing;
		this.#pendingPublication = null;
		if (this.ending) {
			// stop() began, or the relay closed fatally, while publication was in
			// flight: withdraw it here too (close is idempotent) and refuse to
			// finish startup instead of installing a dead host that stays discoverable.
			if (publication) {
				await publication
					.close()
					.catch(err => logger.warn("Collab host registry withdrawal failed", { error: String(err) }));
			}
			if (this.#stopping) throw new CollabHostStoppedError("collab host stopped during startup");
			throw new Error("relay connection closed during startup");
		}
		this.#registryPublication = publication;
	}

	/**
	 * Broadcast a goodbye, detach all taps, withdraw the registry entry, and
	 * close the socket. Resolves once the room is fully gone — including a
	 * teardown the room started on its own after a fatal relay close — so a
	 * successor can safely reuse this instance's registry endpoint.
	 */
	async stop(reason: string): Promise<void> {
		if (this.#teardownDone) return this.#teardownDone;
		if (this.#stopped) return;
		this.#stopDone ??= this.#runStop(reason);
		return this.#stopDone;
	}

	async #runStop(reason: string): Promise<void> {
		this.#stopping = true;
		// Leave the public slot at once: `/collab` must not re-print, and `/join`
		// must not see as hosting, a room that already refuses frames.
		if (this.#ctx.collabHost === this) this.#ctx.collabHost = undefined;
		this.#abortStart?.(new CollabHostStoppedError(`collab host stopped: ${reason}`));
		const socket = this.#socket;
		if (socket) {
			// Revocation drops queued application data; only the goodbye may drain.
			socket.discardPendingSends();
			// Sealing is asynchronous; without the flush the goodbye would still be
			// in the send chain when #teardown closes the socket and drops it.
			socket.send({ t: "bye", reason });
			await socket.flush();
		}
		await this.#teardown();
	}

	#teardown(): Promise<void> {
		this.#teardownDone ??= this.#runTeardown();
		return this.#teardownDone;
	}

	async #runTeardown(): Promise<void> {
		if (this.#stopped) return;
		this.#stopped = true;
		// A room that ended on its own (fatal relay close) reaches here without
		// `#runStop`: leave the public slot before the first await as well.
		if (this.#ctx.collabHost === this) this.#ctx.collabHost = undefined;
		const publication = this.#registryPublication;
		this.#registryPublication = null;
		if (publication) {
			// close() removes discovery metadata synchronously before awaiting the
			// server shutdown, so a stopped room disappears from lists immediately;
			// awaiting it lets a successor room reuse the same instance endpoint.
			await publication
				.close()
				.catch(err => logger.warn("Collab host registry withdrawal failed", { error: String(err) }));
		}
		this.#ctx.sessionManager.onEntryAppended = undefined;
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		for (const unsubscribe of this.#busUnsubscribers) unsubscribe();
		this.#busUnsubscribers = [];
		this.#registryUnsubscribe?.();
		this.#registryUnsubscribe = undefined;
		clearTimeout(this.#stateDebounce ?? undefined);
		this.#stateDebounce = null;
		this.#compactionEndSeen = false;
		this.#retryEndSeen = false;
		this.#unnotified.clear();
		clearTimeout(this.#resyncRetry ?? undefined);
		this.#resyncRetry = null;
		clearTimeout(this.#agentsDebounce ?? undefined);
		this.#agentsDebounce = null;
		clearInterval(this.#streamingInterval ?? undefined);
		this.#streamingInterval = null;
		for (const pending of this.#pendingUi.values()) pending.settle({ kind: "unavailable" });
		this.#pendingUi.clear();
		this.#peers.clear();
		this.#socket?.close();
		this.#socket = null;
		this.#ctx.statusLine.setCollabStatus(null);
		// A publication still being created when the room ended is withdrawn
		// before stop() resolves: a successor room reuses this instance
		// endpoint, and this room's late cleanup must never unlink the winner.
		const pending = this.#pendingPublication;
		this.#pendingPublication = null;
		const late = pending ? await pending : null;
		if (late) {
			await late.close().catch(err => logger.warn("Collab host registry withdrawal failed", { error: String(err) }));
		}
	}

	/**
	 * The session this room mirrors is still the active one. Every path that
	 * reads or mutates session state on a guest's behalf (broadcasts, joins,
	 * prompts, registry queries) checks this first and refuses on a mismatch:
	 * the room mirrors nothing, welcomes nobody, and is absent from discovery
	 * while another session is active. It is suspended rather than ended
	 * because `switchSession()` adopts the target id before it commits and a
	 * failed switch restores the previous id without notifying anyone; only
	 * the committed change, delivered to the controller through the
	 * session-change callback, stops the room. A rolled-back switch simply
	 * finds the room current again.
	 */
	#sessionStillCurrent(): boolean {
		return this.#ctx.sessionManager.getSessionId() === this.#sessionId;
	}

	/** Live metadata and capability lookups served over the registry IPC. */
	#registrySource(): CollabHostRegistrySource {
		return {
			snapshot: () => this.#registrySnapshot(),
			link: access => (access === "view" ? this.#webViewLink : this.#webLink),
		};
	}

	/**
	 * Non-capability snapshot; URLs are only ever returned by `link`. A host
	 * that is ending, or whose session is not the active one, answers
	 * `snapshot_unavailable` to every registry op (the link op reads the
	 * snapshot first), so a listing omits it — without pruning — and no link
	 * is handed out for a room that already refuses joins.
	 */
	#registrySnapshot(): CollabHostSnapshot {
		if (!this.#guestTrafficAllowed()) throw new Error("collab room unavailable");
		if (this.#ctx.session.isSessionTransitioning) throw new Error("session transition in progress");
		const model = this.#ctx.session.model;
		return {
			instanceId: this.#instanceId,
			generation: this.#generation,
			pid: process.pid,
			sessionId: this.#sessionId,
			sessionName: this.#ctx.session.sessionName ?? null,
			cwd: this.#ctx.sessionManager.getCwd(),
			model: model ? { provider: model.provider, id: model.id } : null,
			startedAt: this.#startedAt,
			participants: this.participants.length,
			relayConnected: this.#relayConnected,
			inputRequired: this.inputRequired,
			inputKind: this.#inputKind(),
			// Same source as the guest footer's `isStreaming`, read at query time:
			// true for the whole turn, including tool execution, and false once
			// the agent ends — so a poller sees the session stop while the room
			// is still published.
			busy: this.#ctx.session.isStreaming,
			access: this.#access,
		};
	}

	/** Shared liveness and session-identity gate for guest traffic and deferred actions. */
	#guestTrafficAllowed(): boolean {
		return !this.ending && this.#sessionStillCurrent();
	}

	/**
	 * Outbound path for frame objects; stop() deliberately bypasses it for the
	 * final goodbye. Pre-serialized broadcasts gate on {@link #broadcastAllowed},
	 * which applies the same liveness/session checks.
	 */
	#send(frame: CollabFrame, toPeer = 0): void {
		// Ending an existing dialog contains only its old-room request ID, never
		// current-session data. Do not strand guests if it settles during a
		// provisional /resume that later rolls back. All other traffic stays gated.
		if (this.#sendSuppressed(frame)) return;
		this.#socket?.send(frame, toPeer);
	}

	#sendSuppressed(frame: CollabFrame | EncodedFrame): boolean {
		return (
			this.ending || (!this.#sessionStillCurrent() && (typeof frame === "string" || frame.t !== "ui-request-end"))
		);
	}

	/**
	 * @param advisory the frame carries no replica state, so the queue drops it under
	 * pressure instead of shedding a peer.
	 * @returns whether the queue admitted the frame.
	 */
	#broadcast(frame: CollabFrame, advisory = false): boolean {
		if (this.#stopped || !this.#socket || this.#sendSuppressed(frame)) return false;
		return advisory ? this.#socket.broadcastAdvisory(frame) : this.#socket.send(frame);
	}

	/**
	 * Whether a mirrored broadcast has anyone to reach. Checked before any
	 * bound/serialize/seal work: an auto-started room usually has no guest, and
	 * the relay would discard the frame anyway. Nothing is lost by skipping it —
	 * guests ignore traffic until their welcome, which carries fresh state,
	 * agents, and the full snapshot.
	 */
	#broadcastAllowed(): boolean {
		return this.#peers.size > 0 && this.#guestTrafficAllowed();
	}

	/** Broadcast one session event, bounded and serialized exactly once. */
	#broadcastEvent(event: AgentSessionEvent): void {
		if (event.type === "message_start") this.#messageSeq++;
		if (!this.#broadcastAllowed()) return;
		const frame = encodeEventFrame(serializeReplicatedEvent(event).json);
		// Each update carries the whole message so far, so a newer one supersedes
		// any still queued for the same message (#16956). Keyed per message so the
		// last update of one message is never superseded by the next one's.
		const socket = this.#socket;
		if (event.type === "notice") socket?.broadcastAdvisory(frame);
		else if (event.type === "message_update") socket?.sendLatest(`message_update:${this.#messageSeq}`, frame);
		else socket?.send(frame);
	}

	#handleFrame(frame: CollabFrame, fromPeer: number): void {
		// Controls are dispatched synchronously while frames finish decrypting, so
		// a hello can land after its sender's `peer-left`. The socket settled the
		// peer's lifetime at reception; re-read it here rather than acting on a
		// sender that is already gone and registering a ghost participant.
		if (!this.#socket?.isServing(fromPeer)) {
			logger.debug("collab host ignoring frame from a peer it no longer serves", { type: frame.t, fromPeer });
			return;
		}
		// Served by the relay but not registered here: shed, or its welcome was
		// refused. Its frames would otherwise be judged as a read-only peer's.
		if (frame.t !== "hello" && !this.#peers.has(fromPeer)) {
			this.#sendResync(fromPeer);
			return;
		}
		// An old-room answer may wait for rollback, but cannot settle against
		// another session. The response handler owns that bounded deferral.
		if (frame.t === "ui-response") {
			this.#handleUiResponse(frame.reqId, frame.value, fromPeer);
			return;
		}
		// Inbound frames act on the mirrored session (join snapshots, prompts,
		// aborts, agent control); none may reach a session this room never
		// shared, or one whose room is already ending.
		if (!this.#guestTrafficAllowed()) return;
		switch (frame.t) {
			case "hello":
				this.#handleHello(frame.name, frame.proto, frame.writeToken, frame.capabilities, fromPeer);
				break;
			case "prompt":
				if (this.#rejectWhileStarting("prompting", fromPeer)) break;
				this.#handlePrompt(frame.text, frame.images, frame.followUp === true, fromPeer);
				break;
			case "abort":
				if (this.#rejectWhileStarting("interrupting", fromPeer)) break;
				this.#handleAbort(fromPeer);
				break;
			case "resume":
				if (this.#rejectWhileStarting("resuming", fromPeer)) break;
				this.#handleResume(fromPeer);
				break;
			case "deliver-queue":
				if (this.#rejectWhileStarting("interrupting", fromPeer)) break;
				this.#handleDeliverQueue(fromPeer);
				break;
			case "agent-cmd":
				if (this.#rejectWhileStarting("agent control", fromPeer)) break;
				this.#handleAgentCmd(frame.cmd, frame.agentId, frame.text, fromPeer);
				break;
			case "fetch-transcript":
				void this.#handleFetchTranscript(
					frame.reqId,
					frame.agentId,
					frame.fromByte,
					frame.atRecordStart === true,
					frame.file,
					fromPeer,
				);
				break;
			default:
				logger.debug("collab host ignoring unexpected frame", { type: frame.t, fromPeer });
		}
	}

	/** Timing-safe write-token check; peers without a valid token are read-only. */
	#verifyWriteToken(token: string | undefined): boolean {
		const expected = this.#writeToken;
		if (!expected || !token) return false;
		const bytes = Buffer.from(token, "base64url");
		return bytes.byteLength === expected.byteLength && timingSafeEqual(bytes, expected);
	}

	/** Reject a mutating frame from a read-only peer with a targeted error. */
	#rejectReadOnly(action: string, fromPeer: number): void {
		this.#send({ t: "error", message: `${action} is disabled on a read-only link` }, fromPeer);
	}

	/**
	 * Guests must not drive the session while it is still starting up (an
	 * auto-started room is live before the session's startup hooks finish):
	 * refuse with a targeted error instead of running an agent turn beside them.
	 */
	#rejectWhileStarting(action: string, fromPeer: number): boolean {
		if (this.#guestActionsReady()) return false;
		const ready = this.#ctx.session.isSessionTransitioning
			? "the session transition completes"
			: "the host finishes starting up";
		this.#send({ t: "error", message: `${action} is unavailable until ${ready}` }, fromPeer);
		return true;
	}

	#handleHello(
		name: string,
		proto: number,
		writeToken: string | undefined,
		capabilities: string[] | undefined,
		fromPeer: number,
	): void {
		if (this.#ctx.session.isSessionTransitioning) {
			this.#send({ t: "error", message: "Session transition in progress; join again when it completes" }, fromPeer);
			return;
		}
		if (proto !== COLLAB_PROTO) {
			this.#send(
				{ t: "error", message: `protocol mismatch: host speaks v${COLLAB_PROTO}, guest sent v${proto}` },
				fromPeer,
			);
			return;
		}
		const cleanName = name.trim().slice(0, 64) || `guest-${fromPeer}`;
		const canWrite = this.#verifyWriteToken(writeToken);
		const firstPeer = this.#peers.size === 0;
		const registered = this.#peers.get(fromPeer);
		const peerCapabilities = Array.isArray(capabilities)
			? capabilities.filter(value => typeof value === "string")
			: [];
		this.#peers.set(fromPeer, { name: cleanName, canWrite, capabilities: peerCapabilities });
		if (canWrite && peerCapabilities.includes("form-v2")) {
			for (const [signal, notify] of this.#oversizeForms) {
				this.#oversizeForms.delete(signal);
				notify();
			}
		}

		const socket = this.#socket;
		if (!socket) return;
		// Serialize the snapshot synchronously: live traffic queued after this
		// cannot overtake it, and host rewrites of an entry in place cannot leak
		// into it later, so the live entries are read without a defensive deep
		// copy. Chunk frames are assembled from these strings only as the
		// transport drains.
		const snapshot = this.#ctx.sessionManager.snapshotForReplication();
		const snapshotEntries = this.#serializeSnapshotEntries(
			snapshot.entries
				.filter(isWireSessionEntry)
				.map(entry => linkToWireAncestors(entry, id => this.#ctx.sessionManager.getEntry(id))),
		);
		const state = this.#buildState();
		const welcome = encodeFrame({
			t: "welcome",
			proto: COLLAB_PROTO,
			header: snapshot.header,
			state,
			agents: this.#snapshotAgents(),
			entryCount: snapshotEntries.json.length,
			readOnly: canWrite ? undefined : true,
		});
		// Welcome, chunks and replayed asks are one queue entry: up to
		// MAX_PENDING_UI_REQUESTS asks would exceed the peer's share on their own.
		const replayed: PendingCollabUiRequest[] = [];
		if (canWrite) {
			for (const pending of this.#pendingUi.values()) {
				if (pending.responsePending) continue;
				if (pending.audience && peerCapabilities.includes("form-v2") !== (pending.audience === "form")) continue;
				if (pending.kind === "form") {
					if (!peerCapabilities.includes("form-v2")) continue;
					if (!pending.formDeliveryChecked && pending.canDeliverForm && !pending.canDeliverForm()) {
						pending.settle({ kind: "unavailable" });
						continue;
					}
				}
				replayed.push(pending);
			}
		}
		const asks = replayed.map(pending => pending.frame);
		let retainedBytes = Buffer.byteLength(welcome);
		for (const bytes of snapshotEntries.bytes) retainedBytes += bytes;
		for (const ask of asks) retainedBytes += Buffer.byteLength(ask);
		if (!socket.sendBatch(this.#welcomeBatch(welcome, snapshotEntries, asks), fromPeer, retainedBytes)) {
			// The guest applies nothing before a welcome, so record nothing for it either.
			if (registered) this.#peers.set(fromPeer, registered);
			else this.#peers.delete(fromPeer);
			logger.debug("collab: welcome batch was not admitted; leaving the peer unregistered", { fromPeer });
			return;
		}
		// State broadcasts pause while no guest is joined, so the dedupe baseline
		// may predate this welcome; with no other peer to keep current, the welcome
		// becomes the baseline.
		if (firstPeer) this.#lastStateJson = JSON.stringify(state);
		if (canWrite) {
			for (const pending of replayed) {
				pending.recipients.add(fromPeer);
				pending.holders.add(fromPeer);
				if (pending.kind === "form") pending.formDeliveryChecked = true;
			}
			for (const pending of this.#pendingUi.values()) {
				if (!pending.audience || peerCapabilities.includes("form-v2") === (pending.audience === "form")) continue;
				pending.holders.delete(fromPeer);
				if (
					!pending.recipients.delete(fromPeer) ||
					pending.recipients.size ||
					pending.responsePending ||
					pending.retriesPending
				)
					continue;
				if (this.#hasEligiblePeers(pending.audience)) pending.settle({ kind: "unavailable" });
			}
			if (!peerCapabilities.includes("form-v2")) {
				this.#dropAskRecipient(fromPeer, true);
				if (!this.#hasFormPeers()) {
					for (const pending of this.#pendingUi.values()) {
						if (
							pending.kind === "form" &&
							!pending.audience &&
							!pending.retriesPending &&
							pending.recipients.size === 0 &&
							!pending.responsePending
						)
							pending.settle({ kind: "legacy" });
					}
				}
			}
		} else {
			// A hello without the write token demotes the peer; it can no longer answer.
			this.#dropAskRecipient(fromPeer);
		}
		this.#ctx.session.emitNotice(
			"info",
			`${cleanName} joined the collab session${canWrite ? "" : " (read-only)"}`,
			"collab",
		);
		this.#updateStatusSegment();
		this.#scheduleStateBroadcast();
	}

	/**
	 * Serialize every snapshot entry exactly once, bounded under
	 * {@link MAX_REPLICATED_PAYLOAD_BYTES}. Only an entry that throws or exceeds
	 * the ceiling pays for {@link serializeReplicatedEntry}'s shrink passes, so a
	 * single oversized tool-result entry cannot ship as an oversized chunk that
	 * trips the relay's per-frame `maxPayloadLength` (issue #3739), and an entry
	 * that cannot be shrunk at all ships as a bounded placeholder instead of
	 * stranding the guest without a terminator (issue #11433).
	 *
	 * When the snapshot exceeds {@link WELCOME_IMAGE_STRIP_THRESHOLD} — or holds
	 * an entry that does not serialize as-is (a non-JSON leaf such as `BigInt`,
	 * a throwing `toJSON`, nesting past the engine limit) — images are stripped
	 * from private copies of the message entries first, so the chunker falls
	 * back to clipping or placeholders only for what is still too large.
	 */
	#serializeSnapshotEntries(entries: ReplicatedEntry[]): { json: string[]; bytes: number[] } {
		const raw: (string | null)[] = [];
		const bytes: number[] = [];
		let total = 0;
		let unserializable = false;
		for (const entry of entries) {
			let json: string | null = null;
			let entryBytes = 0;
			try {
				// `byteLength` throws on the `undefined` a top-level `toJSON` may yield.
				const text = JSON.stringify(entry);
				entryBytes = Buffer.byteLength(text, "utf8");
				json = text;
			} catch {
				unserializable = true;
			}
			raw.push(json);
			bytes.push(entryBytes);
			total += entryBytes;
		}
		const stripImages = unserializable || total > WELCOME_IMAGE_STRIP_THRESHOLD;
		let stripped = 0;
		const json: string[] = [];
		for (const [i, entry] of entries.entries()) {
			let text = raw[i] ?? null;
			let source = entry;
			// `"image` covers every image carrier the stripper handles: `image`
			// content blocks, `images` arrays, and file-mention `image` fields.
			if (stripImages && entry.type === "message" && (text === null || text.includes('"image'))) {
				// The JSON round-trip is exactly what a guest would receive; an entry
				// that does not serialize goes through the depth-bounded walk instead.
				const copy: ReplicatedEntry = text === null ? copyForReplication(entry) : JSON.parse(text);
				const removed = copy.type === "message" ? stripImagesFromMessage(copy.message) : 0;
				if (removed > 0) {
					stripped += removed;
					source = copy;
					text = null;
				}
			}
			if (text === null || (bytes[i] ?? 0) > MAX_REPLICATED_PAYLOAD_BYTES) {
				// Never throws, and always returns a bounded payload: a throw here
				// would end the train without its `final: true` terminator, and the
				// guest would time out its join while the host lists it as joined.
				text = serializeReplicatedEntry(source).json;
				bytes[i] = Buffer.byteLength(text, "utf8");
			}
			json.push(text);
		}
		if (stripImages) logger.info("collab welcome exceeded size threshold; stripped images", { stripped });
		return { json, bytes };
	}

	/** The welcome, its snapshot chunks, then the replayed asks, as one lazily drained batch. */
	*#welcomeBatch(
		welcome: EncodedFrame,
		entries: { json: string[]; bytes: number[] },
		asks: readonly EncodedFrame[],
	): Generator<EncodedFrame> {
		yield welcome;
		yield* this.#snapshotChunks(entries.json, entries.bytes);
		yield* asks;
	}

	/**
	 * Slice pre-serialized entries into byte-bounded `snapshot-chunk` frames.
	 * Every batch carries at least one entry, and the last batch is tagged
	 * `final: true` so the guest can finalize the replica. An empty snapshot
	 * still emits one `final` chunk so the guest never blocks on a missing
	 * terminator. Each batch's strings are released once its frame is built.
	 */
	*#snapshotChunks(entries: string[], bytes: number[]): Generator<EncodedFrame> {
		if (entries.length === 0) {
			yield encodeSnapshotChunk([], true);
			return;
		}
		let i = 0;
		while (i < entries.length) {
			const start = i;
			let batchBytes = 0;
			while (i < entries.length) {
				const entryBytes = bytes[i] ?? 0;
				if (i > start && batchBytes + entryBytes > SNAPSHOT_CHUNK_BYTES) break;
				batchBytes += entryBytes;
				i++;
			}
			const batch = entries.slice(start, i);
			entries.fill("", start, i);
			yield encodeSnapshotChunk(batch, i >= entries.length);
		}
	}

	#handleUiResponse(reqId: number, value: CollabUiResponseValue, fromPeer: number): void {
		const suspended = !this.#guestTrafficAllowed();
		if (suspended && (this.ending || !this.#ctx.session.isSessionTransitioning)) return;
		const peer = this.#peers.get(fromPeer);
		if (!peer?.canWrite) {
			this.#rejectReadOnly("responding to ask", fromPeer);
			return;
		}
		const pending = this.#pendingUi.get(reqId);
		if (pending) {
			if (!pending.recipients.has(fromPeer)) return;
			const invalid =
				pending.kind === "form" && value !== undefined && pending.validate && !pending.validate(value);
			if (pending.responsePending) {
				// This response did not win; re-pose the request if the winning peer leaves.
				pending.recipients.delete(fromPeer);
				return;
			}
			if (invalid) {
				pending.recipients.delete(fromPeer);
				if (suspended) {
					void this.#settleUiAfterTransition(pending, value, fromPeer, true);
				} else if (this.#socket?.send(pending.frame, fromPeer)) {
					pending.recipients.add(fromPeer);
				} else {
					this.#dismissUiHolder(pending, fromPeer);
					if (pending.recipients.size === 0) pending.settle({ kind: "unavailable" });
				}
				return;
			}
			if (suspended) {
				void this.#settleUiAfterTransition(pending, value, fromPeer);
				return;
			}
			pending.settle({ kind: "answered", value });
			return;
		}
		// The request already settled (or never existed for this peer). A writer that
		// reconnected after the broadcast `ui-request-end` resends its answer and would
		// otherwise wait forever, so acknowledge it directly.
		this.#send({ t: "ui-request-end", reqId }, fromPeer);
	}

	#dismissUiHolder(pending: PendingCollabUiRequest, peer: number): void {
		if (!pending.holders.has(peer)) return;
		const frame: CollabFrame = { t: "ui-request-end", reqId: pending.reqId };
		if (this.#socket?.send(frame, peer)) pending.holders.delete(peer);
		else if (this.#socket?.isAdmitting(peer)) {
			this.#broadcast(frame);
			pending.recipients.clear();
			pending.holders.clear();
		} else pending.holders.delete(peer);
	}

	async #settleUiAfterTransition(
		pending: PendingCollabUiRequest,
		value: CollabUiResponseValue,
		fromPeer: number,
		retry = false,
	): Promise<void> {
		// Only a valid answer reserves the outcome while the transition completes.
		if (retry) pending.retriesPending = (pending.retriesPending ?? 0) + 1;
		else pending.responsePending = true;
		const { reqId } = pending;
		const peer = this.#peers.get(fromPeer);
		try {
			do {
				await Promise.race([this.#ctx.session.waitForSessionTransition(), pending.promise]);
			} while (
				this.#pendingUi.get(reqId) === pending &&
				!this.ending &&
				!this.#sessionStillCurrent() &&
				this.#ctx.session.isSessionTransitioning
			);
			if (this.#pendingUi.get(reqId) !== pending || !this.#guestTrafficAllowed()) return;
			if (retry && pending.responsePending) return;
			if (!retry && peer?.canWrite && this.#peers.get(fromPeer) === peer) {
				pending.settle({ kind: "answered", value });
				return;
			}
			// Re-pose only to writers not already holding it, and record who took it.
			const hadWritable = this.#hasEligiblePeers(
				pending.audience ?? (pending.kind === "form" ? "form" : undefined),
			);
			const holders = new Set(pending.recipients);
			const admitted = this.#sendWritablePeers(pending.frame, holders, pending.audience, pending.kind === "form");
			for (const peerId of admitted) {
				pending.recipients.add(peerId);
				pending.holders.add(peerId);
			}
			if (retry && !pending.recipients.has(fromPeer)) this.#dismissUiHolder(pending, fromPeer);
			if (hadWritable && pending.recipients.size === 0) pending.settle({ kind: "unavailable" });
		} catch (error) {
			logger.warn("Collab UI response could not await session transition", { error: String(error) });
			pending.settle({ kind: "unavailable" });
		} finally {
			if (retry) pending.retriesPending = (pending.retriesPending ?? 1) - 1;
			else pending.responsePending = false;
			if (
				this.#pendingUi.get(reqId) === pending &&
				pending.kind === "form" &&
				!pending.audience &&
				pending.recipients.size === 0 &&
				!pending.responsePending &&
				!pending.retriesPending &&
				this.#guestTrafficAllowed() &&
				!this.#hasFormPeers() &&
				this.#hasWritablePeers()
			)
				pending.settle({ kind: "legacy" });
		}
	}

	#handlePrompt(text: string, images: ImageContent[] | undefined, followUp: boolean, fromPeer: number): void {
		const peer = this.#peers.get(fromPeer);
		if (!peer?.canWrite) {
			this.#rejectReadOnly("prompting", fromPeer);
			return;
		}
		const name = peer.name;
		const content: string | (TextContent | ImageContent)[] =
			images && images.length > 0 ? [{ type: "text", text }, ...images] : text;
		const details: CollabPromptDetails = { from: name };
		if (this.#ctx.session.isStreaming) {
			this.#ctx.updatePendingMessagesDisplay();
			this.#scheduleStateBroadcast();
		}
		this.#ctx.session
			.promptCustomMessage(
				{
					customType: COLLAB_PROMPT_MESSAGE_TYPE,
					content,
					display: true,
					details,
					attribution: "user",
				},
				{ streamingBehavior: followUp ? "followUp" : "steer", queueChipText: text },
			)
			.then(dispatched => {
				if (dispatched === false) return this.#notifyPromptDropped(fromPeer);
			})
			.catch(err => {
				logger.warn("collab guest prompt failed", { error: String(err) });
				this.#send({ t: "error", message: `prompt failed: ${String(err)}` }, fromPeer);
			});
	}

	async #notifyPromptDropped(fromPeer: number): Promise<void> {
		while (!this.ending && this.#ctx.session.isSessionTransitioning) {
			await this.#ctx.session.waitForSessionTransition();
		}
		if (this.ending) return;
		if (!this.#sessionStillCurrent()) {
			await this.stop(
				"session changed before a guest prompt was submitted. Rejoin and resend any prompt not shown in the conversation",
			);
			return;
		}
		this.#send(
			{ t: "error", message: "Prompt was not submitted. Please resend it when the host is ready." },
			fromPeer,
		);
	}

	#handleAbort(fromPeer: number): void {
		const peer = this.#peers.get(fromPeer);
		if (!peer?.canWrite) {
			this.#rejectReadOnly("interrupting", fromPeer);
			return;
		}
		const name = peer.name;
		void this.#ctx.session
			.abort({ reason: USER_INTERRUPT_LABEL })
			.then(() => {
				if (!this.#guestTrafficAllowed()) return;
				this.#ctx.session.emitNotice("info", `${name} interrupted`, "collab");
			})
			.catch(err => logger.warn("collab guest abort failed", { error: String(err) }));
	}

	/** A guest's `.`/`c`: continue the agent as the host's own continue shortcut would. */
	#handleResume(fromPeer: number): void {
		const peer = this.#peers.get(fromPeer);
		if (!peer?.canWrite) {
			this.#rejectReadOnly("resuming", fromPeer);
			return;
		}
		this.#ctx.session.resume().catch(err => {
			if (!this.#guestTrafficAllowed()) return;
			this.#send({ t: "error", message: err instanceof Error ? err.message : String(err) }, fromPeer);
		});
	}

	/** A guest's empty Enter: interrupt a run that has queued input and continue it with that input. */
	#handleDeliverQueue(fromPeer: number): void {
		const peer = this.#peers.get(fromPeer);
		if (!peer?.canWrite) {
			this.#rejectReadOnly("interrupting", fromPeer);
			return;
		}
		const session = this.#ctx.session;
		if (!session.isStreaming || !session.hasInterruptibleInput) return;
		const name = peer.name;
		void session
			.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true, detachTools: true })
			.then(() => {
				if (!this.#guestTrafficAllowed()) return;
				this.#ctx.updatePendingMessagesDisplay();
				session.emitNotice("info", `${name} interrupted`, "collab");
			})
			.catch(err => logger.warn("collab guest interrupt failed", { error: String(err) }));
	}

	/**
	 * The relay recreated the room and will reissue peer ids from 1, so every id in
	 * {@link #peers} is meaningless — and `#peers` is the permission registry, not
	 * just the roster. Leaving it populated lets whoever takes a reissued id inherit
	 * the `canWrite` of the guest that held it, which a read-only link is enough to
	 * exploit: `#handleFrame` admits a frame before its sender has said hello, so a
	 * `prompt`, `abort`, `agent-cmd` or `ui-response` would be authorized against
	 * the stale entry. Runs before the socket reports the open, so no frame from the
	 * new room can be dispatched against the old identities.
	 */
	#handleRoomRecreated(): void {
		if (this.#stopped) return;
		this.#unnotified.clear();
		if (this.#peers.size === 0 && this.#pendingUi.size === 0) return;
		// Identities first: settle() fans `ui-request-end` out over #peers, and those
		// ids belong to the room that just went away.
		this.#peers.clear();
		// A mirrored local dialog remains open through a transport reconnect. Keep
		// its request for replay after a new hello verifies the writer again. Bare
		// guest-only callers still settle rather than wait without a recipient.
		// Explicit stop and session replacement continue to settle every request.
		for (const pending of this.#pendingUi.values()) {
			// Old-room ids may be reissued; only a writer that says hello again holds it.
			pending.recipients.clear();
			pending.holders.clear();
			if (!pending.retainOnReconnect) pending.settle({ kind: "unavailable" });
		}
		this.#updateStatusSegment();
		this.#scheduleStateBroadcast();
	}

	/** Identity and UI only: the socket already retired the peer and dropped its backlog. */
	#handlePeerLeft(peer: number): void {
		const name = this.#peers.get(peer)?.name;
		this.#peers.delete(peer);
		this.#dropAskRecipient(peer);
		// Relay controls arrive outside the normal frame handler.
		if (!this.#guestTrafficAllowed()) return;
		if (name) this.#ctx.session.emitNotice("info", `${name} left the collab session`, "collab");
		this.#updateStatusSegment();
		this.#scheduleStateBroadcast();
	}

	/** The socket discarded this peer's backlog to keep the room alive; drop it and tell it to rejoin. */
	#handlePeerOverload(peer: number): void {
		if (this.#stopped) return;
		const name = this.#peers.get(peer)?.name;
		this.#peers.delete(peer);
		this.#dropAskRecipient(peer);
		if (!this.#sendResync(peer)) {
			this.#unnotified.add(peer);
			this.#scheduleResyncRetry();
		}
		if (name) {
			this.#ctx.session.emitNotice(
				"warning",
				`${name} fell too far behind and was dropped; they can rejoin`,
				"collab",
			);
		}
		this.#updateStatusSegment();
		this.#scheduleStateBroadcast();
	}

	/** @returns whether the queue admitted the notice. */
	#sendResync(peer: number): boolean {
		const frame: CollabFrame = { t: "error", message: RESYNC_MESSAGE, resync: true };
		if (this.#sendSuppressed(frame)) return false;
		return this.#socket?.send(frame, peer) ?? false;
	}

	/**
	 * A guest that was live when shed has no welcome or snapshot timer running, so a
	 * refused notice would leave it frozen. Retry until one is admitted, the peer
	 * leaves, or it says hello again.
	 */
	#scheduleResyncRetry(): void {
		if (this.#resyncRetry || this.#unnotified.size === 0) return;
		this.#resyncRetry = setTimeout(() => {
			this.#resyncRetry = null;
			if (this.#stopped) return;
			for (const peer of this.#unnotified) {
				if (!this.#socket?.isServing(peer) || this.#peers.has(peer) || this.#sendResync(peer)) {
					this.#unnotified.delete(peer);
				}
			}
			this.#scheduleResyncRetry();
		}, RESYNC_RETRY_MS);
	}

	#buildState(): CollabSessionState {
		const session = this.#ctx.session;
		// Context numbers come from the status line's facts so guests render exactly
		// the same anchored, provider-real count the host's own status line shows.
		const context = this.#ctx.statusLine.facts().context;
		return {
			isStreaming: session.isStreaming,
			isAborting: session.isAborting,
			isCompacting: session.isCompacting,
			isRetrying: session.isRetrying,
			queuedMessageCount: session.queuedMessageCount,
			sessionName: session.sessionName,
			cwd: this.#ctx.sessionManager.getCwd(),
			model: session.model,
			thinkingLevel: session.thinkingLevel,
			contextUsage: {
				tokens: context.tokens,
				contextWindow: context.window,
				percent: context.window > 0 ? (context.tokens / context.window) * 100 : 0,
			},
			participants: this.participants,
			continueShortcuts: [...cfgContinueShortcuts.get(this.#ctx.settings)],
		};
	}

	#onEventForState(event: AgentSessionEvent): void {
		if (!STATE_TRIGGER_EVENTS[event.type]) return;
		// A new start supersedes an unsettled end: its own end settles the guest, and the
		// snapshot stays unchanged meanwhile, so polling for the flag to fall would only spin.
		if (event.type === "auto_compaction_start" || event.type === "manual_compaction_start") {
			this.#compactionEndSeen = false;
		} else if (event.type === "auto_compaction_end" || event.type === "manual_compaction_end") {
			this.#compactionEndSeen = true;
		} else if (event.type === "auto_retry_start") {
			this.#retryEndSeen = false;
		} else if (event.type === "auto_retry_end") {
			this.#retryEndSeen = true;
		}
		this.#scheduleStateBroadcast();
		if (event.type === "agent_start" && !this.#streamingInterval) {
			this.#streamingInterval = setInterval(() => this.#scheduleStateBroadcast(), STREAMING_STATE_INTERVAL_MS);
		} else if (event.type === "agent_end" && this.#streamingInterval) {
			clearInterval(this.#streamingInterval);
			this.#streamingInterval = null;
		}
	}

	#snapshotAgents(): AgentSnapshot[] {
		return (
			AgentRegistry.global()
				.list()
				// Advisor transcripts are local observability only; never mirror them to
				// guests (the wire AgentSnapshot kind has no `advisor`, and guests must not
				// be able to chat/kill/revive them).
				.filter((ref): ref is AgentRef & { kind: "main" | "sub" } => ref.kind !== "advisor")
				.map(ref => ({
					id: ref.id,
					displayName: ref.displayName,
					kind: ref.kind,
					parentId: ref.parentId,
					status: ref.status,
					hasSessionFile: !!ref.sessionFile,
					createdAt: ref.createdAt,
					lastActivity: ref.lastActivity,
				}))
		);
	}

	#scheduleAgentsBroadcast(): void {
		// No guest, nothing to refresh: a joining guest's welcome carries agents.
		if (this.ending || this.#agentsDebounce || this.#peers.size === 0) return;
		this.#agentsDebounce = setTimeout(() => {
			this.#agentsDebounce = null;
			// A dropped snapshot is retried; nothing else would send it again.
			if (!this.#broadcast({ t: "agents", agents: this.#snapshotAgents() }, true)) this.#scheduleAgentsBroadcast();
		}, AGENTS_DEBOUNCE_MS);
	}

	#handleAgentCmd(cmd: "chat" | "kill" | "revive", agentId: string, text: string | undefined, fromPeer: number): void {
		if (!this.#peers.get(fromPeer)?.canWrite) {
			this.#rejectReadOnly("agent control", fromPeer);
			return;
		}
		// Advisor refs are excluded from snapshots, but reject control by id defensively:
		// a stale/malicious client must never chat/kill/revive a read-only advisor transcript.
		if (AgentRegistry.global().get(agentId)?.kind === "advisor") {
			this.#send({ t: "error", message: `agent ${agentId}: advisor transcripts are read-only` }, fromPeer);
			return;
		}
		const fail = (err: unknown) => {
			logger.warn("collab agent-cmd failed", { cmd, agentId, error: String(err) });
			this.#send({ t: "error", message: `agent ${agentId}: ${String(err)}` }, fromPeer);
		};
		switch (cmd) {
			case "chat": {
				const trimmed = text?.trim();
				if (!trimmed) {
					this.#send({ t: "error", message: `agent ${agentId}: empty chat message` }, fromPeer);
					return;
				}
				// Mirrors the hub's chat: revive if parked, steer if mid-turn, or hand to an extension agent's receiver.
				if (!this.#guestTrafficAllowed() || !this.#guestActionsReady()) return;
				sendOperatorMessage(agentId, trimmed, {
					lifecycle: AgentLifecycleManager.global(),
					prompt: async (session, body) => {
						if (!this.#guestTrafficAllowed() || !this.#guestActionsReady()) return;
						await session.prompt(body, { streamingBehavior: "steer" });
					},
				}).catch(fail);
				break;
			}
			case "kill": {
				const kill = async () => {
					const ref = AgentRegistry.global().get(agentId);
					if (!ref || !this.#guestTrafficAllowed()) return;
					if (ref.status === "running" && ref.session) {
						await ref.session.abort({ reason: USER_INTERRUPT_LABEL });
					}
					if (!this.#guestTrafficAllowed() || !this.#guestActionsReady()) return;
					await AgentLifecycleManager.global().release(agentId, ref, { tombstone: true });
				};
				kill().catch(fail);
				break;
			}
			case "revive":
				AgentLifecycleManager.global().ensureLive(agentId).catch(fail);
				break;
		}
	}

	/** Incremental transcript read mirroring the hub's readFileIncremental contract. */
	async #handleFetchTranscript(
		reqId: number,
		agentId: string,
		fromByte: number,
		atRecordStart: boolean,
		lastFile: TranscriptFileIdentity | undefined,
		fromPeer: number,
	): Promise<void> {
		const reply = (text: string, newSize: number, error?: string, file?: TranscriptFileIdentity) =>
			this.#send({ t: "transcript", reqId, text, newSize, error, file }, fromPeer);
		const ref = AgentRegistry.global().get(agentId);
		if (!ref?.sessionFile || ref.kind === "advisor") {
			reply("", fromByte, "no transcript available");
			return;
		}
		const file = ref.sessionFile;
		try {
			// The size, the identity and the bytes all come from this one open file, whatever lands on the path.
			const handle = await fs.open(file, "r");
			try {
				const stat = await handle.stat({ bigint: true });
				const size = Number(stat.size);
				// Each value is left out where the file system reports none (0).
				const identity: TranscriptFileIdentity = {
					dev: stat.dev > 0n ? String(stat.dev) : undefined,
					ino: stat.ino > 0n ? String(stat.ino) : undefined,
					birthtimeNs: stat.birthtimeNs > 0n ? String(stat.birthtimeNs) : undefined,
				};
				// A full rewrite renames another file over the transcript: a guest that names the file its cursor came
				// from starts over, also where the new file has a record ending at `fromByte`. A value the guest lacks
				// matches only a value the host lacks.
				if (
					lastFile &&
					(lastFile.dev !== identity.dev ||
						lastFile.ino !== identity.ino ||
						lastFile.birthtimeNs !== identity.birthtimeNs)
				) {
					reply("", 0);
					return;
				}
				// A guest at a record start gets the byte before `fromByte` read too, to check a record still ends there.
				const lead = atRecordStart && fromByte > 0 && fromByte <= size ? 1 : 0;
				if (lead === 0 && size <= fromByte) {
					reply("", size, undefined, identity);
					return;
				}
				const want = lead + Math.min(size - fromByte, TRANSCRIPT_READ_CAP);
				const buf = Buffer.allocUnsafe(want);
				const { bytesRead } = await handle.read(buf, 0, want, fromByte - lead);
				let slice = buf.subarray(0, bytesRead);
				if (lead > 0) {
					// No record ends there now: the transcript was rewritten, so the guest starts over.
					if (slice[0] !== 0x0a) {
						reply("", 0);
						return;
					}
					slice = slice.subarray(1);
				}
				const reachedEof = fromByte + slice.byteLength >= size;
				if (!reachedEof) {
					// Trim to the last complete JSONL line so no line or UTF-8 char is split.
					const lastNewline = slice.lastIndexOf(0x0a);
					if (lastNewline < 0) {
						reply("", fromByte, TRANSCRIPT_ENTRY_TOO_LARGE_ERROR);
						return;
					}
					slice = slice.subarray(0, lastNewline + 1);
				}
				reply(slice.toString("utf-8"), reachedEof ? size : fromByte + slice.byteLength, undefined, identity);
			} finally {
				await handle.close();
			}
		} catch (err) {
			logger.debug("collab transcript read failed", { agentId, error: String(err) });
			reply("", fromByte, String(err));
		}
	}

	#scheduleStateBroadcast(): void {
		// No guest, nothing to refresh: a joining guest's welcome carries state.
		if (this.ending || this.#stateDebounce || this.#peers.size === 0) return;
		this.#stateDebounce = setTimeout(() => {
			this.#stateDebounce = null;
			const state = this.#buildState();
			// An observed end whose flag has fallen is sent even when it matches the last broadcast:
			// a start and end inside one window never changed the snapshot, and a guest that saw the
			// start but lost the end has only this settled frame to clear its row.
			const compactionSettled = this.#compactionEndSeen && !state.isCompacting;
			const retrySettled = this.#retryEndSeen && !state.isRetrying;
			const json = JSON.stringify(state);
			if (json !== this.#lastStateJson || compactionSettled || retrySettled) {
				// A dropped `state` is retried and never becomes the dedupe baseline.
				if (!this.#broadcast({ t: "state", state }, true)) {
					this.#scheduleStateBroadcast();
					return;
				}
				this.#lastStateJson = json;
				if (compactionSettled) this.#compactionEndSeen = false;
				if (retrySettled) this.#retryEndSeen = false;
			}
			// The end event can precede its flag falling: poll until the settled snapshot goes out.
			if (this.#compactionEndSeen || this.#retryEndSeen) this.#scheduleStateBroadcast();
		}, STATE_DEBOUNCE_MS);
	}

	#updateStatusSegment(): void {
		this.#ctx.statusLine.setCollabStatus({ role: "host", participantCount: this.#peers.size + 1 });
	}
}
