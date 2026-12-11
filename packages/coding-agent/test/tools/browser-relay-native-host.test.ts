import { afterEach, describe, expect, it, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { findFreeCdpPort } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import type { RelayBridge, RelaySocket } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/bridge";
import {
	encodeNativeFrame,
	NATIVE_FRAME_LIMIT,
	NativeFrameReader,
	type NativeHostIo,
	serveNativeHost,
	spawnRpcChild,
} from "@oh-my-pi/pi-coding-agent/tools/browser/relay/native-host";
import { resolveSessionCwd } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/panel-sessions";
import { requestRelayRestart, waitForRelayExtension } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/probe";
import { RELAY_RESTART_PATH, type TabSnapshot } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/protocol";
import { logger } from "@oh-my-pi/pi-utils";
import * as dirs from "@oh-my-pi/pi-utils/dirs";
import type { FromNativeHost, ToNativeHost } from "../../../browser-relay/extension/messages";
import { discoverRelayEndpoints } from "../../src/tools/browser/relay/discovery";
import * as wslNetworking from "../../src/tools/browser/relay/wsl-networking";
import * as relayServer from "../../src/tools/browser/relay/server";

/**
 * Stand-in for `omp --mode rpc`: announces protocol v2, answers negotiation, echoes `echo` commands with the protocol
 * they were answered under, emits one oversized line (`big`) and one rpc_chunk-split frame (`chunked`), and exits 3
 * with a stderr note on `quit`.
 */
const FAKE_RPC = String.raw`
const out = line => Bun.write(Bun.stdout, line + "\n");
await out(JSON.stringify({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2] }));
let buffer = "";
let protocol = 1;
for await (const bytes of Bun.stdin.stream()) {
	buffer += new TextDecoder().decode(bytes);
	let newline;
	while ((newline = buffer.indexOf("\n")) >= 0) {
		const command = JSON.parse(buffer.slice(0, newline));
		buffer = buffer.slice(newline + 1);
		if (command.type === "negotiate_protocol") {
			protocol = 2;
			await out(JSON.stringify({ id: command.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } }));
		} else if (command.type === "echo") {
			await out(JSON.stringify({ type: "response", command: "echo", success: true, data: { cwd: process.cwd(), relay: process.env.PI_BROWSER_RELAY, protocol } }));
		} else if (command.type === "browser") {
			const response = await fetch(process.env.PI_PANEL_RELAY_URL + "/json/version");
			await out(JSON.stringify({ type: "response", command: "browser", data: { url: process.env.PI_PANEL_RELAY_URL, status: response.status } }));
		} else if (command.type === "big") {
			await out(JSON.stringify({ type: "message_update", text: "é".repeat(600_000) }));
		} else if (command.type === "chunked") {
			const json = JSON.stringify({ type: "response", command: "get_entries", success: true, data: "x".repeat(1_200_000) });
			const bytes = Buffer.from(json);
			const size = 256 * 1024;
			const count = Math.ceil(bytes.length / size);
			for (let index = 0; index < count; index++) {
				const data = bytes.subarray(index * size, (index + 1) * size).toString("base64");
				await out(JSON.stringify({ type: "rpc_chunk", chunkId: "c1", index, count, byteLength: bytes.length, data }));
			}
		} else if (command.type === "quit") {
			process.stderr.write("fake rpc: bye\n");
			process.exit(3);
		}
	}
}
`;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// Keep the shared fixtures compatible with before-controls whose unextended protocol types lack `link`.
/** A frame as the extension sends it (H1): a relay envelope carries its link's number. */
type TaggedToNativeHost = ToNativeHost & { link?: number };
/** A host frame as the extension reads it (H1): `linked` carries the link's number. */
type TaggedFromNativeHost = FromNativeHost & { link?: number };

interface Harness {
	send(message: TaggedToNativeHost): void;
	disconnect(): void;
	received: FromNativeHost[];
	waitFor(
		type: FromNativeHost["t"],
		from?: number,
		match?: (message: FromNativeHost) => boolean,
	): Promise<FromNativeHost>;
	done: Promise<void>;
	spawnedIn: string[];
	/** What the host logged, in order. */
	logs: string[];
}

async function startHost(relayPort = 0, heartbeatTimeoutMs?: number): Promise<Harness> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-native-host-"));
	cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
	const script = path.join(dir, "fake-rpc.ts");
	await Bun.write(script, FAKE_RPC);

	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const input = new ReadableStream<Uint8Array>({
		start(c) {
			controller = c;
		},
	});
	const reader = new NativeFrameReader();
	const received: FromNativeHost[] = [];
	const waiters: { predicate: (message: FromNativeHost) => boolean; resolve: (message: FromNativeHost) => void }[] =
		[];
	const spawnedIn: string[] = [];
	const logs: string[] = [];
	const io: NativeHostIo = {
		input,
		write: bytes => {
			expect(bytes.byteLength - 4).toBeLessThanOrEqual(NATIVE_FRAME_LIMIT);
			for (const message of reader.push(bytes)) {
				const typed: FromNativeHost = JSON.parse(JSON.stringify(message));
				received.push(typed);
				for (const waiter of waiters.splice(0)) {
					if (waiter.predicate(typed)) waiter.resolve(typed);
					else waiters.push(waiter);
				}
			}
		},
		spawn: (cwd, relayUrl) => {
			spawnedIn.push(cwd);
			return spawnRpcChild([process.execPath, script], cwd, relayUrl);
		},
		relayPort,
		...(heartbeatTimeoutMs === undefined ? {} : { heartbeatTimeoutMs }),
		log: message => logs.push(message),
	};
	const done = serveNativeHost(io);
	return {
		send: message => {
			// Split each frame across two writes so the reader must reassemble it.
			const frame = encodeNativeFrame(message);
			controller.enqueue(frame.subarray(0, 3));
			controller.enqueue(frame.subarray(3));
		},
		disconnect: () => controller.close(),
		received,
		waitFor: (type, from = 0, match) => {
			const predicate = (message: FromNativeHost) => message.t === type && (!match || match(message));
			const hit = received.slice(from).find(predicate);
			if (hit) return Promise.resolve(hit);
			const { promise, resolve } = Promise.withResolvers<FromNativeHost>();
			waiters.push({ predicate, resolve });
			return promise;
		},
		done,
		spawnedIn,
		logs,
	};
}

