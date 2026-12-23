import { afterEach, describe, expect, it } from "bun:test";
import { findFreeCdpPort } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import * as path from "node:path";
import { extensionIdForPath } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/extension-files";
import { relayCdpClientsOf } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/probe";
import {
	RELAY_ALLOWED_HOSTS_ENV,
	type RelayServer,
	startRelayServer,
} from "@oh-my-pi/pi-coding-agent/tools/browser/relay/server";
import { TempDir } from "@oh-my-pi/pi-utils";

const EXTENSION_HELLO = {
	t: "hello",
	userAgent: "test",
	browserVersion: "Chrome/151.0.0.0",
	discardedTabsProtocol: 1,
	tabs: [],
	attachedTabIds: [],
} as const;

async function rawGet(port: number, requestBytes: string): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	let response = "";
	await Bun.connect({
		hostname: "127.0.0.1",
		port,
		socket: {
			open(socket) {
				socket.write(requestBytes);
			},
			data(_socket, chunk) {
				response += chunk.toString("latin1");
			},
			error(_socket, error) {
				reject(error);
			},
			close() {
				resolve(response);
			},
		},
	});
	return promise;
}

function decodeChunkedBody(body: string): string {
	let decoded = "";
	let offset = 0;
	while (true) {
		const lineEnd = body.indexOf("\r\n", offset);
		if (lineEnd === -1) throw new Error("Invalid chunked response: missing chunk size");
		const lengthText = body.slice(offset, lineEnd).split(";", 1)[0]!;
		const length = Number.parseInt(lengthText, 16);
		if (!Number.isFinite(length) || length < 0) throw new Error("Invalid chunked response: invalid chunk size");
		offset = lineEnd + 2;
		if (length === 0) return decoded;
		if (body.length < offset + length + 2) throw new Error("Invalid chunked response: truncated chunk");
		decoded += body.slice(offset, offset + length);
		offset += length;
		if (body.slice(offset, offset + 2) !== "\r\n")
			throw new Error("Invalid chunked response: missing chunk terminator");
		offset += 2;
	}
}

function parseVersion(response: string): Record<string, string> {
	const boundary = response.indexOf("\r\n\r\n");
	if (boundary === -1) throw new Error("Invalid HTTP response: missing header boundary");
	const headers = response.slice(0, boundary);
	const body = response.slice(boundary + 4);
	expect(headers).toContain("200");
	return JSON.parse(/\r\ntransfer-encoding:\s*chunked\b/i.test(headers) ? decodeChunkedBody(body) : body) as Record<
		string,
		string
	>;
}

async function connectExtension(port: number): Promise<WebSocket> {
	const { promise, resolve, reject } = Promise.withResolvers<WebSocket>();
	const ws = new WebSocket(`ws://127.0.0.1:${port}/ext`);
	ws.addEventListener(
		"open",
		() => {
			ws.send(JSON.stringify(EXTENSION_HELLO));
			resolve(ws);
		},
		{ once: true },
	);
	ws.addEventListener("error", () => reject(new Error("Extension socket failed to connect")), { once: true });
	return promise;
}

async function waitForDiscovery(port: number): Promise<void> {
	const deadline = Date.now() + 1_000;
	while (Date.now() < deadline) {
		const response = await fetch(`http://127.0.0.1:${port}/json/version`);
		if (response.status === 200) return;
	}
	throw new Error("Relay discovery endpoint did not become ready");
}

