/**
 * Shared fakes: collab over the in-memory relay (a host with its guests, a welcoming room a
 * `CollabGuestLink` can join, a guest-side interactive context; suites register
 * {@link cleanupCollab} as their `afterEach`), and session-tree node builders.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { generateRoomKey, importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import {
	type AgentSnapshot,
	COLLAB_PROTO,
	type CollabFrame,
	formatCollabLink,
	parseCollabLink,
} from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type {
	AgentSessionEvent,
	AgentSessionEventListener,
} from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import type { SessionEntry, SessionTreeNode } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { type FakeWebSocket, uninstallInMemoryRelay } from "../collab/helpers/in-memory-relay";
import { type HostObservations, makeHostContext, type Snapshot } from "../collab/helpers/throttled-host";
import { type ContextOverrides, createInteractiveModeContext } from "./interactive-mode-context";

const cleanups: (() => unknown)[] = [];

/** Run registered cleanups newest first, then uninstall the relay. */
export async function cleanupCollab(): Promise<void> {
	try {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	} finally {
		uninstallInMemoryRelay();
	}
}

export function onCleanup(cleanup: () => unknown): void {
	cleanups.push(cleanup);
}

export const emptySnapshot = (id = "sess-empty"): Snapshot => ({
	header: { type: "session", id, timestamp: "2026-10-24T00:00:00Z", cwd: "/tmp" },
	entries: [],
});

/** Notices that ended sharing for every guest. */
export const collabEnded = (seen: HostObservations) => seen.notices.filter(notice => notice.includes("Collab ended"));

/** A host context ({@link makeHostContext}) whose session events the test emits. */
export function hostFixture(snapshot: Snapshot = emptySnapshot()) {
	const seen: HostObservations = { notices: [], participantCounts: [] };
	const ctx = makeHostContext(snapshot, seen);
	const listeners: AgentSessionEventListener[] = [];
	const subscribe = ctx.session.subscribe.bind(ctx.session);
	ctx.session.subscribe = listener => {
		listeners.push(listener);
		return subscribe(listener);
	};
	const emit = (event: AgentSessionEvent) => {
		for (const listener of listeners.slice()) listener(event);
	};
	const append = (entry: SessionEntry) => ctx.sessionManager.onEntryAppended?.(entry);
	return { ctx, seen, emit, append };
}

export interface TestGuest {
	socket: CollabSocket;
	frames: CollabFrame[];
}

/** Start a `CollabHost` on `ctx` and expose its link's parts plus a guest joiner. */
export async function startHost(ctx: InteractiveModeContext) {
	const host = new CollabHost(ctx);
	cleanups.push(() => host.stop("test done"));
	await host.start("ws://localhost:8788");
	const parsed = parseCollabLink(host.link);
	if ("error" in parsed) throw new Error(parsed.error);
	const key = await importRoomKey(parsed.key);
	const writeToken = parsed.writeToken ? Buffer.from(parsed.writeToken).toString("base64url") : undefined;
	/** A guest socket collecting every frame; it says hello as `name` on open unless `name` is undefined. Without
	 * `reportsShown` it is a guest from before `ui-request-shown`. */
	const join = (name: string | undefined, writer = false, reportsShown?: true): TestGuest => {
		const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "guest", key });
		cleanups.push(() => socket.close());
		const frames: CollabFrame[] = [];
		socket.onFrame = frame => {
			frames.push(frame);
		};
		if (name !== undefined) {
			socket.onOpen = () =>
				socket.send({
					t: "hello",
					proto: COLLAB_PROTO,
					name,
					writeToken: writer ? writeToken : undefined,
					reportsShown,
				});
		}
		socket.connect();
		return { socket, frames };
	};
	return { host, parsed, key, writeToken, join };
}

/** Let a throttled host socket drain until `done`, failing with `message` after `timeoutMs`. */
export async function drainUntil(
	hostWs: FakeWebSocket,
	done: () => boolean,
	message: string,
	timeoutMs = 10_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!done()) {
		if (Date.now() > deadline) throw new Error(message);
		hostWs.bufferedAmount = 0;
		await Bun.sleep(5);
	}
}

/** Lift a throttled host socket's backpressure for good: every write drains at once. */
export function unthrottle(hostWs: FakeWebSocket): void {
	const send = hostWs.send.bind(hostWs);
	hostWs.send = data => {
		send(data);
		hostWs.bufferedAmount = 0;
	};
	hostWs.bufferedAmount = 0;
}