const extensionId = "a".repeat(32);
const startChat = (host: Harness, cwd = os.tmpdir()) => host.send({ t: "open", extensionId, cwd });
const rpc = (host: Harness, type: string) => host.send({ t: "rpc", line: JSON.stringify({ type }) });
const relayURL = (port: number) => `http://127.0.0.1:${port}`;

async function linkedHost(port: number, instanceId: string, id = extensionId) {
	const host = await startHost(port);
	host.send({ t: "link", extensionId: id });
	await link(host, instanceId);
	return host;
}

function rpcLines(received: FromNativeHost[]): string[] {
	const lines: string[] = [];
	let chunks = "";
	for (const message of received) {
		if (message.t === "rpc") lines.push(message.line);
		else if (message.t === "chunk") {
			chunks += message.data;
			if (message.last) {
				lines.push(chunks);
				chunks = "";
			}
		}
	}
	return lines;
}

describe("native host", () => {
	it("relays rpc lines both ways, chunks oversized ones and reports the child's exit", async () => {
		const host = await startHost();
		const cwd = await fs.realpath(os.tmpdir());
		startChat(host, cwd);
		const ready = await host.waitFor("ready");
		expect(ready).toMatchObject({ t: "ready", pid: expect.any(Number) });
		expect(host.spawnedIn).toEqual([cwd]);

		rpc(host, "echo");
		await host.waitFor("rpc", 0, message => message.t === "rpc" && message.line.includes('"command":"echo"'));
		rpc(host, "big");
		await host.waitFor("chunk", 0, message => message.t === "chunk" && message.last);
		rpc(host, "chunked");
		rpc(host, "quit");
		const exit = await host.waitFor("exit");
		await host.done;

		expect(exit).toEqual({ t: "exit", code: 3, stderr: "fake rpc: bye\n" });
		const lines = rpcLines(host.received).map(line => JSON.parse(line));
		// The child's ready line passes through; the host's own negotiation response does not.
		expect(lines.map(line => (line.type === "response" ? line.command : line.type))).toEqual([
			"ready",
			"echo",
			"message_update",
			"get_entries",
		]);
		// Sent without waiting for the child's ready line, yet answered under v2: the host negotiates first.
		expect(lines[1].data).toEqual({ cwd, relay: "only", protocol: 2 });
		expect(lines[2].text).toBe("é".repeat(600_000));
		expect(lines[3].data).toBe("x".repeat(1_200_000));
		const chunkIds = new Set(host.received.flatMap(message => (message.t === "chunk" ? [message.id] : [])));
		expect(chunkIds.size).toBe(2);
	}, 20_000);

	it("stops the child when the extension disconnects", async () => {
		const host = await startHost();
		startChat(host);
		await host.waitFor("ready");
		host.disconnect();
		await host.done;
		expect(host.received.some(message => message.t === "exit")).toBe(false);
	}, 20_000);

	it("keeps the child alive while the extension pings, and stops it when the pings stop", async () => {
		const host = await startHost(0, 700);
		startChat(host);
		await host.waitFor("ready");
		// Heartbeats keep the watchdog quiet.
		for (let i = 0; i < 3; i++) {
			await new Promise(resolve => setTimeout(resolve, 400));
			host.send({ t: "ping" });
		}
		// Once they stop, the watchdog kills the child without any port disconnect, and the host reports the exit.
		await host.done;
		expect(host.received.some(message => message.t === "exit")).toBe(true);
	}, 20_000);

	it("keeps the child of a worker that never pings", async () => {
		// Extension workers from before the heartbeat send no pings; the watchdog must not end their sessions.
		const host = await startHost(0, 200);
		startChat(host);
		await host.waitFor("ready");
		// Real time, like the ping test above: the watchdog races a spawned child's real I/O. Five timeouts' worth.
		await Bun.sleep(1_000);
		expect(host.received.some(message => message.t === "exit")).toBe(false);
		host.disconnect();
		await host.done;
	}, 20_000);

	it("refuses a missing directory without spawning", async () => {
		const host = await startHost();
		const missing = path.join(os.tmpdir(), `omp-missing-${Date.now()}`);
		startChat(host, missing);
		await host.done;
		expect(host.spawnedIn).toEqual([]);
		expect(host.received).toEqual([{ t: "exit", code: null, stderr: `directory not found: ${missing}` }]);
	});

	it("expands ~ to the home directory", () => {
		expect(resolveSessionCwd("~")).toBe(os.homedir());
		expect(resolveSessionCwd("")).toBe(os.homedir());
		expect(resolveSessionCwd("~/src/x")).toBe(path.join(os.homedir(), "src", "x"));
	});
});

