/**
 * Shared collab doubles for the Tcodingagen21 suites: host/guest
 * InteractiveModeContext stubs, a raw wire-speaking guest, a scripted host
 * socket driving a real CollabGuestLink, and deferred cleanup.
 */
import { generateRoomKey, importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { CollabHost, type CollabHostOptions } from "@oh-my-pi/pi-coding-agent/collab/host";
import {
	COLLAB_PROTO,
	type CollabFrame,
	formatCollabLink,
	parseCollabLink,
} from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";

export const RELAY_URL = "ws://localhost:8788";

type Frame<T extends CollabFrame["t"]> = Extract<CollabFrame, { t: T }>;
export type Welcome = Frame<"welcome">;

// ── Deferred cleanup ─────────────────────────────────────────────────────────

const deferred: (() => unknown)[] = [];

/** Run `fn` at the next {@link runDeferred}, newest first. */
export function defer(fn: () => unknown): void {
	deferred.push(fn);
}

export async function runDeferred(): Promise<void> {
	for (const fn of deferred.splice(0).reverse()) await fn();
}

// ── Context doubles ──────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/** Layer `over` onto `target`: plain objects merge recursively, everything else (getters included) replaces. */
function layer(target: Record<string, unknown>, over: object): void {
	const descriptors = Object.getOwnPropertyDescriptors(over);
	for (const key in descriptors) {
		const descriptor = descriptors[key];
		const current = target[key];
		if ("value" in descriptor && isPlainObject(descriptor.value) && isPlainObject(current)) {
			layer(current, descriptor.value);
		} else {
			Object.defineProperty(target, key, { ...descriptor, configurable: true, enumerable: true });
		}
	}
}

const noop = (): void => {};
const resolved = (): Promise<void> => Promise.resolve();
const facts = () => ({ context: { tokens: 0, window: 0, percent: null } });

export interface SessionSnapshot {
	header: { type: "session"; id: string; timestamp: string; cwd: string };
	entries: readonly unknown[];
}

export function sessionHeader(id: string, cwd = "/tmp"): SessionSnapshot["header"] {
	return { type: "session", id, timestamp: "2026-07-20T00:00:00Z", cwd };
}

/** The members CollabHost reads; `snapshot` backs the session manager unless overridden. */
export function hostContext(
	over: object = {},
	snapshot: SessionSnapshot = { header: sessionHeader("sess-test"), entries: [] },
): InteractiveModeContext {
	const ctx: Record<string, unknown> = {
		settings: Settings.isolated(),
		sessionManager: {
			getSessionId: () => snapshot.header.id,
			getCwd: () => snapshot.header.cwd,
			snapshotForReplication: () => snapshot,
			onEntryAppended: undefined,
		},
		session: {
			isStreaming: false,
			isAborting: false,
			queuedMessageCount: 0,
			sessionName: "test",
			model: undefined,
			thinkingLevel: undefined,
			subscribe: () => noop,
			emitNotice: noop,
			promptCustomMessage: resolved,
			abort: resolved,
		},
		eventBus: undefined,
		statusLine: { setCollabStatus: noop, setAwaitingAnswer: noop, facts },
		showStatus: noop,
		collabHost: undefined,
	};
	layer(ctx, over);
	return ctx as unknown as InteractiveModeContext;
}

/** The members CollabGuestLink's join/apply/leave paths read; every UI seam is inert. */
export function guestContext(over: object = {}): InteractiveModeContext {
	const ctx: Record<string, unknown> = {
		collabGuest: undefined,
		settings: Settings.isolated(),
		sessionManager: { getSessionFile: () => null, getSessionName: () => "local session", getCwd: () => "/local" },
		session: {
			messages: [],
			switchSession: async () => true,
			newSession: resolved,
			agent: { state: { model: undefined }, setModel: noop, setThinkingLevel: noop, setDisableReasoning: noop },
		},
		clearTransientSessionUi: noop,
		clearWorking: () => false,
		ensureWorkingRow: noop,
		updatePendingMessagesDisplay: noop,
		compactionQueuedMessages: [],
		streamingMessage: undefined,
		transcriptMessageComponents: new WeakMap(),
		pendingTools: new Map(),
		statusLine: {
			setCollabStatus: noop,
			setAwaitingAnswer: noop,
			resetActiveTime: noop,
			refresh: noop,
			markActivityStart: noop,
			markActivityEnd: noop,
			facts,
		},
		chatContainer: { clear: noop, disposeChildren: noop },
		resetObserverRegistry: noop,
		renderInitialMessages: resolved,
		reloadTodos: resolved,
		showStatus: noop,
		showError: noop,
		updateEditorTopBorder: noop,
		updateEditorBorderColor: noop,
		eventController: {
			dispatchSessionEvent: resolved,
			dispatchMainEvent: resolved,
			reconcileMainRun: noop,
			reconcileHostViewActivity: resolved,
			resetMainRun: noop,
			handleEvent: resolved,
			takeDisplaceableComponents: () => [],
			resetTranscriptAnchors: noop,
		},
		syncRunningSubagentBadge: noop,
		setCollabGuest: (guest: unknown) => {
			ctx.collabGuest = guest;
		},
		closeLinkBrowser: noop,
		configureDialogEditor: noop,
		rerenderInLinkBrowser: noop,
		rebuildTranscriptScrollback: noop,
		handleResumeSession: resolved,
		eventBus: undefined,
	};
	layer(ctx, over);
	return ctx as unknown as InteractiveModeContext;
}

/** Start a real host on `ctx`, install it as `ctx.collabHost`, and stop it at cleanup. */
export async function startHost(
	ctx: InteractiveModeContext,
	options?: CollabHostOptions,
	relayUrl = RELAY_URL,
): Promise<CollabHost> {
	const host = new CollabHost(ctx, options);
	defer(() => host.stop("test done"));
	await host.start(relayUrl);
	ctx.collabHost = host;
	return host;
}

// ── Raw guest ────────────────────────────────────────────────────────────────

/** Debounced broadcasts and the snapshot train interleave nondeterministically with directed replies. */
const BROADCAST: Record<string, true> = {
	state: true,
	agents: true,
	entry: true,
	event: true,
	bus: true,
	"snapshot-chunk": true,
};

export interface RawGuest {
	socket: CollabSocket;
	send(frame: CollabFrame): void;
	/** Next directed (non-broadcast) frame. */
	next(): Promise<CollabFrame>;
	/** Next directed frame, asserting its type. */
	expect<T extends CollabFrame["t"]>(t: T): Promise<Frame<T>>;
	/** Skip directed frames until one of type `t`. */
	until<T extends CollabFrame["t"]>(t: T): Promise<Frame<T>>;
	/** Ask the host for a directed error: every frame it emitted before is ahead of that reply. */
	barrier(): void;
	close(): void;
}

export function linkWriteToken(link: string): string | undefined {
	const parsed = parseCollabLink(link);
	if ("error" in parsed) throw new Error(parsed.error);
	return parsed.writeToken ? Buffer.from(parsed.writeToken).toString("base64url") : undefined;
}

/**
 * Join `link` as a wire-speaking guest; closed at cleanup. `writeToken`
 * overrides the link's token (`null` sends none); `onFrame` sees every frame.
 */
export async function joinRawGuest(
	link: string,
	opts: {
		name?: string;
		proto?: number;
		writeToken?: string | null;
		snapshot?: Extract<CollabFrame, { t: "hello" }>["snapshot"];
		onFrame?: (frame: CollabFrame) => void;
	} = {},
): Promise<RawGuest> {
	const parsed = parseCollabLink(link);
	if ("error" in parsed) throw new Error(parsed.error);
	const writeToken = opts.writeToken === null ? undefined : (opts.writeToken ?? linkWriteToken(link));
	const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "guest", key: await importRoomKey(parsed.key) });
	defer(() => socket.close());
	const queue: CollabFrame[] = [];
	const waiters: ((frame: CollabFrame) => void)[] = [];
	socket.onFrame = frame => {
		opts.onFrame?.(frame);
		if (BROADCAST[frame.t]) return;
		const waiter = waiters.shift();
		if (waiter) waiter(frame);
		else queue.push(frame);
	};
	socket.onOpen = () =>
		socket.send({
			t: "hello",
			proto: opts.proto ?? COLLAB_PROTO,
			name: opts.name ?? "guest",
			writeToken,
			...(opts.snapshot === undefined ? {} : { snapshot: opts.snapshot }),
		});
	socket.connect();
	const next = (): Promise<CollabFrame> => {
		const queued = queue.shift();
		if (queued) return Promise.resolve(queued);
		const { promise, resolve } = Promise.withResolvers<CollabFrame>();
		waiters.push(resolve);
		return promise;
	};
	return {
		socket,
		send: frame => socket.send(frame),
		next,
		async expect(t) {
			const frame = await next();
			if (frame.t !== t) throw new Error(`expected ${t}, got ${frame.t}`);
			return frame as Frame<typeof t>;
		},
		async until(t) {
			for (;;) {
				const frame = await next();
				if (frame.t === t) return frame as Frame<typeof t>;
			}
		},
		barrier: () => socket.send({ t: "agent-cmd", cmd: "chat", agentId: "barrier", text: "" }),
		close: () => socket.close(),
	};
}

