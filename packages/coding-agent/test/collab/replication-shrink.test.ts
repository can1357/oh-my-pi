/**
 * #3739: a session entry whose JSON exceeds the relay's `maxPayloadLength`
 * must not kill the host's WebSocket (the relay closed it, the socket
 * reconnected, the next hello resent it, forever). Every replicated entry runs
 * through `serializeReplicatedEntry`, so a head-truncated mirror ships instead.
 *
 * #11433: the ceiling is enforced, not approached — size in object keys, a
 * walk deep enough to overflow the stack, and UTF-8 bytes rather than UTF-16
 * units. The helper never throws, always returns something under
 * {@link MAX_REPLICATED_PAYLOAD_BYTES}, and keeps the entry's id/parentId.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { rewriteEnvelopePeer, unpackEnvelope } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import {
	boundQueuedMessages,
	COLLAB_ENTRY_OMITTED_CUSTOM_TYPE,
	copyForReplication,
	MAX_QUEUED_MESSAGES_BYTES,
	MAX_REPLICATED_PAYLOAD_BYTES,
	type ReplicatedEntry,
	replicationByteLength,
	serializeReplicatedEntry,
	serializeReplicatedEvent,
} from "@oh-my-pi/pi-coding-agent/collab/replication-shrink";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { hostContext, joinRawGuest, runDeferred, sessionHeader, startHost } from "../helpers/tcodingagen21";
import { installTestCollabHome, uninstallTestCollabHome } from "./helpers/in-memory-relay";

/** Tighter than Bun's 16 MB default, like real proxies, so oversized frames hit the relay's close path. */
const RELAY_MAX_PAYLOAD = 8 * 1024 * 1024;
const MiB = 1024 * 1024;

type RelaySocket = Bun.ServerWebSocket<{ role: "host" | "guest"; peerId: number }>;

/** Single-room relay mirroring the omp-collab-relay forwarding contract. */
function startTestRelay(): string {
	let host: RelaySocket | null = null;
	const guests = new Map<number, RelaySocket>();
	let nextPeerId = 1;
	const server = Bun.serve({
		port: 0,
		fetch(req, srv): Response | undefined {
			const role = new URL(req.url).searchParams.get("role") === "host" ? "host" : "guest";
			if (srv.upgrade(req, { data: { role, peerId: 0 } })) return undefined;
			return new Response("upgrade failed", { status: 400 });
		},
		websocket: {
			maxPayloadLength: RELAY_MAX_PAYLOAD,
			open(ws: RelaySocket): void {
				if (ws.data.role === "host") {
					host = ws;
					return;
				}
				ws.data.peerId = nextPeerId++;
				guests.set(ws.data.peerId, ws);
				host?.send(JSON.stringify({ t: "peer-joined", peer: ws.data.peerId }));
			},
			message(ws: RelaySocket, message: string | Buffer): void {
				if (typeof message === "string") return;
				const bytes = new Uint8Array(message);
				if (ws.data.role === "guest") {
					rewriteEnvelopePeer(bytes, ws.data.peerId);
					host?.send(bytes);
					return;
				}
				const peerId = unpackEnvelope(bytes)?.peerId;
				if (peerId === 0) for (const guest of guests.values()) guest.send(bytes);
				else if (peerId !== undefined) guests.get(peerId)?.send(bytes);
			},
			close(ws: RelaySocket): void {
				if (ws.data.role !== "guest") return;
				guests.delete(ws.data.peerId);
				host?.send(JSON.stringify({ t: "peer-left", peer: ws.data.peerId }));
			},
		},
	});
	cleanups.push(() => server.stop(true));
	return `ws://localhost:${server.port}`;
}

const cleanups: (() => void)[] = [];
beforeEach(installTestCollabHome);
afterEach(async () => {
	await runDeferred();
	for (const cleanup of cleanups.splice(0)) cleanup();
	uninstallTestCollabHome();
});

function userMessage(id: string, parentId: string | null, content: string): ReplicatedEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-09-13T00:00:00Z",
		message: { role: "user", content, timestamp: 0 },
	};
}

