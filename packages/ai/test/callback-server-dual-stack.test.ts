import { afterEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import { OAuthCallbackFlow } from "@oh-my-pi/pi-ai/registry/oauth/callback-server";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";

/**
 * Callback flow that records what `login()` advertised, so a test can assert on
 * the redirect URI and drive the callback itself.
 */
class TestCallbackFlow extends OAuthCallbackFlow {
	lastRedirectUri?: string;
	lastState?: string;

	async generateAuthUrl(state: string, redirectUri: string): Promise<{ url: string }> {
		this.lastRedirectUri = redirectUri;
		this.lastState = state;
		return { url: `${redirectUri}?started=1` };
	}

	async exchangeToken(code: string, _state: string, _redirectUri: string): Promise<OAuthCredentials> {
		return { access: `access-${code}`, refresh: "refresh", expires: Date.now() + 60_000 };
	}
}

/** Whether this host can bind the IPv6 loopback at all. */
const ipv6Loopback = (() => {
	try {
		Bun.serve({ hostname: "::1", port: 0, fetch: () => new Response("probe") }).stop(true);
		return true;
	} catch {
		return false;
	}
})();

/**
 * Bind a squatter on `hostname` and return the port it took. `::1` reproduces a
 * process holding that exact loopback address. The squatter answers 500 so a
 * response from it is unmistakable in an assertion.
 */
function occupy(hostname: string): { port: number; release: () => void } {
	const server = Bun.serve({ hostname, port: 0, fetch: () => new Response("squatter", { status: 500 }) });
	const port = server.port;
	if (typeof port !== "number") {
		server.stop(true);
		throw new Error("Bun.serve({ port: 0 }) did not assign a numeric port");
	}
	return { port, release: () => server.stop(true) };
}

/** Claim and immediately release a port, so a test can pin a known-free one. */
function freeLoopbackPort(): number {
	const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("probe") });
	const port = probe.port;
	probe.stop(true);
	if (typeof port !== "number") {
		throw new Error("Bun.serve({ port: 0 }) did not assign a numeric port");
	}
	return port;
}

/** Reproduce Android/Termux, where `getifaddrs` is denied to apps (issue #16127). */
function denyInterfaceEnumeration(): void {
	vi.spyOn(os, "networkInterfaces").mockImplementation(() => {
		throw Object.assign(new Error("A system error occurred: getifaddrs returned an error"), {
			code: "ERR_SYSTEM_ERROR",
			syscall: "getifaddrs",
			errno: 13,
		});
	});
}