const HELLO = {
	t: "hello",
	userAgent: "test",
	browserVersion: "Chrome/151.0.0.0",
	tabs: [],
	attachedTabIds: [],
	discardedTabsProtocol: 1,
} as const;

/** The `ompRelayInstance` of the relay answering on `port`. */
async function relayInstance(port: number): Promise<unknown> {
	const body: unknown = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
	return typeof body === "object" && body !== null ? Reflect.get(body, "ompRelayInstance") : undefined;
}

/** Links `host` as browser `instanceId` and says hello once the host reports a relay. */
async function link(host: Harness, instanceId: string, from = 0): Promise<void> {
	await host.waitFor("linked", from);
	host.send({ t: "relay", line: JSON.stringify({ ...HELLO, instanceId }) });
}

test("chat child discovers its browser over the chat port, not the terminal relay", async () => {
	const terminalPort = await findFreeCdpPort();
	const host = await startHost(terminalPort);
	startChat(host);
	await link(host, "panel-browser");
	rpc(host, "browser");
	const result = await host.waitFor(
		"rpc",
		0,
		frame => frame.t === "rpc" && frame.line.includes('"command":"browser"'),
	);
	if (result.t !== "rpc") throw new Error("expected RPC answer");
	const { data } = JSON.parse(result.line);
	expect(data.status).toBe(200);
	expect(new URL(data.url).port).not.toBe(String(terminalPort));
	rpc(host, "quit");
	await host.done;
	await expect(fetch(`${data.url}/json/version`)).rejects.toThrow();
});

async function discoveryFixture(mode?: "mirrored" | "nat" | "wsl1" | "unknown") {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-record-"));
	const registry = spyOn(dirs, "getBrowserRelayInstallRegistryFile").mockReturnValue(path.join(dir, "installs.json"));
	const networking = spyOn(wslNetworking, "getWslNetworkingMode").mockReturnValue(mode);
	cleanups.push(async () => {
		networking.mockRestore();
		registry.mockRestore();
		await fs.rm(dir, { recursive: true, force: true });
	});
	return (record: string) => path.join(dir, "endpoints", record);
}