/** A user message entry carrying an arbitrary `blob` field beside empty content. */
function blobEntry(id: string, parentId: string | null, blob: unknown, content = ""): ReplicatedEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-09-13T00:00:00Z",
		message: { role: "user", content, timestamp: 0, blob },
	} as unknown as ReplicatedEntry;
}

/** 17 MiB of size living in one object key, which no string/array pass may drop. */
const giantKeyBlob = () => ({ ["k".repeat(17 * MiB)]: 1 });

function expectBounded(value: unknown): void {
	expect(replicationByteLength(value) ?? Infinity).toBeLessThanOrEqual(MAX_REPLICATED_PAYLOAD_BYTES);
}

/** The bounded entry/event, after checking its JSON is exactly what the frame would carry. */
function bound<T extends ReplicatedEntry | AgentSessionEvent>(value: T): T {
	const result =
		"id" in value && "parentId" in value
			? serializeReplicatedEntry(value as ReplicatedEntry)
			: serializeReplicatedEvent(value as AgentSessionEvent);
	expect(result.json).toBe(JSON.stringify(result.value));
	return result.value as T;
}

/**
 * Host `entries` (or a real manager) over a real relay and collect a guest's
 * snapshot train; a relay close fails with its reason instead of stalling.
 */
async function snapshotTrain(source: SessionManager | readonly SessionEntry[]) {
	const url = startTestRelay();
	const statusMessages: string[] = [];
	const sessionManager =
		source instanceof SessionManager
			? source
			: {
					getSessionId: () => "sess-big",
					getCwd: () => "/tmp",
					getEntry: (id: string) => source.find(entry => entry.id === id),
					snapshotForReplication: () => ({ header: sessionHeader("sess-big"), entries: source }),
					onEntryAppended: undefined,
				};
	const host = await startHost(
		hostContext({ sessionManager, showStatus: (msg: string) => statusMessages.push(msg) }),
		{},
		url,
	);
	const frames: CollabFrame[] = [];
	const done = Promise.withResolvers<void>();
	const guest = await joinRawGuest(host.link, {
		onFrame: frame => {
			frames.push(frame);
			if (frame.t === "snapshot-chunk" && frame.final) done.resolve();
		},
	});
	guest.socket.onClose = reason => done.reject(new Error(`snapshot train aborted by relay close: ${reason}`));
	await done.promise;
	expect(statusMessages.some(msg => msg.includes("reconnecting"))).toBe(false);
	const entries = frames.flatMap(f => (f.t === "snapshot-chunk" ? f.entries : []));
	return { frames, entries, entry: (id: string) => entries.find(entry => entry.id === id) };
}

/** The replica a guest walks: its branch must stay connected across substituted entries. */
function replicaBranch(entries: readonly SessionEntry[]): string[] {
	const replica = SessionManager.inMemory();
	for (const entry of entries) replica.ingestReplicatedEntry(entry);
	return replica.getBranch().map(entry => entry.id);
}