/** Status the relay answers a discovery GET with, carrying `host` as its Host header as a browser on that origin would send it. */
async function statusForHost(port: number, host: string, target = "/json/list"): Promise<number> {
	const response = await rawGet(port, `GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
	return Number.parseInt(response.slice(0, response.indexOf("\r\n")).split(" ")[1] ?? "", 10);
}

describe("browser relay discovery endpoint", () => {
	let relay: RelayServer | undefined;
	let extension: WebSocket | undefined;

	afterEach(() => {
		extension?.close();
		relay?.stop();
		extension = undefined;
		relay = undefined;
	});

	async function startReadyRelay(): Promise<number> {
		const port = await findFreeCdpPort();
		relay = startRelayServer({ port });
		extension = await connectExtension(port);
		await waitForDiscovery(port);
		return port;
	}

	it("advertises the requested Host authority so a remote Puppeteer client dials the relay", async () => {
		const port = await startReadyRelay();
		const response = await rawGet(
			port,
			"GET /json/version HTTP/1.1\r\nHost: 100.100.92.97:12803\r\nConnection: close\r\n\r\n",
		);
		expect(parseVersion(response).webSocketDebuggerUrl).toBe("ws://100.100.92.97:12803/cdp");
	});

	it.each([
		["missing Host", "GET /json/version HTTP/1.0\r\n\r\n"],
		["empty Host", "GET /json/version HTTP/1.1\r\nHost: \r\nConnection: close\r\n\r\n"],
		["unusable Host", "GET /json/version HTTP/1.1\r\nHost: bad/host@evil\r\nConnection: close\r\n\r\n"],
	])("uses loopback discovery for %s", async (_, request) => {
		const port = await startReadyRelay();
		expect(parseVersion(await rawGet(port, request)).webSocketDebuggerUrl).toBe(`ws://127.0.0.1:${port}/cdp`);
	});

	it("reports how many CDP clients are connected, both while waiting for the extension and once ready", async () => {
		const port = await findFreeCdpPort();
		relay = startRelayServer({ port });
		const discovery = async () => {
			const response = await fetch(`http://127.0.0.1:${port}/json/version`);
			const body: unknown = await response.json();
			return {
				status: response.status,
				clients: typeof body === "object" && body !== null ? relayCdpClientsOf(body) : null,
			};
		};
		expect(await discovery()).toEqual({ status: 503, clients: 0 });
		const client = new WebSocket(`ws://127.0.0.1:${port}/cdp`);
		const opened = Promise.withResolvers<void>();
		client.addEventListener("open", () => opened.resolve(), { once: true });
		await opened.promise;
		expect(await discovery()).toEqual({ status: 503, clients: 1 });
		extension = await connectExtension(port);
		await waitForDiscovery(port);
		expect(await discovery()).toEqual({ status: 200, clients: 1 });
		client.close();
		const deadline = Date.now() + 1_000;
		let after = await discovery();
		while (after.clients !== 0 && Date.now() < deadline) after = await discovery();
		expect(after).toEqual({ status: 200, clients: 0 });
	});

	it("refuses rebinding Host names on the discovery GETs and serves names public DNS cannot hand out", async () => {
		const previous = process.env[RELAY_ALLOWED_HOSTS_ENV];
		process.env[RELAY_ALLOWED_HOSTS_ENV] = " Stats.Example.com ,*.trycloudflare.com,";
		try {
			await startReadyRelay();
		} finally {
			if (previous === undefined) delete process.env[RELAY_ALLOWED_HOSTS_ENV];
			else process.env[RELAY_ALLOWED_HOSTS_ENV] = previous;
		}
		const port = relay!.port;

		// Rebinding: attacker-controlled public names, including look-alikes of the private suffixes, get no
		// tab list and no version answer on any of the three discovery GETs.
		for (const target of ["/json", "/json/list", "/json/version"]) {
			expect(await statusForHost(port, "evil.example", target)).toBe(403);
			expect(await statusForHost(port, "localhost.evil.example", target)).toBe(403);
			expect(await statusForHost(port, "evil-ts.net", target)).toBe(403);
		}
		// A `*.` entry allows subdomains only, not the bare domain.
		expect(await statusForHost(port, "trycloudflare.com")).toBe(403);

		// The relay's own consumers: loopback discovery (fetch, Puppeteer, the omp CLI) and the tunneled
		// remote Puppeteer client of the Host-authority test above (an IP literal).
		expect(await statusForHost(port, `127.0.0.1:${port}`)).toBe(200);
		expect(await statusForHost(port, `[::1]:${port}`)).toBe(200);
		expect(await statusForHost(port, `localhost:${port}`)).toBe(200);
		// MagicDNS short name and Tailscale Serve's forwarded Host.
		expect(await statusForHost(port, "mybox")).toBe(200);
		expect(await statusForHost(port, "mybox.tail1234.ts.net")).toBe(200);
		// Home router search domain.
		expect(await statusForHost(port, "mybox.lan")).toBe(200);
		// A reverse proxy or tunnel domain opted in through the environment.
		expect(await statusForHost(port, "stats.example.com")).toBe(200);
		expect(await statusForHost(port, "stats.example.com.")).toBe(200);
		expect(await statusForHost(port, "random-words.trycloudflare.com")).toBe(200);
	});

	it("keeps serving the tab list to loopback consumers and refuses public names with no opt-in", async () => {
		const port = await startReadyRelay();
		const list = await fetch(`http://127.0.0.1:${port}/json/list`);
		expect(list.status).toBe(200);
		expect(await list.json()).toEqual([]);
		expect(await statusForHost(port, "stats.example.com")).toBe(403);
	});
});

describe("browser relay extension origin", () => {
	it("lets only a registered omp install connect from an extension origin", async () => {
		using tmp = TempDir.createSync("omp-relay-origin-");
		const installDir = path.join(tmp.path(), "extension-copy");
		const registryFile = path.join(tmp.path(), "installs.json");
		await Bun.write(
			registryFile,
			JSON.stringify({ installs: [{ dir: installDir, ompVersion: null, writtenAt: 1 }] }),
		);
		const port = await findFreeCdpPort();
		const relay = startRelayServer({ port, installRegistryFile: registryFile });
		const opens = (origin: string): Promise<boolean> => {
			const opened = Promise.withResolvers<boolean>();
			const ws = new WebSocket(`ws://127.0.0.1:${port}/ext`, { headers: { Origin: origin } });
			ws.addEventListener("open", () => {
				opened.resolve(true);
				ws.close();
			});
			ws.addEventListener("error", () => opened.resolve(false));
			return opened.promise;
		};
		try {
			expect(await opens(`chrome-extension://${"a".repeat(32)}`)).toBe(false);
			expect(await opens("chrome-extension://not-an-id")).toBe(false);
			expect(await opens(`chrome-extension://${extensionIdForPath(installDir)}`)).toBe(true);
		} finally {
			relay.stop();
		}
	});
});
