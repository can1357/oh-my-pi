import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { CmuxTab } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/cmux-tab";
import {
	CmuxSocketClient,
	type CmuxSocketClientOptions,
} from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/socket-client";
import { RunOutput } from "@oh-my-pi/pi-coding-agent/tools/browser/run-output";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";

type LineHandler = (line: string, socket: net.Socket) => void;
type ClientOptions = Omit<CmuxSocketClientOptions, "socketPath">;

const reply = (socket: net.Socket, body: unknown) => socket.write(`${JSON.stringify(body)}\n`);
const methodOf = (line: string) => (JSON.parse(line) as { method?: unknown }).method;
const RELAY_CHALLENGE = { protocol: "cmux-relay-auth", version: 1, relay_id: "relay-1", nonce: "nonce-1" };
const RELAY_TOKEN = "00112233445566778899aabbccddeeff";
const RELAY_AUTH = { relay_id: "relay-1", mac: "f99276589f826dcb777c2e0137a80ff5cb2bdb7ac72b55b3080d0febdf18c414" };

/**
 * Serves newline-framed lines on a unix socket (or, with a relay challenge, on TCP) and runs `run`
 * with a connected client; tears both down afterwards.
 */
async function withClient(
	handleLine: LineHandler,
	run: (client: CmuxSocketClient, port: number) => Promise<void>,
	options: ClientOptions & { challenge?: object } = {},
): Promise<void> {
	const { challenge, ...clientOptions } = options;
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cmux-browser-test-"));
	const server = net.createServer(socket => {
		socket.setEncoding("utf8");
		let buffer = "";
		socket.on("data", chunk => {
			buffer += String(chunk);
			for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				handleLine(line, socket);
			}
		});
		if (challenge) reply(socket, challenge);
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	if (challenge) server.listen(0, "127.0.0.1", listening.resolve);
	else server.listen(path.join(dir, "cmux.sock"), listening.resolve);
	await listening.promise;
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	const socketPath = challenge ? `127.0.0.1:${port}` : path.join(dir, "cmux.sock");
	const client = new CmuxSocketClient({ socketPath, ...clientOptions });
	try {
		await run(client, port);
	} finally {
		client.close();
		const closed = Promise.withResolvers<void>();
		server.close(() => closed.resolve());
		await closed.promise;
		await fs.rm(dir, { recursive: true, force: true });
	}
}

function runContext(signal: AbortSignal, deadline: number) {
	return {
		session: { cwd: process.cwd() },
		output: new RunOutput(),
		screenshots: [],
		signal,
		timeoutMs: 40_000,
		deadline,
	};
}

/** A server that never answers; resolves with the socket on the first request. */
function silentServer() {
	const received = Promise.withResolvers<net.Socket>();
	const handler: LineHandler = (_line, socket) => {
		socket.on("error", () => undefined);
		received.resolve(socket);
	};
	return { handler, received: received.promise };
}

/** Records relay lines: acknowledges the auth line, then answers requests with `result`. */
function relayHandler(lines: string[], result: unknown): LineHandler {
	return (line, socket) => {
		lines.push(line);
		reply(socket, lines.length === 1 ? { ok: true } : { ok: true, result });
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("CmuxSocketClient", () => {
	it("unblocks queued requests on a fresh socket when an active long request aborts", async () => {
		const received = Promise.withResolvers<net.Socket>();
		let activeSocket: net.Socket | undefined;
		const methods: unknown[] = [];
		await withClient(
			(line, socket) => {
				methods.push(methodOf(line));
				if (methodOf(line) === "blocking") received.resolve(socket);
				else reply(socket, { ok: true, result: { fresh: socket !== activeSocket } });
			},
			async client => {
				const controller = new AbortController();
				const cancelled = client
					.request("blocking", {}, { timeoutMs: 300_000, signal: controller.signal })
					.catch(error => error);
				activeSocket = await received.promise;
				const sentinel = client.request("sentinel", {}, { signal: AbortSignal.timeout(1_000) });
				controller.abort(new Error("run aborted"));
				expect(String(await cancelled)).toContain("run aborted");
				expect(await sentinel).toEqual({ fresh: true });
				expect(methods).toEqual(["blocking", "sentinel"]);
			},
		);
	});

	it("drops a mutating helper queued behind another request when its run aborts", async () => {
		const received = Promise.withResolvers<net.Socket>();
		const methods: unknown[] = [];
		await withClient(
			(line, socket) => {
				methods.push(methodOf(line));
				if (methodOf(line) === "blocking") received.resolve(socket);
				else reply(socket, { ok: true, result: {} });
			},
			async client => {
				const tab = new CmuxTab({ client, surfaceId: "queued" });
				const blocking = client.request("blocking", {});
				const socket = await received.promise;
				const controller = new AbortController();
				tab.setRunContext(runContext(controller.signal, Number.POSITIVE_INFINITY));
				const cancelled = tab.goto("https://late.example").catch(error => error);
				controller.abort(new Error("run aborted"));
				expect(String(await cancelled)).toContain("run aborted");
				reply(socket, { ok: true, result: {} });
				await blocking;
				await client.request("sentinel", {});
				expect(methods).toEqual(["blocking", "sentinel"]);
			},
		);
	});

	it("lets an evaluate RPC finish beyond the socket default within the active run budget", async () => {
		const { handler, received } = silentServer();
		await withClient(handler, async client => {
			const tab = new CmuxTab({ client, surfaceId: "budget" });
			await client.connect();
			vi.useFakeTimers();
			spyOn(Date, "now").mockReturnValue(0);
			tab.setRunContext(runContext(new AbortController().signal, 40_000));
			const outcome = tab
				.evaluate(() => 42)
				.then(
					value => ({ value }),
					error => ({ error }),
				);
			const socket = await received;
			vi.advanceTimersByTime(35_000);
			reply(socket, { ok: true, result: { value: { __ompOk: 42 } } });
			expect(await outcome).toEqual({ value: 42 });
		});
	});

	it("bounds a late helper by the run's remaining time", async () => {
		const { handler, received } = silentServer();
		await withClient(handler, async client => {
			const tab = new CmuxTab({ client, surfaceId: "late-budget" });
			await client.connect();
			vi.useFakeTimers();
			const now = spyOn(Date, "now").mockReturnValue(0);
			tab.setRunContext(runContext(new AbortController().signal, 40_000));
			vi.advanceTimersByTime(35_000);
			now.mockReturnValue(35_000);
			let error: unknown;
			const pending = tab
				.evaluate(() => 42)
				.catch(cause => {
					error = cause;
				});
			await received;
			vi.advanceTimersByTime(4_999);
			await Promise.resolve();
			expect(error).toBeUndefined();
			vi.advanceTimersByTime(1);
			await pending;
			expect(error).toBeInstanceOf(ToolError);
			expect(String(error)).toContain("Timed out waiting for cmux socket response");
		});
	});

	it("authenticates, frames JSON requests, and returns the result", async () => {
		const lines: string[] = [];
		const params = { surface_id: "surface-1", url: "https://example.com" };
		await withClient(
			(line, socket) => {
				lines.push(line);
				if (line.startsWith("auth ")) socket.write("OK\n");
				else reply(socket, { ok: true, result: { echoed: JSON.parse(line).params } });
			},
			async client => {
				expect(await client.request("browser.navigate", params)).toEqual({ echoed: params });
			},
			{ password: "secret" },
		);
		expect(lines).toHaveLength(2);
		expect(lines[0]).toBe("auth secret");
		expect(JSON.parse(lines[1])).toEqual({ id: expect.any(String), method: "browser.navigate", params });
	});

	it("authenticates a TCP relay before forwarding JSON requests", async () => {
		const lines: string[] = [];
		await withClient(
			relayHandler(lines, { connected: true }),
			async client => {
				expect(await client.request("browser.navigate", { url: "https://example.com" })).toEqual({
					connected: true,
				});
			},
			{ challenge: RELAY_CHALLENGE, relayId: "relay-1", relayToken: RELAY_TOKEN },
		);
		expect(JSON.parse(lines[0])).toEqual(RELAY_AUTH);
		expect(JSON.parse(lines[1])).toEqual({
			id: expect.any(String),
			method: "browser.navigate",
			params: { url: "https://example.com" },
		});
	});

	it("loads TCP relay credentials from the cmux auth file", async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "cmux-relay-home-"));
		spyOn(os, "homedir").mockReturnValue(home);
		const lines: string[] = [];
		try {
			await withClient(
				relayHandler(lines, {}),
				async (client, port) => {
					await Bun.write(
						path.join(home, ".cmux", "relay", `${port}.auth`),
						JSON.stringify({ relay_id: "relay-1", relay_token: RELAY_TOKEN }),
					);
					await client.request("browser.get_url", {});
				},
				{ challenge: RELAY_CHALLENGE, relayId: "", relayToken: "" },
			);
		} finally {
			await fs.rm(home, { recursive: true, force: true });
		}
		expect(JSON.parse(lines[0])).toEqual(RELAY_AUTH);
	});

	it("throws ToolError for ok:false not_supported responses", async () => {
		await withClient(
			(_line, socket) => reply(socket, { ok: false, error: { code: "not_supported", message: "x" } }),
			async client => {
				const error = await client.request("browser.drag", {}).catch(cause => cause);
				expect(error).toBeInstanceOf(ToolError);
				expect(error).toHaveProperty("message", "not_supported: x");
			},
		);
	});

	it("serializes sequential requests on one socket", async () => {
		const seenMethods: unknown[] = [];
		const firstSeen = Promise.withResolvers<net.Socket>();
		await withClient(
			(line, socket) => {
				seenMethods.push(methodOf(line));
				if (methodOf(line) === "first") firstSeen.resolve(socket);
				else reply(socket, { ok: true, result: { index: 2 } });
			},
			async client => {
				const first = client.request("first", {});
				const second = client.request("second", {});
				const socket = await firstSeen.promise;
				expect(seenMethods).toEqual(["first"]);
				reply(socket, { ok: true, result: { index: 1 } });
				expect(await first).toEqual({ index: 1 });
				expect(await second).toEqual({ index: 2 });
				expect(seenMethods).toEqual(["first", "second"]);
			},
		);
	});
});