describe("collab snapshot trains over a real relay", () => {
	it("ships a 5 MB entry head-truncated without disconnecting the host (#3739)", async () => {
		const entries = [userMessage("small-1", null, "hi"), userMessage("big-1", "small-1", "x".repeat(5 * MiB))];
		const { frames, entry } = await snapshotTrain(entries);
		expect(frames.find(f => f.t === "welcome")).toMatchObject({ entryCount: 2 });
		const big = entry("big-1");
		if (big?.type !== "message" || big.message.role !== "user" || typeof big.message.content !== "string") {
			throw new Error("expected the shrunk big user message");
		}
		expect(big.message.content.length).toBeLessThan(MiB / 2);
		expect(big.message.content).toContain("chars elided for collab session");
	});

	it("terminates the train and substitutes a typed placeholder for an unshrinkable entry (#11433)", async () => {
		const { entries, entry } = await snapshotTrain([
			userMessage("small-1", null, "hi"),
			blobEntry("huge-key-1", "small-1", giantKeyBlob()),
		]);
		expect(entry("huge-key-1")).toMatchObject({
			type: "custom_message",
			customType: COLLAB_ENTRY_OMITTED_CUSTOM_TYPE,
			parentId: "small-1",
			display: true,
		});
		expect(replicaBranch(entries)).toEqual(["small-1", "huge-key-1"]);
	});

	it("degrades a too-deep entry from a real SessionManager instead of aborting the train (#11433)", async () => {
		// The real manager makes the host serialize live entries itself, where a copy used to throw.
		let deep: unknown = "leaf";
		for (let i = 0; i < 50_000; i++) deep = { next: deep };
		const manager = SessionManager.inMemory();
		manager.ingestReplicatedEntry(userMessage("small-1", null, "hi"));
		manager.ingestReplicatedEntry(blobEntry("deep-1", "small-1", deep, "probe"));

		const { entries, entry } = await snapshotTrain(manager);
		// The too-deep branch is elided; the entry keeps its identity rather than becoming a placeholder.
		const shipped = entry("deep-1");
		expect(shipped).toMatchObject({ type: "message", parentId: "small-1" });
		expect(JSON.stringify(shipped)).toContain("deeper levels elided for collab session");
		expectBounded(shipped);
		expect(replicaBranch(entries)).toEqual(["small-1", "deep-1"]);
	});

	it("strips images from the guest's snapshot without touching the host's live entry", async () => {
		// 25 MB of filler pushes the snapshot past the host's 24 MB welcome threshold.
		const manager = SessionManager.inMemory();
		manager.ingestReplicatedEntry(userMessage("filler-1", null, "x".repeat(25 * MiB)));
		const image: ImageContent = { type: "image", data: "iVBORw0KGgo", mimeType: "image/png" };
		const content = [{ type: "text" as const, text: "look" }, image];
		manager.ingestReplicatedEntry({
			type: "message",
			id: "image-1",
			parentId: "filler-1",
			timestamp: "2026-09-13T00:00:01Z",
			message: { role: "user", content, timestamp: 0 },
		});

		const { entries, entry } = await snapshotTrain(manager);
		expect(entries.map(e => e.id)).toEqual(["filler-1", "image-1"]);
		expect(entry("image-1")).toMatchObject({ message: { content: [{ type: "text", text: "look" }] } });
		// The host reads live entries without a copy: an in-place strip would edit its own transcript.
		expect(manager.getEntry("image-1")).toMatchObject({ message: { content } });
	});
});

describe("serializeReplicatedEntry (#11433)", () => {
	it("passes an entry that already fits through verbatim", () => {
		const serialized = JSON.stringify(bound(userMessage("m1", null, "hi")));
		expect(serialized).toBe(JSON.stringify(userMessage("m1", null, "hi")));
		expect(serialized).not.toContain(COLLAB_ENTRY_OMITTED_CUSTOM_TYPE);
	});

	it("clips a payload of many short strings by eliding array items", () => {
		// No individual string crosses the final pass's floor, so the array itself must be clipped.
		const content = Array.from({ length: 100_000 }, (_, i) => ({ type: "text", text: `block-${i}` }));
		const entry = {
			...userMessage("m1", null, ""),
			message: { role: "toolResult", content, timestamp: 0 },
		} as unknown as ReplicatedEntry;
		expect(replicationByteLength(entry) ?? 0).toBeGreaterThan(MAX_REPLICATED_PAYLOAD_BYTES);
		const shrunk = bound(entry);
		expectBounded(shrunk);
		expect(JSON.stringify(shrunk)).toContain("items elided for collab session");
	});

	it.each([
		["one giant object key", giantKeyBlob],
		["the number of its keys", () => Object.fromEntries(Array.from({ length: 200_000 }, (_, i) => [`k${i}`, i]))],
	])("replaces an entry whose size lives in %s with a placeholder keeping its identity", (_, blob) => {
		const shrunk = bound(blobEntry("m1", "parent-1", blob()));
		expect(shrunk).toMatchObject({
			type: "custom_message",
			customType: COLLAB_ENTRY_OMITTED_CUSTOM_TYPE,
			id: "m1",
			parentId: "parent-1",
		});
		expectBounded(shrunk);
	});

	it("degrades a 50,000-deep entry instead of blowing the stack", () => {
		// The engine's own JSON.stringify/structuredClone throw at ~40,000 levels.
		let deep: unknown = "leaf";
		for (let i = 0; i < 50_000; i++) deep = { a: deep };
		const shrunk = bound(blobEntry("m3", "parent-3", deep));
		expectBounded(shrunk);
		expect((JSON.parse(JSON.stringify(shrunk)) as SessionEntry).id).toBe("m3");
	});

	it("measures the ceiling in UTF-8 bytes, not UTF-16 code units", () => {
		const entry = userMessage("m4", null, "中".repeat(400_000));
		const json = JSON.stringify(entry);
		expect(json.length).toBeLessThanOrEqual(MAX_REPLICATED_PAYLOAD_BYTES);
		expect(Buffer.byteLength(json, "utf8")).toBeGreaterThan(MAX_REPLICATED_PAYLOAD_BYTES);
		expectBounded(bound(entry));
	});

	it("degrades a cyclic payload to a marker, keeping the rest of its shape", () => {
		const cyclic: Record<string, unknown> = { id: "m5" };
		cyclic.self = cyclic;
		const entry = blobEntry("m5", null, cyclic);
		// Unmeasurable, which is what routes it through the walk rather than returning it by reference.
		expect(replicationByteLength(entry)).toBeNull();
		const shrunk = bound(entry);
		expectBounded(shrunk);
		expect(shrunk).toMatchObject({
			type: "message",
			id: "m5",
			message: { blob: { id: "m5", self: expect.stringContaining("cyclic reference elided for collab session") } },
		});
	});
});

