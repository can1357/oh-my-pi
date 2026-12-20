import { afterEach, describe, expect, it, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { findFreeCdpPort } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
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
import { RELAY_RESTART_PATH } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/protocol";
import * as dirs from "@oh-my-pi/pi-utils/dirs";
import type { FromNativeHost, ToNativeHost } from "../../../browser-relay/extension/messages";
import { discoverRelayEndpoints } from "../../src/tools/browser/relay/discovery";
import { extensionIdForPath } from "../../src/tools/browser/relay/extension-files";
import * as wslNetworking from "../../src/tools/browser/relay/wsl-networking";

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

interface Harness {
	send(message: ToNativeHost): void;
	disconnect(): void;
	received: FromNativeHost[];
	waitFor(
		type: FromNativeHost["t"],
		from?: number,
		match?: (message: FromNativeHost) => boolean,
	): Promise<FromNativeHost>;
	done: Promise<void>;
	spawnedIn: string[];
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
		log: () => {},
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

/** Register `count` omp installs in a throwaway registry, the only extensions a relay admits; returns their ids. */
async function registeredExtensionIds(count: number): Promise<string[]> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-installs-"));
	const registryFile = path.join(dir, "installs.json");
	const installs = Array.from({ length: count }, (_, i) => ({
		dir: path.join(dir, `extension-${i}`),
		ompVersion: null,
		writtenAt: 1,
	}));
	await Bun.write(registryFile, JSON.stringify({ installs }));
	const registry = spyOn(dirs, "getBrowserRelayInstallRegistryFile").mockReturnValue(registryFile);
	cleanups.push(async () => {
		registry.mockRestore();
		await fs.rm(dir, { recursive: true, force: true });
	});
	return installs.map(row => extensionIdForPath(row.dir));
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
		// The follower reaches the leader's relay over its `/ext` socket, which admits only registered installs.
		const [firstId, secondId] = await registeredExtensionIds(2);
		const port = await findFreeCdpPort();
		const cdpUrl = relayURL(port);
		const first = await linkedHost(port, "first", firstId);
		expect(await waitForRelayExtension(cdpUrl)).toBe("ready");
		const leader = await relayInstance(port);

		const second = await linkedHost(port, "second", secondId);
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