/** A raw host socket in `roomId` that welcomes every hello with `room.agents` and an empty session. */
export async function welcomingRoom(roomId: string) {
	const roomKey = generateRoomKey();
	const socket = new CollabSocket({
		wsUrl: `ws://localhost:8788/r/${roomId}`,
		role: "host",
		key: await importRoomKey(roomKey),
	});
	cleanups.push(() => socket.close());
	const room = {
		link: formatCollabLink("ws://localhost:8788", roomId, roomKey),
		socket,
		agents: [] as AgentSnapshot[],
		welcome: (agents: AgentSnapshot[]) =>
			socket.send({
				t: "welcome",
				proto: COLLAB_PROTO,
				header: { type: "session", id: `${roomId}-session`, timestamp: "2026-06-26T00:00:00Z", cwd: "/tmp" },
				state: {
					isStreaming: false,
					queuedMessageCount: 0,
					sessionName: "host session",
					cwd: "/tmp",
					participants: [{ name: "Host", role: "host" }],
				},
				agents,
				entryCount: 0,
			}),
	};
	const opened = Promise.withResolvers<void>();
	socket.onOpen = () => opened.resolve();
	socket.onFrame = frame => {
		if (frame.t === "hello") room.welcome(room.agents);
	};
	socket.connect();
	await opened.promise;
	return room;
}

/** An interactive context a `CollabGuestLink` can join from: `setCollabGuest` records the link. */
export function guestContext(overrides: ContextOverrides = {}): InteractiveModeContext {
	const ctx = createInteractiveModeContext({
		session: {
			switchSession: () => Promise.resolve(true),
			newSession: () => Promise.resolve(true),
			agent: { setModel: () => {}, setThinkingLevel: () => {}, setDisableReasoning: () => {} },
		},
		eventController: {
			dispatchSessionEvent: () => Promise.resolve(),
			dispatchMainEvent: () => Promise.resolve(),
			reconcileMainRun: () => {},
			runSerialized: (run: () => Promise<void>) => run(),
			reconcileHostViewActivity: () => Promise.resolve(),
			resetMainRun: () => {},
			takeDisplaceableComponents: () => [],
			resetTranscriptAnchors: () => {},
		},
		syncRunningSubagentBadge: () => {},
		resetObserverRegistry: () => {},
		setCollabGuest: guest => {
			Object.assign(ctx, { collabGuest: guest });
		},
		...overrides,
	});
	return ctx;
}

let nodeCount = 0;

/** A session-tree message node (unique id); with `parent`, appended to its children. */
export function messageNode(role: "user" | "assistant", text: string, parent?: SessionTreeNode): SessionTreeNode {
	const timestamp = nodeCount;
	const message =
		role === "user"
			? { role, content: text, timestamp }
			: ({ role, content: [{ type: "text", text }], timestamp, stopReason: "stop" } as AgentMessage);
	return treeNode({ type: "message", message }, parent);
}

/** A session-tree node over `entry` (unique id, linked to `parent` and appended to its children). */
export function treeNode(
	entry: { type: SessionEntry["type"]; [field: string]: unknown },
	parent?: SessionTreeNode,
): SessionTreeNode {
	const node: SessionTreeNode = {
		entry: {
			id: `e${nodeCount++}`,
			parentId: parent?.entry.id ?? null,
			timestamp: "2026-01-01T00:00:00.000Z",
			...entry,
		} as SessionEntry,
		children: [],
	};
	parent?.children.push(node);
	return node;
}

/** Append a linear run of message nodes under `parent`; the last one. */
export function messageChain(parent: SessionTreeNode, ...turns: ["user" | "assistant", string][]): SessionTreeNode {
	return turns.reduce((tail, [role, text]) => messageNode(role, text, tail), parent);
}

/** The first row containing `needle`; throws when none does. */
export function rowWith(rows: string[], needle: string): string {
	const row = rows.find(line => line.includes(needle));
	if (!row) throw new Error(`row containing ${JSON.stringify(needle)} not rendered`);
	return row;
}

const zeroTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** A settled Anthropic assistant message with zero usage; `extra` overrides any field. */
export function assistantMessage(
	content: AssistantMessage["content"],
	extra: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: { ...zeroTokens, totalTokens: 0, cost: { ...zeroTokens, total: 0 } },
		stopReason: "stop",
		timestamp: 0,
		...extra,
	};
}