describe("serializeReplicatedEvent (#11433)", () => {
	const toolEnd = (result: unknown) =>
		({ type: "tool_execution_end", toolCallId: "call-1", toolName: "read", result }) as unknown as AgentSessionEvent;

	it("passes a fitting event through and shrinks one whose size lives in a string leaf", () => {
		const fitting = bound({ type: "agent_end", messages: [] } as unknown as AgentSessionEvent);
		expect(JSON.stringify(fitting)).toBe('{"type":"agent_end","messages":[]}');
		const shrunk = bound(toolEnd({ text: "x".repeat(8 * MiB) }));
		expect(shrunk.type).toBe("tool_execution_end");
		expectBounded(shrunk);
	});

	it("replaces an unshrinkable event with a warning notice naming the omitted type", () => {
		// A notice never enters agent state or the model context, so it cannot diverge the guest's conversation.
		const shrunk = bound(toolEnd(giantKeyBlob()));
		expect(shrunk).toMatchObject({
			type: "notice",
			level: "warning",
			message: expect.stringContaining("tool_execution_end"),
		});
		expectBounded(shrunk);
	});
});

describe("copyForReplication JSON contract (PR #11999 review)", () => {
	it("preserves own __proto__ keys as data instead of mutating the clone's prototype", () => {
		const value: Record<string, unknown> = Object.create(null);
		Object.defineProperty(value, "__proto__", {
			value: { injected: true },
			writable: true,
			enumerable: true,
			configurable: true,
		});
		value.normal = "metadata";

		const copy = copyForReplication(value) as Record<string, unknown>;
		expect(Object.getPrototypeOf(copy)).toBe(null);
		expect(Object.hasOwn(copy, "__proto__")).toBe(true);
		expect(JSON.stringify(copy)).toBe('{"__proto__":{"injected":true},"normal":"metadata"}');
		// One level down, exactly where an extension payload would carry it.
		const nested = copyForReplication({ details: value }) as { details: Record<string, unknown> };
		expect(Object.hasOwn(nested.details, "__proto__")).toBe(true);
		expect(JSON.stringify(nested.details)).toContain("injected");
	});

	it("honors own toJSON on snapshot leaves instead of walking them as empty objects", () => {
		const copy = copyForReplication({ details: { at: new Date("2026-09-13T12:00:00.000Z"), label: "x" } });
		expect(JSON.stringify(copy)).toBe('{"details":{"at":"2026-09-13T12:00:00.000Z","label":"x"}}');
		expect(replicationByteLength(copy)).not.toBe(null);
	});
});