/** Join and consume the welcome. */
export async function joinWelcomed(link: string, opts?: Parameters<typeof joinRawGuest>[1]): Promise<RawGuest> {
	const guest = await joinRawGuest(link, opts);
	await guest.expect("welcome");
	return guest;
}

// ── Scripted host driving a real guest ───────────────────────────────────────

export interface ScriptedRoom {
	guest: CollabGuestLink;
	ctx: InteractiveModeContext;
	hostSocket: CollabSocket;
	link: string;
	/** Every frame the scripted host received, in order. */
	received: CollabFrame[];
	send(frame: CollabFrame): void;
	/** Re-send the welcome (a resync), optionally overriding fields. */
	sendWelcome(over?: Partial<Welcome>): void;
	/** Next received frame of type `t` not yet consumed. */
	nextReceived<T extends CollabFrame["t"]>(t: T): Promise<Frame<T>>;
	/** Resolves once every frame sent before it has applied on the guest (sentinel error frame). */
	barrier(): Promise<void>;
}

/**
 * A scripted host socket that welcomes every hello, and a real CollabGuestLink
 * joined to it over the installed in-memory relay. `ctx` layers onto
 * {@link guestContext}; `welcome` onto the default welcome frame.
 */
export async function scriptedRoom(opts: { ctx?: object; welcome?: Partial<Welcome> } = {}): Promise<ScriptedRoom> {
	const roomId = `room-${crypto.randomUUID()}`;
	const roomKey = generateRoomKey();
	const hostSocket = new CollabSocket({
		wsUrl: `${RELAY_URL}/r/${roomId}`,
		role: "host",
		key: await importRoomKey(roomKey),
	});
	const sendWelcome = (over?: Partial<Welcome>): void => {
		hostSocket.send({
			t: "welcome",
			proto: COLLAB_PROTO,
			header: sessionHeader("remote-session"),
			state: {
				isStreaming: false,
				queuedMessageCount: 0,
				sessionName: "host session",
				cwd: "/tmp",
				participants: [{ name: "Host", role: "host" }],
			},
			agents: [],
			entryCount: 0,
			...opts.welcome,
			...over,
		});
	};
	const received: CollabFrame[] = [];
	const consumed = new Set<CollabFrame>();
	let arrived = Promise.withResolvers<void>();
	const opened = Promise.withResolvers<void>();
	hostSocket.onOpen = () => opened.resolve();
	hostSocket.onFrame = frame => {
		if (frame.t === "hello") sendWelcome();
		received.push(frame);
		arrived.resolve();
		arrived = Promise.withResolvers<void>();
	};
	hostSocket.connect();
	await opened.promise;

	const sentinels = new Map<string, () => void>();
	let seq = 0;
	const ctx = guestContext({
		showError: (message: string) => {
			for (const [sentinel, resolve] of sentinels) {
				if (!message.includes(sentinel)) continue;
				sentinels.delete(sentinel);
				resolve();
				return;
			}
		},
	});
	if (opts.ctx) layer(ctx as unknown as Record<string, unknown>, opts.ctx);
	const guest = new CollabGuestLink(ctx);
	defer(() => {
		hostSocket.close();
		return guest.leave("test cleanup").catch(noop);
	});
	const link = formatCollabLink(RELAY_URL, roomId, roomKey);
	await guest.join(link);
	return {
		guest,
		ctx,
		hostSocket,
		link,
		received,
		send: frame => hostSocket.send(frame),
		sendWelcome,
		async nextReceived(t) {
			for (;;) {
				const frame = received.find(f => f.t === t && !consumed.has(f));
				if (frame) {
					consumed.add(frame);
					return frame as Frame<typeof t>;
				}
				await arrived.promise;
			}
		},
		barrier() {
			const sentinel = `__barrier_${++seq}__`;
			const { promise, resolve } = Promise.withResolvers<void>();
			sentinels.set(sentinel, resolve);
			hostSocket.send({ t: "error", message: sentinel });
			return promise;
		},
	};
}

// ── Fixtures ─────────────────────────────────────────────────────────────────

export function assistantMessage(content: AssistantMessage["content"] | string): AssistantMessage {
	return {
		role: "assistant",
		content: typeof content === "string" ? [{ type: "text", text: content }] : content,
		api: "mock",
		provider: "mock",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
}

/** Poll until `predicate` holds; frames ride real WebCrypto, which no fake clock drives. */
export async function until(predicate: () => boolean, message = "condition never held", timeoutMs = 10_000) {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(message);
		await Bun.sleep(2);
	}
}