test("local discovery ignores malformed records and returns live endpoints newest first", async () => {
	const record = await discoveryFixture();
	expect(await discoverRelayEndpoints()).toEqual([]);
	for (const [name, mtime] of [
		[`${process.pid}-9201`, 1],
		[`${process.pid}-9202`, 2],
		[`${process.pid}-65536`, 3],
		["not-an-endpoint", 4],
	] as const) {
		await Bun.write(record(name), "");
		await fs.utimes(record(name), mtime, mtime);
	}
	expect(await discoverRelayEndpoints()).toEqual([relayURL(9202), relayURL(9201)]);
});

test.skipIf(process.platform !== "linux").each([
	["mirrored", true],
	["nat", false],
	["wsl1", false],
	["unknown", true],
	[undefined, false],
] as const)("local relay discovery with WSL mode %s", async (mode, requireOwner) => {
	const record = await discoveryFixture(mode);
	const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
	cleanups.push(async () => {
		listener.stop(true);
	});
	const url = relayURL(listener.port);
	const parent = record(`${process.ppid}-${listener.port}`);
	await Bun.write(parent, "");
	expect(await discoverRelayEndpoints()).toEqual(requireOwner ? [] : [url]);
	await fs.unlink(parent);
	await Bun.write(record(`${process.pid}-${listener.port}`), "");
	expect(await discoverRelayEndpoints()).toEqual([url]);
});

test("terminal relay publishes its assigned port and retires it when Chrome disconnects", async () => {
	const before = new Set(await discoverRelayEndpoints());
	const host = await linkedHost(0, "dynamic-browser");
	const url = (await discoverRelayEndpoints()).find(endpoint => !before.has(endpoint));
	if (!url) throw new Error("relay did not publish an endpoint");
	expect(await waitForRelayExtension(url)).toBe("ready");
	host.disconnect();
	await host.done;
	expect(await discoverRelayEndpoints()).not.toContain(url);
});

describe("native host relay link", () => {
	it("serves the relay for the first browser, forwards the next one's, and hands over when the first leaves", async () => {
		const port = await findFreeCdpPort();
		const cdpUrl = relayURL(port);
		const first = await linkedHost(port, "first");
		expect(await waitForRelayExtension(cdpUrl)).toBe("ready");
		const leader = await relayInstance(port);

		const second = await linkedHost(port, "second", "b".repeat(32));
		// The follower's calls reach the leader's bridge and its answers come back over the follower's port.
		second.send({ t: "relay", line: JSON.stringify({ t: "call", id: 7, call: { op: "collabHosts" } }) });
		await second.waitFor(
			"relay",
			0,
			message => message.t === "relay" && message.line.includes('"t":"callResult","id":7'),
		);

		const mark = second.received.length;
		first.disconnect();
		await first.done;
		await second.waitFor("unlinked", mark);
		await link(second, "second", mark);
		expect(await waitForRelayExtension(cdpUrl)).toBe("ready");
		expect(await relayInstance(port)).not.toBe(leader);
		second.disconnect();
		await second.done;
		expect(await waitForRelayExtension(cdpUrl)).toBe("unreachable");
	}, 20_000);

	it("gives way only to a newer omp's restart, and then exits so Chrome starts the next host", async () => {
		const port = await findFreeCdpPort();
		const cdpUrl = relayURL(port);
		const host = await linkedHost(port, "browser");
		expect(await waitForRelayExtension(cdpUrl)).toBe("ready");

		expect(await requestRelayRestart(cdpUrl, { idleOnly: false })).toBe(false);
		const restart = await fetch(`${cdpUrl}${RELAY_RESTART_PATH}?version=999.0.0`, { method: "POST" });
		expect(restart.status).toBe(202);
		await host.done;
		expect(await waitForRelayExtension(cdpUrl)).toBe("unreachable");
	}, 20_000);
});

/** Resolves once `host` has received `count` `linked` frames. */
async function linkedTimes(host: Harness, count: number): Promise<void> {
	for (let from = 0, seen = 0; seen < count; seen++) {
		const linked = await host.waitFor("linked", from);
		from = host.received.indexOf(linked) + 1;
	}
}

/** Send `message` to `host` in a relay envelope, tagged with link `link` when given; returns the relay line. */
function sendRelay(host: Harness, message: object, link?: number): string {
	const line = JSON.stringify(message);
	host.send(link === undefined ? { t: "relay", line } : { t: "relay", line, link });
	return line;
}

/** Relay lines told apart by their tab id alone: an old link's, the current link's, and an untagged sentinel. */
const STALE = { t: "tabRemoved", tabId: 1 };
const CURRENT = { t: "tabRemoved", tabId: 2 };
const SENTINEL = { t: "tabRemoved", tabId: 3 };

