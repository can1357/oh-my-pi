import { afterEach, describe, expect, it, vi } from "bun:test";
import { ConfigurationError } from "@oh-my-pi/pi-ai/error";
import { occupyPort, ProbeCallbackFlow, startCallbackFlow } from "./helpers/uai2";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("OAuthCallbackFlow port fallback policy", () => {
	it("falls back to a random port by default so historical AI-provider flows keep working", async () => {
		const blocker = occupyPort();
		const progress: string[] = [];
		try {
			const { flow, redirectUri, stop } = await startCallbackFlow(
				{ preferredPort: blocker.port },
				{ onProgress: msg => progress.push(msg) },
			);
			await stop();
			const notice = progress.find(msg => msg.startsWith(`Preferred port ${blocker.port} unavailable`));
			expect(notice).toMatch(/using port \d+/);
			expect(notice).not.toContain(`using port ${blocker.port}`);
			expect(flow.authUrlCalls).toBe(1);
			expect(redirectUri).toMatch(/^http:\/\/localhost:\d+\/callback$/);
			expect(redirectUri).not.toContain(`:${blocker.port}/`);
		} finally {
			blocker.release();
		}
	});

	it.each([
		[
			"allowPortFallback is false",
			{ preferredPort: 14581, allowPortFallback: false },
			/OAuth callback port 14581 is in use\. The OAuth provider validates redirect URIs/,
		],
		// redirectUri wins the message so users learn which knob forces the strict port.
		[
			"redirectUri pins the port",
			{ preferredPort: 14581, redirectUri: "http://localhost:14581/callback" },
			/oauth\.redirectUri \(http:\/\/localhost:14581\/callback\) requires this exact port/,
		],
	])("throws a ConfigurationError without falling back when %s", async (_, options, message) => {
		const serveSpy = vi.spyOn(Bun, "serve").mockImplementation(() => {
			throw new Error("EADDRINUSE");
		});
		const flow = new ProbeCallbackFlow({ onAuth: () => {}, signal: AbortSignal.timeout(1_000) }, options);

		const error = await flow.login().catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(ConfigurationError);
		expect((error as Error).message).toMatch(message);
		expect(serveSpy.mock.calls.every(([opts]) => opts.port === 14581)).toBe(true);
		// The error fires before login() opens the browser.
		expect(flow.authUrlCalls).toBe(0);
	});

	it("moves to the registered fallback port instead of failing a strict redirectUri", async () => {
		const blocker = occupyPort();
		// A port the provider has also registered: taken to learn a free number, then released for the flow.
		const spare = occupyPort();
		spare.release();
		try {
			const { flow, redirectUri, stop } = await startCallbackFlow({
				preferredPort: blocker.port,
				redirectUri: `http://localhost:${blocker.port}/auth/callback`,
				callbackPath: "/auth/callback",
				allowPortFallback: false,
				fallbackPort: spare.port,
			});
			await stop();
			expect(flow.authUrlCalls).toBe(1);
			expect(redirectUri).toBe(`http://localhost:${spare.port}/auth/callback`);
		} finally {
			blocker.release();
		}
	});

	it("names both ports when the registered fallback port is busy too", async () => {
		const serveSpy = vi.spyOn(Bun, "serve").mockImplementation(() => {
			throw new Error("EADDRINUSE");
		});
		const flow = new ProbeCallbackFlow(
			{ onAuth: () => {}, signal: AbortSignal.timeout(1_000) },
			{ preferredPort: 14581, redirectUri: "http://localhost:14581/callback", fallbackPort: 14583 },
		);

		const error = await flow.login().catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(ConfigurationError);
		expect((error as Error).message).toContain("14581");
		expect((error as Error).message).toContain("14583");
		expect(serveSpy.mock.calls.map(([opts]) => opts.port)).toEqual([14581, 14583]);
	});
});