/** Deliver a successful callback to the redirect URI the flow advertised, through `host`. */
function deliverCallback(flow: TestCallbackFlow, host: string): Promise<Response> {
	const redirect = new URL(flow.lastRedirectUri ?? "");
	return fetch(`http://${host}:${redirect.port}${redirect.pathname}?code=termux&state=${flow.lastState}`);
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("OAuthCallbackFlow loopback address families", () => {
	it.skipIf(!ipv6Loopback)("falls back when the IPv6 loopback address itself is taken", async () => {
		const squatter = occupy("::1");
		const progress: string[] = [];
		// Cancel as soon as the flow publishes its redirect URI: the port it
		// advertised is the whole assertion, and aborting on that signal keeps this
		// test off the wall clock.
		const cancel = new AbortController();
		const flow = new TestCallbackFlow(
			{
				onAuth: () => cancel.abort("advertised"),
				onProgress: msg => progress.push(msg),
				signal: cancel.signal,
			},
			{ preferredPort: squatter.port },
		);

		try {
			await expect(flow.login()).rejects.toThrow();
			// `::1` cannot be shared, so this port cannot serve both families and the
			// flow must move rather than advertise a half-reachable URI.
			expect(flow.lastRedirectUri).toMatch(/^http:\/\/localhost:\d+\/callback$/);
			expect(flow.lastRedirectUri).not.toContain(`:${squatter.port}/`);
			expect(progress.some(msg => msg.startsWith(`Preferred port ${squatter.port} unavailable`))).toBe(true);
		} finally {
			squatter.release();
		}
	});

	it("keeps the preferred port when the host cannot bind ::1", async () => {
		const realServe = Bun.serve.bind(Bun) as typeof Bun.serve;
		vi.spyOn(Bun, "serve").mockImplementation(((options: { hostname?: string }) => {
			if (options.hostname === "::1") {
				throw Object.assign(new Error("address family not supported by protocol"), { code: "EAFNOSUPPORT" });
			}
			return realServe(options as Parameters<typeof Bun.serve>[0]);
		}) as typeof Bun.serve);

		const port = freeLoopbackPort();
		const progress: string[] = [];
		const cancel = new AbortController();
		const flow = new TestCallbackFlow(
			{
				onAuth: () => cancel.abort("advertised"),
				onProgress: msg => progress.push(msg),
				signal: cancel.signal,
			},
			{ preferredPort: port },
		);

		await expect(flow.login()).rejects.toThrow();
		// An unbindable `::1` is not a conflict: the IPv4 listener is the only
		// reachable endpoint on such a host, so the flow must not fall back.
		expect(flow.lastRedirectUri).toBe(`http://localhost:${port}/callback`);
		expect(progress.some(msg => msg.includes("unavailable"))).toBe(false);
	});

	it("keeps a pinned port when IPv6 is disabled and the companion bind reports a misleading in-use error", async () => {
		// Reproduce a host with IPv6 disabled at the kernel (ipv6.disable=1): the
		// loopback interface exposes only 127.0.0.1, no ::1 (issue #8814).
		vi.spyOn(os, "networkInterfaces").mockReturnValue({
			lo: [
				{
					address: "127.0.0.1",
					netmask: "255.0.0.0",
					family: "IPv4",
					mac: "00:00:00:00:00:00",
					internal: true,
					cidr: "127.0.0.1/8",
				},
			],
		});
		// Bun surfaces the IPv6-unavailable companion failure with the same
		// generic "Is port X in use?" message it uses for a real collision
		// (oven-sh/bun#7187), so the in-use message regex cannot tell them apart.
		const realServe = Bun.serve.bind(Bun) as typeof Bun.serve;
		vi.spyOn(Bun, "serve").mockImplementation(((options: { hostname?: string; port?: number }) => {
			if (options.hostname === "::1") {
				throw Object.assign(new Error(`Failed to start server. Is port ${options.port} in use?`), {
					code: "EADDRINUSE",
				});
			}
			return realServe(options as Parameters<typeof Bun.serve>[0]);
		}) as typeof Bun.serve);

		const port = freeLoopbackPort();
		const progress: string[] = [];
		const cancel = new AbortController();
		const flow = new TestCallbackFlow(
			{
				onAuth: () => cancel.abort("advertised"),
				onProgress: msg => progress.push(msg),
				signal: cancel.signal,
			},
			// Pinned redirect URI reproduces the Codex flow: a misclassified
			// companion failure would abort with a bogus port-in-use error here.
			{ preferredPort: port, redirectUri: `http://localhost:${port}/callback` },
		);

		await expect(flow.login()).rejects.toThrow();
		// The IPv4 listener is the only reachable endpoint, so the flow must serve
		// it and advertise the pinned URI rather than misread the companion
		// failure as a collision and throw a ConfigurationError before onAuth.
		expect(flow.lastRedirectUri).toBe(`http://localhost:${port}/callback`);
		expect(progress.some(msg => msg.includes("unavailable"))).toBe(false);
	});

	it("completes an IPv4 callback when interface enumeration is denied", async () => {
		denyInterfaceEnumeration();
		let delivered: Promise<Response> | undefined;
		const flow = new TestCallbackFlow(
			{
				onAuth: () => {
					delivered = deliverCallback(flow, "127.0.0.1");
				},
			},
			{ preferredPort: 0 },
		);

		const credentials = await flow.login();
		expect(credentials.access).toBe("access-termux");
		expect((await delivered)?.status).toBe(200);
	});

	it.skipIf(!ipv6Loopback)("keeps the ::1 listener when interface enumeration is denied", async () => {
		denyInterfaceEnumeration();
		let delivered: Promise<Response> | undefined;
		const flow = new TestCallbackFlow(
			{
				onAuth: () => {
					delivered = deliverCallback(flow, "[::1]");
				},
			},
			{ preferredPort: 0 },
		);

		// `localhost` can resolve to `::1`; denied enumeration must not strand that listener.
		const credentials = await flow.login();
		expect(credentials.access).toBe("access-termux");
		expect((await delivered)?.status).toBe(200);
	});

	it("serves IPv4 alone when interface enumeration is denied and ::1 cannot bind", async () => {
		denyInterfaceEnumeration();
		const realServe = Bun.serve.bind(Bun) as typeof Bun.serve;
		// Bun words a failed `::1` bind as an in-use collision (oven-sh/bun#7187). Enumeration is
		// denied, so only the probe can tell this host has no `::1`; assuming one exists fails on that message.
		vi.spyOn(Bun, "serve").mockImplementation(((options: { hostname?: string; port?: number }) => {
			if (options.hostname === "::1") {
				throw Object.assign(new Error(`Failed to start server. Is port ${options.port} in use?`), {
					code: "EADDRINUSE",
				});
			}
			return realServe(options as Parameters<typeof Bun.serve>[0]);
		}) as typeof Bun.serve);
		let delivered: Promise<Response> | undefined;
		const flow = new TestCallbackFlow(
			{
				onAuth: () => {
					delivered = deliverCallback(flow, "127.0.0.1");
				},
			},
			{ preferredPort: 0 },
		);

		const credentials = await flow.login();
		expect(credentials.access).toBe("access-termux");
		expect((await delivered)?.status).toBe(200);
	});

	it("serves IPv4 loopback when interface enumeration is denied", async () => {
		// Android blocks getifaddrs for apps, so networkInterfaces() throws (issue #16127).
		vi.spyOn(os, "networkInterfaces").mockImplementation(() => {
			throw Object.assign(new Error("A system error occurred: getifaddrs returned an error"), {
				code: "ERR_SYSTEM_ERROR",
			});
		});

		const port = freeLoopbackPort();
		const cancel = new AbortController();
		const flow = new TestCallbackFlow(
			{ onAuth: () => cancel.abort("advertised"), signal: cancel.signal },
			{ preferredPort: port },
		);

		await expect(flow.login()).rejects.toThrow();
		expect(flow.lastRedirectUri).toBe(`http://localhost:${port}/callback`);
	});
});
