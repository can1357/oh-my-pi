import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { IpcConnection, type IpcListenOptions, IpcServer, ipcEndpoint } from "../native/index.js";
import { failureOf, useTempDirs } from "./helpers/tnatives1";

const isWindows = process.platform === "win32";
const LINES = { framing: "lines" } as const;
const tempDir = useTempDirs();
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const freshEndpoint = () => ipcEndpoint(tempDir("pi-ipc-"), `ep-${process.pid}`);

async function listen(
	endpoint: string,
	options: IpcListenOptions,
	onConnection: (connection: IpcConnection) => void,
): Promise<IpcServer> {
	const server = await IpcServer.listen(endpoint, options, onConnection);
	cleanups.push(() => server.close());
	return server;
}

async function connect(endpoint: string, framing: "lines" | "raw" = "lines"): Promise<IpcConnection> {
	const connection = await IpcConnection.connect(endpoint, { framing });
	cleanups.push(() => connection.destroy());
	return connection;
}

/** A lines client and the server side of its connection. */
async function pair(options: IpcListenOptions = LINES) {
	const endpoint = freshEndpoint();
	const accepted = Promise.withResolvers<IpcConnection>();
	await listen(endpoint, options, connection => accepted.resolve(connection));
	const client = await connect(endpoint);
	return { client, accepted: accepted.promise };
}

/** Starts `connection` and records its frames and close (as "<close>") in arrival order. */
function record(connection: IpcConnection) {
	const closed = Promise.withResolvers<void>();
	const waiters: { count: number; resolve: () => void }[] = [];
	const recorded = {
		events: [] as string[],
		closes: 0,
		reason: undefined as string | null | undefined,
		closed: closed.promise,
		/** Resolves once at least `count` events arrived. */
		until(count: number): Promise<void> {
			if (recorded.events.length >= count) return Promise.resolve();
			const waiter = Promise.withResolvers<void>();
			waiters.push({ count, resolve: waiter.resolve });
			return waiter.promise;
		},
	};
	const push = (event: string) => {
		recorded.events.push(event);
		for (const waiter of waiters) if (recorded.events.length >= waiter.count) waiter.resolve();
	};
	connection.start(push, reason => {
		recorded.closes++;
		recorded.reason = reason;
		push("<close>");
		closed.resolve();
	});
	return recorded;
}

/** Leaves a socket file with no listener behind by SIGKILLing its owner. */
async function staleSocket(endpoint: string): Promise<void> {
	const script = `require("node:net").createServer().listen(${JSON.stringify(endpoint)}, () => process.kill(process.pid, "SIGKILL"))`;
	await Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "ignore" }).exited;
	expect((await fs.lstat(endpoint)).isSocket()).toBe(true);
}

const noop = () => {};