describe("boundQueuedMessages", () => {
	type Queue = { steering: string[]; followUp: string[]; liveSteered: number };
	const CUT_MARKER = /^…\[\d+ items elided for collab session\]$/;
	const encoded = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
	const cutLists = (bounded: Queue) => [...bounded.steering, ...bounded.followUp].some(text => CUT_MARKER.test(text));
	const MAX = MAX_QUEUED_MESSAGES_BYTES;

	/**
	 * Texts of 2000 characters, the last of `padded` extended, that encode to exactly `bytes`: split over both lists,
	 * or all in steering beside the fixed `followUp`.
	 */
	function queueEncodingTo(bytes: number, padded: "steering" | "followUp", followUp?: string[]): Queue {
		const queue: Queue = { steering: [], followUp: followUp ?? [], liveSteered: 0 };
		for (let i = 0; encoded(queue) + 2003 <= bytes; i++) {
			(followUp === undefined && i % 2 === 1 ? queue.followUp : queue.steering).push("x".repeat(2000));
		}
		const list = queue[padded];
		list[list.length - 1] += "x".repeat(bytes - encoded(queue));
		return queue;
	}

	it.each([
		["ASCII pastes", "x".repeat(10_000)],
		["CJK pastes, 3 bytes a code unit", "漢".repeat(10_000)],
		["control characters, 6 bytes a code unit once escaped", "\u0007".repeat(10_000)],
		["lone surrogates, 6 bytes a code unit once escaped", "\ud800".repeat(10_000)],
		["emoji, 4 bytes for two code units", "😀".repeat(5_000)],
		["one-character chips", "y"],
		["empty chips, which an attachment-only prompt leaves", ""],
	])("bounds the encoded lists of a queue of %s", (_name, text) => {
		const many = Array.from({ length: 50_000 }, () => text);
		const bounded = boundQueuedMessages({ steering: many, followUp: many, liveSteered: 30_000 });

		expect(encoded(bounded)).toBeLessThanOrEqual(MAX);
		expect(bounded.steering.at(-1)).toMatch(CUT_MARKER);
		expect(bounded.followUp.at(-1)).toMatch(CUT_MARKER);
		// Of the steering entries the agent took, only those still listed count.
		expect(bounded.liveSteered).toBe(bounded.steering.length - 1);
	});

	it("sends a queue as it is while its encoding fits the limit, and cuts it from the first byte over", () => {
		for (const padded of ["steering", "followUp"] as const) {
			for (let bytes = MAX - 3; bytes <= MAX + 3; bytes++) {
				const queue = queueEncodingTo(bytes, padded);
				expect(encoded(queue)).toBe(bytes);
				const bounded = boundQueuedMessages(queue);
				if (bytes <= MAX) {
					expect(bounded).toEqual(queue);
				} else {
					expect(encoded(bounded)).toBeLessThanOrEqual(MAX);
					expect(cutLists(bounded)).toBe(true);
				}
			}
		}
	});

	it("keeps a follow-up's marker inside the limit when steering all but fills it", () => {
		// The follow-up text cannot fit beside steering; the room for its marker has to come out of steering.
		const followUp = ["follow up".repeat(20)];
		for (let bytes = MAX - 150; bytes <= MAX + 3; bytes++) {
			const queue = queueEncodingTo(bytes, "steering", followUp);
			const bounded = boundQueuedMessages(queue);
			expect(encoded(bounded)).toBeLessThanOrEqual(MAX);
			if (bytes <= MAX) expect(bounded).toEqual(queue);
			else expect(bounded.followUp.length).toBeGreaterThan(0);
		}
	});

	it("serves steering first, leaving a follow-up list its marker alone", () => {
		const pastes = Array.from({ length: 300 }, () => "x".repeat(10_000));
		const bounded = boundQueuedMessages({ steering: pastes, followUp: pastes.slice(0, 5), liveSteered: 2 });

		expect(bounded.followUp).toEqual(["…[5 items elided for collab session]"]);
		expect(bounded.liveSteered).toBe(2);
	});

	it("keeps one worst-case text whole: a clipped text always fits the limit", () => {
		const bounded = boundQueuedMessages({ steering: ["\u0007".repeat(100_000)], followUp: [], liveSteered: 0 });

		expect(bounded.steering).toHaveLength(1);
		expect(bounded.steering[0]).not.toMatch(CUT_MARKER);
		expect(encoded(bounded)).toBeLessThanOrEqual(MAX);
	});
});