const pageUrl = (page: string) => `https://example.com/${page}`;

/** Tab `tabId` of window 1 at page `page`, as a hello or a tab event shows it. */
function tabAt(tabId: number, page: string): TabSnapshot {
	return {
		tabId,
		url: pageUrl(page),
		title: page,
		active: false,
		discarded: false,
		windowId: 1,
		pinned: false,
		groupId: -1,
	};
}

/** The tabs `bridge` lists, as [tab id, url] by tab id: a page target id ends in its tab id (`PAGE<code>.<tabId>`). */
function listedTabs(bridge: RelayBridge): Array<[number, string]> {
	const tabs: Array<[number, string]> = [];
	for (const target of bridge.listTargets()) tabs.push([Number(target.id.split(".").at(-1)), target.url]);
	return tabs.sort(([a], [b]) => a - b);
}

/** Conditions a test waits on, checked whenever `check` runs. */
function conditions() {
	const waiting: Array<() => boolean> = [];
	return {
		check(): void {
			for (const holds of waiting.splice(0)) if (!holds()) waiting.push(holds);
		},
		/** Resolves once `done` holds. */
		until(done: () => boolean): Promise<void> {
			if (done()) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			waiting.push(() => {
				if (!done()) return false;
				resolve();
				return true;
			});
			return promise;
		},
	};
}

/** What a bridge hears on each extension socket. */
interface BridgeRecorder {
	/** The extension sockets, in the order they connected. */
	sockets: RelaySocket[];
	/** The lines the bridge received on its `index`-th socket, in order. */
	lines(index: number): string[];
	/** Resolves once `done` holds, checked after each socket and line the bridge receives. */
	until(done: () => boolean): Promise<void>;
}

/**
 * Record what `bridge` hears by wrapping its `extConnected` and `extMessage` in place, which the server and the host
 * call by property lookup. A line is recorded once the bridge handled it.
 */
function recordBridge(bridge: RelayBridge): BridgeRecorder {
	const sockets: RelaySocket[] = [];
	const received = new Map<RelaySocket, string[]>();
	const { check, until } = conditions();
	const extConnected = bridge.extConnected.bind(bridge);
	const extMessage = bridge.extMessage.bind(bridge);
	bridge.extConnected = (socket, extensionId) => {
		extConnected(socket, extensionId);
		sockets.push(socket);
		received.set(socket, []);
		check();
	};
	bridge.extMessage = (socket, raw) => {
		extMessage(socket, raw);
		received.get(socket)?.push(raw);
		check();
	};
	return { sockets, lines: index => received.get(sockets[index]!) ?? [], until };
}

/**
 * A relay the test serves on `port` (H3), so a host started there follows it, as the real-Chrome fixture's host does;
 * it records what its bridge hears.
 */
async function realLeader(port: number) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-leader-"));
	const logged: string[] = [];
	const server = relayServer.startRelayServer({
		port,
		group: false,
		installRegistryFile: path.join(dir, "installs.json"),
		log: message => logged.push(message),
	});
	cleanups.push(async () => {
		server.stop();
		await fs.rm(dir, { recursive: true, force: true });
	});
	return {
		bridge: server.bridge,
		recorder: recordBridge(server.bridge),
		/** How many hellos the bridge adopted: it logs each. */
		adopted: () => logged.filter(message => message === "extension connected").length,
	};
}

/** A host linked once to a relay, and what the relay received on each of the host's links. */
interface LinkedHost {
	host: Harness;
	/** The lines the relay received on link `link`'s socket or connection, in order. */
	lines(link: number): string[];
	/** Resolves once `done` holds, checked whenever the relay receives something. */
	until(done: () => boolean): Promise<void>;
	/** The relay drops link 1; resolves once the host linked again. */
	relink(): Promise<void>;
}

/** A host that leads on a free port (H4): the test records its in-process relay's bridge through a spy. */
async function leadingHost(): Promise<LinkedHost> {
	const port = await findFreeCdpPort();
	const recorders: BridgeRecorder[] = [];
	const start = relayServer.startRelayServer;
	const spy = spyOn(relayServer, "startRelayServer").mockImplementation(options => {
		const server = start(options);
		recorders.push(recordBridge(server.bridge));
		return server;
	});
	cleanups.push(async () => spy.mockRestore());
	const host = await startHost(port);
	host.send({ t: "link", extensionId });
	await linkedTimes(host, 1);
	const recorder = recorders[0];
	if (!recorder) throw new Error("the host did not lead");
	return {
		host,
		lines: link => recorder.lines(link - 1),
		until: recorder.until,
		async relink() {
			// The bridge retires the link's in-process socket; the host then leads its next link on the same server.
			recorder.sockets[0]!.close();
			await linkedTimes(host, 2);
		},
	};
}