describe("native IPC", () => {
	test("lines echo round-trip", async () => {
		const endpoint = freshEndpoint();
		await listen(endpoint, LINES, connection => connection.start(line => connection.send(`echo:${line}`), noop));
		const client = await connect(endpoint);
		const seen = record(client);
		expect(client.send("hello")).toBe(true);
		expect(client.send("wörld ✓")).toBe(true);
		await seen.until(2);
		expect(seen.events).toEqual(["echo:hello", "echo:wörld ✓"]);
		expect(() => client.send("bad\nline")).toThrow(TypeError);
		expect(() => client.send(new Uint8Array([1]))).toThrow(TypeError);
		expect(() => client.startRaw(noop, noop)).toThrow(TypeError);
	});

	test("raw round-trip", async () => {
		const endpoint = freshEndpoint();
		await listen(endpoint, { framing: "raw" }, connection =>
			connection.startRaw(chunk => connection.send(chunk), noop),
		);
		const client = await connect(endpoint, "raw");
		const payload = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 7) % 256);
		const expected = [...payload, 0xc3, 0xbf];
		const received: number[] = [];
		const done = Promise.withResolvers<void>();
		client.startRaw(chunk => {
			expect(chunk).toBeInstanceOf(Uint8Array);
			received.push(...chunk);
			if (received.length >= expected.length) done.resolve();
		}, noop);
		client.send(payload.subarray(0, 3));
		client.send(payload.subarray(3));
		client.send("\u00ff");
		await done.promise;
		expect(received).toEqual(expected);
		expect(() => client.start(noop, noop)).toThrow(TypeError);
	});

	test("frames sent before start() are delivered", async () => {
		const { client, accepted } = await pair();
		client.send("one");
		client.send("two");
		client.end();
		await client.drained();
		const seen = record(await accepted);
		await seen.closed;
		expect(seen.events).toEqual(["one", "two", "<close>"]);
		expect(seen.reason).toBeNull();
		record(client);
		expect(() => client.start(noop, noop)).toThrow();
	});

	test("listen on a live endpoint rejects EADDRINUSE", async () => {
		const endpoint = freshEndpoint();
		await listen(endpoint, LINES, noop);
		expect(await failureOf(IpcServer.listen(endpoint, LINES, noop))).toMatchObject({ code: "EADDRINUSE" });
	});

	test("connect to a missing endpoint rejects ENOENT", async () => {
		expect(await failureOf(IpcConnection.connect(freshEndpoint(), LINES))).toMatchObject({ code: "ENOENT" });
	});

	test.skipIf(isWindows)("a stale socket file refuses connections and is taken over by listen", async () => {
		const endpoint = freshEndpoint();
		await staleSocket(endpoint);
		expect(await failureOf(IpcConnection.connect(endpoint, LINES))).toMatchObject({ code: "ECONNREFUSED" });
		const accepted = Promise.withResolvers<IpcConnection>();
		await listen(endpoint, LINES, connection => accepted.resolve(connection));
		await connect(endpoint);
		expect(await accepted.promise).toBeInstanceOf(IpcConnection);
	});

	test.skipIf(isWindows)("ipcEndpoint relocates an over-long dir", async () => {
		const dir = path.join(tempDir("pi-ipc-"), "d".repeat(120));
		const name = `long-${process.pid}`;
		const endpoint = ipcEndpoint(dir, name);
		expect(endpoint).toMatch(new RegExp(`^/tmp/omp-${process.getuid!()}/[0-9a-f]{16}\\.sock$`));
		expect(ipcEndpoint(dir, name)).toBe(endpoint);
		expect(Buffer.byteLength(endpoint)).toBeLessThan(104);
		await listen(endpoint, LINES, connection => connection.start(line => connection.send(line.toUpperCase()), noop));
		const client = await connect(endpoint);
		const seen = record(client);
		client.send("relocated");
		await seen.until(1);
		expect(seen.events).toEqual(["RELOCATED"]);
	});

	test("small and large frames arrive in send order, within and across tasks", async () => {
		// Small frames coalesce until the end of the task while large ones may be written immediately; a
		// 4 MiB frame also overflows the socket buffer so later frames queue behind its unwritten tail.
		const { client, accepted } = await pair();
		const peer = record(await accepted);
		const big = "b".repeat(4 * 1024 * 1024);
		const mid = "m".repeat(128 * 1024);
		client.send(big); // written directly; the unwritten tail is queued
		client.send("a"); // corked behind the queued tail
		client.send(mid); // large, but joins the open cork to keep order
		await Promise.resolve();
		client.send("c");
		await client.drained();
		await peer.until(4);
		expect(peer.events.map(line => (line.length > 8 ? `${line[0]}×${line.length}` : line))).toEqual([
			`b×${big.length}`,
			"a",
			`m×${mid.length}`,
			"c",
		]);
	});

	test("send then end() delivers everything before the peer sees close", async () => {
		const { client, accepted } = await pair();
		const seen = record(await accepted);
		const expected = Array.from({ length: 2000 }, (_, i) => `line-${i}-${"x".repeat(i % 97)}`);
		for (const line of expected) client.send(line);
		client.end();
		expect(client.send("after-end")).toBe(false);
		await client.drained();
		await seen.closed;
		expect(seen.events).toEqual([...expected, "<close>"]);
		expect(seen.reason).toBeNull();
	});

	test("destroy() fires onClose(null) exactly once", async () => {
		const { client, accepted } = await pair();
		const peer = record(await accepted);
		const seen = record(client);
		client.destroy();
		client.destroy();
		expect(client.closed).toBe(true);
		expect(client.send("dropped")).toBe(false);
		await client.drained();
		await Promise.all([seen.closed, peer.closed]);
		// Both closes travel one ordered queue; a duplicate would precede the peer's close round-trip.
		expect(seen.closes).toBe(1);
		expect(seen.reason).toBeNull();
		expect(peer.reason).toBeNull();
	});

	test("an oversize line closes the receiver with EMSGSIZE", async () => {
		const { client, accepted } = await pair({ framing: "lines", maxFrameBytes: 16 });
		const seen = record(await accepted);
		client.send("short");
		client.send("y".repeat(100));
		await seen.closed;
		expect(seen.events).toEqual(["short", "<close>"]);
		expect(seen.reason).toStartWith("EMSGSIZE");
	});

	test.skipIf(isWindows)("server.close() unlinks the socket file", async () => {
		const endpoint = freshEndpoint();
		const server = await IpcServer.listen(endpoint, LINES, noop);
		expect(server.endpoint).toBe(endpoint);
		const stat = await fs.lstat(endpoint);
		expect(stat.isSocket()).toBe(true);
		expect(stat.mode & 0o777).toBe(0o600);
		await server.close();
		await server.close();
		expect(await fs.exists(endpoint)).toBe(false);
	});

	test("terminating a worker closes the connections it started", async () => {
		const endpoint = freshEndpoint();
		const accepted = Promise.withResolvers<IpcConnection>();
		await listen(endpoint, LINES, connection => accepted.resolve(connection));
		const script = `
			import { IpcConnection } from ${JSON.stringify(path.join(import.meta.dir, "../native/index.js"))};
			const connection = await IpcConnection.connect(${JSON.stringify(endpoint)}, { framing: "lines" });
			connection.start(() => {}, () => {});
			connection.send("started");
		`;
		const worker = new Worker(`data:text/javascript,${encodeURIComponent(script)}`);
		try {
			const peer = record(await accepted.promise);
			await peer.until(1);
			expect(peer.events).toEqual(["started"]);
			worker.terminate();
			// This realm keeps the native runtime alive, so only the worker's own teardown can close it.
			await peer.closed;
			expect(peer.reason).toBeNull();
		} finally {
			worker.terminate();
		}
	}, 30_000);

	test("an unref'd idle client does not keep the process alive", async () => {
		const endpoint = freshEndpoint();
		const accepted = Promise.withResolvers<IpcConnection>();
		await listen(endpoint, LINES, connection => accepted.resolve(connection));
		const script = `
			const { IpcConnection } = require(${JSON.stringify(path.join(import.meta.dir, "../native/index.js"))});
			IpcConnection.connect(${JSON.stringify(endpoint)}, { framing: "lines" }).then(connection => {
				connection.start(() => {}, () => {});
				connection.unref();
				console.log("connected");
			});
		`;
		const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
		try {
			// Booting the child loads the addon, which takes seconds on a loaded machine.
			const connection = await Promise.race([accepted.promise, Bun.sleep(45_000).then(() => undefined)]);
			if (!connection) throw new Error("the child never connected");
			const peer = record(connection);
			// A leaked loop ref means the child never exits, so the only observable failure is a real deadline.
			const deadline = Bun.sleep(10_000).then(() => "timeout" as const);
			expect(await Promise.race([child.exited, deadline])).toBe(0);
			expect(await new Response(child.stdout).text()).toContain("connected");
			expect(await Promise.race([peer.closed.then(() => "closed" as const), deadline])).toBe("closed");
			expect(peer.reason).toBeNull();
		} finally {
			child.kill();
		}
	}, 60_000);
});