/** A host that follows a fake leader (H2): a websocket server on `/ext` that records each connection's messages. */
async function followingHost(): Promise<LinkedHost> {
	const connections: Array<{ messages: string[]; close(): void }> = [];
	const byWs = new Map<object, { messages: string[]; close(): void }>();
	const { check, until } = conditions();
	const leader = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			if (new URL(request.url).pathname === "/ext" && server.upgrade(request)) return;
			return new Response(null, { status: 404 });
		},
		websocket: {
			open(ws) {
				const connection = { messages: [] as string[], close: () => ws.close() };
				connections.push(connection);
				byWs.set(ws, connection);
				check();
			},
			message(ws, message) {
				byWs.get(ws)?.messages.push(String(message));
				check();
			},
		},
	});
	cleanups.push(async () => {
		leader.stop(true);
	});
	const host = await startHost(leader.port!);
	host.send({ t: "link", extensionId });
	await linkedTimes(host, 1);
	await until(() => connections.length === 1);
	return {
		host,
		lines: link => connections[link - 1]?.messages ?? [],
		until,
		async relink() {
			// The leader closes the host's connection; the host cannot lead on the leader's port, so it follows again.
			connections[0]!.close();
			await linkedTimes(host, 2);
		},
	};
}

/**
 * The tab ids, ascending, that the chat relay of `host` lists at `/json/list` once its child found the relay ready:
 * a page target id ends in its tab id (`PAGE<code>.<tabId>`).
 */
async function chatTabIds(host: Harness): Promise<number[]> {
	rpc(host, "browser");
	const result = await host.waitFor(
		"rpc",
		0,
		frame => frame.t === "rpc" && frame.line.includes('"command":"browser"'),
	);
	if (result.t !== "rpc") throw new Error("expected RPC answer");
	const { data } = JSON.parse(result.line);
	// The chat's relay answers `/json/version` with 200 only once it adopted a hello.
	expect(data.status).toBe(200);
	const targets = (await (await fetch(`${data.url}/json/list`)).json()) as Array<{ id: string }>;
	return targets.map(target => Number(target.id.split(".").at(-1))).sort((a, b) => a - b);
}

describe("native host link numbers", () => {
	it.each([{ count: 0 }, { count: 1 }])(
		"drops an old link's tab event that reaches the new link's socket before its counted hello ($count)",
		async ({ count }) => {
			const port = await findFreeCdpPort();
			const leader = await realLeader(port);
			const host = await startHost(port);
			host.send({ t: "link", extensionId });
			await linkedTimes(host, 1);
			sendRelay(host, { ...HELLO, instanceId: "browser", tabs: [tabAt(5, "a"), tabAt(4, "four")] }, 1);
			await leader.recorder.until(() => leader.adopted() === 1);
			// D, a client of the leader's bridge, discovers the tabs.
			const seen: Array<{ method?: string; params?: { targetInfo?: { url?: string } } }> = [];
			const conn = leader.bridge.cdpConnected({ send: text => seen.push(JSON.parse(text)), close() {} });
			const discover = JSON.stringify({ id: 1, method: "Target.setDiscoverTargets", params: { discover: true } });
			leader.bridge.cdpMessage(conn, discover);
			// The relay drops link 1's socket, and the host links again: it reads every later frame under link 2.
			const relinked = seen.length;
			leader.recorder.sockets[0]!.close();
			await linkedTimes(host, 2);
			// An old link's frame, which the extension posted before it handled `unlinked`.
			sendRelay(host, { t: "tabUpdated", tab: tabAt(5, "old") }, 1);
			if (count === 1) {
				sendRelay(host, { t: "tabUpdated", tab: tabAt(5, "mid") }, 2);
				sendRelay(host, { t: "tabUpdated", tab: tabAt(5, "new") }, 2);
			}
			sendRelay(host, { t: "tabCreated", tab: tabAt(9, "nine") }, 2);
			const tabs = [tabAt(5, "new"), tabAt(4, "four")];
			sendRelay(host, { ...HELLO, instanceId: "browser", tabs, tabEventsBeforeSnapshot: count }, 2);
			await leader.recorder.until(() => leader.adopted() === 2);
			expect(listedTabs(leader.bridge)).toEqual([
				[4, pageUrl("four")],
				[5, pageUrl("new")],
				[9, pageUrl("nine")],
			]);
			if (count === 1) {
				const changes = seen.slice(relinked).filter(frame => frame.method === "Target.targetInfoChanged");
				const urls = changes.map(frame => frame.params?.targetInfo?.url);
				expect(urls.filter(url => url === pageUrl("mid") || url === pageUrl("old"))).toEqual([]);
			}
			host.disconnect();
			await host.done;
		},
		20_000,
	);

	it("drops an old link's hello that reaches the new link's socket, so the new link's counted hello keeps its newer tabs", async () => {
		const port = await findFreeCdpPort();
		const leader = await realLeader(port);
		const host = await startHost(port);
		host.send({ t: "link", extensionId });
		await linkedTimes(host, 1);
		// The extension is still building link 1's hello when the relay drops link 1's socket.
		await leader.recorder.until(() => leader.recorder.sockets.length === 1);
		leader.recorder.sockets[0]!.close();
		await linkedTimes(host, 2);
		// U's worker posts that hello, since it has not handled `unlinked` yet.
		sendRelay(host, { ...HELLO, instanceId: "browser", tabs: [tabAt(5, "a")] }, 1);
		sendRelay(host, { t: "tabUpdated", tab: tabAt(5, "b") }, 2);
		sendRelay(host, { t: "tabCreated", tab: tabAt(9, "nine") }, 2);
		const hello = { ...HELLO, instanceId: "browser", tabs: [tabAt(5, "b")], tabEventsBeforeSnapshot: 1 };
		const line = sendRelay(host, hello, 2);
		await leader.recorder.until(() => leader.recorder.lines(1).includes(line));
		expect(listedTabs(leader.bridge)).toEqual([
			[5, pageUrl("b")],
			[9, pageUrl("nine")],
		]);
		host.disconnect();
		await host.done;
	}, 20_000);

	it.each([{ cell: "tagged" }, { cell: "malformed link" }])(
		"forwards only the current link's tagged frames in lead mode ($cell)",
		async ({ cell }) => {
			const { host, lines, until, relink } = await leadingHost();
			const hello = sendRelay(host, { ...HELLO, instanceId: "browser" }, 1);
			await until(() => lines(1).includes(hello));
			await relink();
			sendRelay(host, STALE, 1);
			const current = sendRelay(host, CURRENT, 2);
			if (cell === "malformed link") {
				// A link number that is not a positive integer, which no extension sends.
				const malformed = { t: "relay", line: JSON.stringify({ t: "tabRemoved", tabId: 4 }), link: "2" };
				host.send(malformed as unknown as TaggedToNativeHost);
			}
			const sentinel = sendRelay(host, SENTINEL);
			await until(() => lines(2).includes(sentinel));
			const linked = host.received.filter(message => message.t === "linked") as TaggedFromNativeHost[];
			expect(linked.map(message => message.link)).toEqual([1, 2]);
			expect(lines(2)).toEqual([current, sentinel]);
			if (cell === "malformed link") {
				const ignored = host.logs.filter(message => message.startsWith("ignoring malformed message"));
				expect(ignored).toEqual([expect.stringContaining('"link":"2"')]);
			}
			host.disconnect();
			await host.done;
		},
		20_000,
	);

	it("forwards only the current link's tagged frames in follow mode", async () => {
		const { host, lines, until, relink } = await followingHost();
		await relink();
		sendRelay(host, STALE, 1);
		const current = sendRelay(host, CURRENT, 2);
		const sentinel = sendRelay(host, SENTINEL);
		await until(() => lines(2).includes(sentinel));
		const linked = host.received.filter(message => message.t === "linked") as TaggedFromNativeHost[];
		expect(linked.map(message => message.link)).toEqual([1, 2]);
		expect(lines(2)).toEqual([current, sentinel]);
		host.disconnect();
		await host.done;
	}, 20_000);

	const chatFrames: Array<{ frame: string; link?: number; status: number }> = [
		{ frame: "tagged 1", link: 1, status: 200 },
		{ frame: "untagged", status: 200 },
		{ frame: "tagged 2", link: 2, status: 503 },
	];
	it.each(chatFrames)(
		"links a chat port as link 1 and forwards only its link-1 or untagged frames ($frame)",
		async ({ link, status }) => {
			const host = await startHost();
			startChat(host);
			const linked = (await host.waitFor("linked")) as TaggedFromNativeHost;
			sendRelay(host, { ...HELLO, instanceId: "panel-browser" }, link);
			rpc(host, "browser");
			const result = await host.waitFor(
				"rpc",
				0,
				frame => frame.t === "rpc" && frame.line.includes('"command":"browser"'),
			);
			if (result.t !== "rpc") throw new Error("expected RPC answer");
			expect(linked.link).toBe(1);
			// The chat's relay answers `/json/version` with 200 only once it adopted a hello.
			expect(JSON.parse(result.line).data.status).toBe(status);
			rpc(host, "quit");
			await host.done;
		},
		20_000,
	);

	// Tabs 1 and 5: the count skips the 1,001 events sent before the tab read, so tab 5's later creation still applies.
	it("keeps the hello's count across the bound before a chat link's hello", async () => {
		const debug = spyOn(logger, "debug").mockImplementation(() => {});
		cleanups.push(async () => debug.mockRestore());
		const host = await startHost();
		startChat(host);
		await host.waitFor("linked");
		for (let sent = 0; sent < 1_001; sent++) sendRelay(host, { t: "tabUpdated", tab: tabAt(1, "one") }, 1);
		sendRelay(host, { t: "tabCreated", tab: tabAt(5, "five") }, 1);
		const hello = { ...HELLO, instanceId: "panel-browser", tabs: [tabAt(1, "one")], tabEventsBeforeSnapshot: 1_001 };
		sendRelay(host, hello, 1);
		const tabIds = await chatTabIds(host);
		rpc(host, "quit");
		await host.done;
		expect(tabIds).toEqual([1, 5]);
		expect(
			debug.mock.calls
				.filter(([message]) => message === "browser relay: dropping early extension events")
				.map(([, data]) => data),
		).toEqual([expect.objectContaining({ tabEvents: 1_000, otherEvents: 0 })]);
		expect(debug.mock.calls.filter(([message]) => message === "browser relay: lost early extension events")).toEqual(
			[],
		);
	}, 20_000);

	// Tabs 1 and 5: tab 2's dropped removal retires the tab the hello still lists, and the bound event creates tab 5.
	it("keeps a removal dropped at the bound before a chat link's hello", async () => {
		const debug = spyOn(logger, "debug").mockImplementation(() => {});
		cleanups.push(async () => debug.mockRestore());
		const host = await startHost();
		startChat(host);
		await host.waitFor("linked");
		for (let sent = 0; sent < 999; sent++) sendRelay(host, { t: "tabUpdated", tab: tabAt(1, "one") }, 1);
		sendRelay(host, { t: "tabRemoved", tabId: 2 }, 1);
		// The 1,001st event hits the bound and stays in the new buffer, so tab 5 must be created.
		sendRelay(host, { t: "tabCreated", tab: tabAt(5, "five") }, 1);
		const tabs = [tabAt(1, "one"), tabAt(2, "two")];
		sendRelay(host, { ...HELLO, instanceId: "panel-browser", tabs, tabEventsBeforeSnapshot: 999 }, 1);
		const tabIds = await chatTabIds(host);
		rpc(host, "quit");
		await host.done;
		expect(tabIds).toEqual([1, 5]);
		expect(
			debug.mock.calls
				.filter(([message]) => message === "browser relay: dropping early extension events")
				.map(([, data]) => data),
		).toEqual([expect.objectContaining({ tabEvents: 1_000, otherEvents: 0 })]);
		expect(
			debug.mock.calls
				.filter(([message]) => message === "browser relay: lost early extension events")
				.map(([, data]) => data),
		).toEqual([expect.objectContaining({ tabEvents: 1, otherEvents: 0 })]);
	}, 20_000);

	it.each([{ mode: "lead" }, { mode: "follow" }])(
		"forwards an older extension's untagged frames to the current link ($mode)",
		async ({ mode }) => {
			const { host, lines, until, relink } = mode === "lead" ? await leadingHost() : await followingHost();
			if (mode === "lead") {
				const hello = sendRelay(host, { ...HELLO, instanceId: "browser" });
				await until(() => lines(1).includes(hello));
			}
			await relink();
			const frames = [sendRelay(host, CURRENT), sendRelay(host, SENTINEL)];
			await until(() => lines(2).includes(frames[1]!));
			expect(lines(2)).toEqual(frames);
			host.disconnect();
			await host.done;
		},
		20_000,
	);
});
