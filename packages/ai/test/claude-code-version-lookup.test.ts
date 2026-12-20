import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import {
	adoptRequiredClaudeCodeVersion,
	DEFAULT_CLAUDE_CODE_VERSION,
	ensureClaudeCodeVersion,
	getClaudeCodeUserAgent,
	getClaudeCodeVersion,
	resetClaudeCodeVersionForTest,
} from "@oh-my-pi/pi-ai/providers/claude-code-fingerprint";
import type { Context, FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { CLOUDFLARE_AI_GATEWAY_ANTHROPIC_BASE_URL } from "@oh-my-pi/pi-catalog/wire/cloudflare-ai-gateway";
import { withOfficialAnthropicEndpoint } from "./helpers";

const DIST_TAGS_URL = "https://registry.npmjs.org/-/package/@anthropic-ai/claude-code/dist-tags";
const savedEnv = { version: process.env.PI_AI_CLAUDE_CODE_VERSION, nodeEnv: process.env.NODE_ENV };

function restoreEnv(key: string, value: string | undefined): void {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

function distTagsFetch(respond: () => Promise<Response>): { fetcher: FetchImpl; urls: string[] } {
	const urls: string[] = [];
	const fetcher = Object.assign(
		(input: string | URL | Request, _init?: RequestInit) => {
			urls.push(String(input));
			return respond();
		},
		{ preconnect: fetch.preconnect },
	);
	return { fetcher, urls };
}

function latest(version: string): () => Promise<Response> {
	return async () => new Response(JSON.stringify({ latest: version, stable: "2.0.0" }), { status: 200 });
}

function tooOld(sent: string, required: string): Error {
	return new Error(
		`400 {"type":"error","error":{"type":"invalid_request_error","message":"Claude Code ${sent} does not support this model; version ${required} or newer is required.","details":{"error_code":"claude_code_version_too_old"}}}`,
	);
}

const OAUTH_MODEL = buildModel({
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
});
const OAUTH_CONTEXT: Context = { messages: [{ role: "user", content: "Hello there", timestamp: Date.now() }] };
const IMAGE_MODEL = buildModel({ ...OAUTH_MODEL, input: ["text", "image"] });
const GATEWAY_MODEL = buildModel({
	...OAUTH_MODEL,
	provider: "cloudflare-ai-gateway",
	baseUrl: CLOUDFLARE_AI_GATEWAY_ANTHROPIC_BASE_URL,
});
const RED_1X1_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

/** Provider transport that records each request's User-Agent and answers with a terminal 400. */
function captureOAuthRequests(): { providerFetch: typeof fetch; userAgents: string[] } {
	const userAgents: string[] = [];
	const providerFetch = Object.assign(
		async (_input: string | URL | Request, init?: RequestInit) => {
			userAgents.push(new Headers(init?.headers).get("User-Agent") ?? "");
			return new Response(
				JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "captured" } }),
				{ status: 400, headers: { "Content-Type": "application/json" } },
			);
		},
		{ preconnect: fetch.preconnect },
	);
	return { providerFetch, userAgents };
}

withOfficialAnthropicEndpoint();

describe("Claude Code version lookup", () => {
	beforeEach(() => {
		delete process.env.PI_AI_CLAUDE_CODE_VERSION;
		// bun test's NODE_ENV=test keeps the pin and would bypass the lookup.
		process.env.NODE_ENV = "production";
		resetClaudeCodeVersionForTest();
	});

	afterEach(() => {
		resetClaudeCodeVersionForTest();
		restoreEnv("PI_AI_CLAUDE_CODE_VERSION", savedEnv.version);
		restoreEnv("NODE_ENV", savedEnv.nodeEnv);
	});

	it("keeps the pin without querying the registry under bun test", async () => {
		process.env.NODE_ENV = "test";
		const { fetcher, urls } = distTagsFetch(latest("2.1.400"));

		await ensureClaudeCodeVersion(fetcher);

		expect(urls).toEqual([]);
		expect(getClaudeCodeVersion()).toBe(DEFAULT_CLAUDE_CODE_VERSION);
	});

	it("reports the npm `latest` release of @anthropic-ai/claude-code", async () => {
		const { fetcher, urls } = distTagsFetch(latest("2.1.400"));

		await ensureClaudeCodeVersion(fetcher);

		expect(urls).toEqual([DIST_TAGS_URL]);
		expect(getClaudeCodeVersion()).toBe("2.1.400");
		expect(getClaudeCodeUserAgent()).toBe("claude-cli/2.1.400 (external, cli)");
	});

	it("skips the registry when PI_AI_CLAUDE_CODE_VERSION is set", async () => {
		process.env.PI_AI_CLAUDE_CODE_VERSION = "2.0.1";
		const { fetcher, urls } = distTagsFetch(latest("2.1.400"));

		await ensureClaudeCodeVersion(fetcher);

		expect(urls).toEqual([]);
		expect(getClaudeCodeVersion()).toBe("2.0.1");
	});

	it("keeps a higher version adopted from a rejection over an older npm release", async () => {
		expect(
			adoptRequiredClaudeCodeVersion(tooOld(DEFAULT_CLAUDE_CODE_VERSION, "3.0.0"), DEFAULT_CLAUDE_CODE_VERSION),
		).toBe(true);
		await ensureClaudeCodeVersion(distTagsFetch(latest("2.1.400")).fetcher);

		expect(getClaudeCodeVersion()).toBe("3.0.0");
	});

	it("moves past an adopted version once npm publishes a newer one", async () => {
		expect(
			adoptRequiredClaudeCodeVersion(tooOld(DEFAULT_CLAUDE_CODE_VERSION, "3.0.0"), DEFAULT_CLAUDE_CODE_VERSION),
		).toBe(true);
		await ensureClaudeCodeVersion(distTagsFetch(latest("3.0.5")).fetcher);

		expect(getClaudeCodeVersion()).toBe("3.0.5");
	});

	it("never advertises a version below the pin when npm `latest` is rolled back", async () => {
		await ensureClaudeCodeVersion(distTagsFetch(latest("2.0.9")).fetcher);

		expect(getClaudeCodeVersion()).toBe(DEFAULT_CLAUDE_CODE_VERSION);
	});

	it("keeps the pinned version when the registry is unreachable", async () => {
		const { fetcher, urls } = distTagsFetch(async () => {
			throw new Error("getaddrinfo ENOTFOUND registry.npmjs.org");
		});

		await ensureClaudeCodeVersion(fetcher);

		expect(urls).toEqual([DIST_TAGS_URL]);
		expect(getClaudeCodeVersion()).toBe(DEFAULT_CLAUDE_CODE_VERSION);
	});

	it("sends the npm release in the User-Agent and billing header of OAuth requests", async () => {
		const registry = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(async () => latest("2.1.400")(), { preconnect: fetch.preconnect }),
		);
		const requests: { url: string; userAgent: string; body: string }[] = [];
		const providerFetch = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				requests.push({
					url: String(input),
					userAgent: new Headers(init?.headers).get("User-Agent") ?? "",
					body: await new Response(init?.body).text(),
				});
				return new Response(
					JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "captured" } }),
					{ status: 400, headers: { "Content-Type": "application/json" } },
				);
			},
			{ preconnect: fetch.preconnect },
		);

		try {
			await streamAnthropic(OAUTH_MODEL, OAUTH_CONTEXT, {
				apiKey: "sk-ant-oat-test",
				fetch: providerFetch,
			}).result();
			expect(registry.mock.calls.map(([input]) => String(input))).toEqual([DIST_TAGS_URL]);
		} finally {
			registry.mockRestore();
		}

		expect(requests).toHaveLength(1);
		expect(requests[0].url).not.toBe(DIST_TAGS_URL);
		expect(requests[0].userAgent).toBe("claude-cli/2.1.400 (external, cli)");
		expect(requests[0].body).toContain("cc_version=2.1.400.");
	});

	it("does not query the registry for API-key requests", async () => {
		const registry = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(async () => latest("2.1.400")(), { preconnect: fetch.preconnect }),
		);
		const { providerFetch } = captureOAuthRequests();

		try {
			await streamAnthropic(OAUTH_MODEL, OAUTH_CONTEXT, {
				apiKey: "sk-ant-api03-test",
				fetch: providerFetch,
			}).result();
			expect(registry).not.toHaveBeenCalled();
		} finally {
			registry.mockRestore();
		}
	});

	it("does not query the registry for a Cloudflare AI Gateway request flagged as OAuth", async () => {
		const registry = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(async () => latest("2.1.400")(), { preconnect: fetch.preconnect }),
		);
		const { providerFetch, userAgents } = captureOAuthRequests();

		try {
			await streamAnthropic(GATEWAY_MODEL, OAUTH_CONTEXT, {
				apiKey: "gateway-token",
				isOAuth: true,
				fetch: providerFetch,
			}).result();
			expect(registry).not.toHaveBeenCalled();
		} finally {
			registry.mockRestore();
		}
		expect(userAgents).toHaveLength(1);
		expect(userAgents[0]).not.toStartWith("claude-cli/");
	});

	it("sends one version in the User-Agent and billing header while a background refresh lands", async () => {
		let respond: () => Promise<Response> = latest("2.1.400");
		const registry = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(() => respond(), { preconnect: fetch.preconnect }),
		);
		const requests: { userAgent: string; body: string }[] = [];
		const providerFetch = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit) => {
				requests.push({
					userAgent: new Headers(init?.headers).get("User-Agent") ?? "",
					body: await new Response(init?.body).text(),
				});
				return new Response(
					JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "captured" } }),
					{ status: 400, headers: { "Content-Type": "application/json" } },
				);
			},
			{ preconnect: fetch.preconnect },
		);
		// An image makes request preparation yield after the client is built, so the refresh can land mid-request.
		const imageContext: Context = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "Hello there" },
						{ type: "image", data: RED_1X1_PNG, mimeType: "image/png" },
					],
					timestamp: Date.now(),
				},
			],
		};
		const send = () =>
			streamAnthropic(IMAGE_MODEL, imageContext, { apiKey: "sk-ant-oat-test", fetch: providerFetch }).result();

		try {
			await send();
			setSystemTime(new Date(Date.now() + 60 * 60_000 + 1));
			respond = latest("2.1.401");
			await send();
			expect(registry).toHaveBeenCalledTimes(2);
			expect(getClaudeCodeVersion()).toBe("2.1.401");
		} finally {
			setSystemTime();
			registry.mockRestore();
		}

		expect(requests).toHaveLength(2);
		const sent = requests[1];
		const version = /^claude-cli\/(\S+) /.exec(sent.userAgent)?.[1];
		expect(version).toBe("2.1.400");
		expect(sent.body).toContain(`cc_version=${version}.`);
	});

	it("does not hold a request on a stale version's re-check, and adopts the result afterwards", async () => {
		let respond: () => Promise<Response> = latest("2.1.400");
		const registry = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(() => respond(), { preconnect: fetch.preconnect }),
		);
		const { providerFetch, userAgents } = captureOAuthRequests();
		const send = () =>
			streamAnthropic(OAUTH_MODEL, OAUTH_CONTEXT, { apiKey: "sk-ant-oat-test", fetch: providerFetch }).result();

		try {
			await send();
			expect(userAgents).toEqual(["claude-cli/2.1.400 (external, cli)"]);

			// An hour later the registry hangs: the request still goes out at once with the known version.
			setSystemTime(new Date(Date.now() + 60 * 60_000 + 1));
			const refresh = Promise.withResolvers<Response>();
			respond = () => refresh.promise;
			await send();
			expect(registry).toHaveBeenCalledTimes(2);
			expect(userAgents[1]).toBe("claude-cli/2.1.400 (external, cli)");

			refresh.resolve(await latest("2.1.401")());
			// The background re-check settles on microtasks once the registry answers.
			for (let i = 0; i < 100 && getClaudeCodeVersion() !== "2.1.401"; i++) await Promise.resolve();
			await send();
			expect(registry).toHaveBeenCalledTimes(2);
			expect(userAgents[2]).toBe("claude-cli/2.1.401 (external, cli)");
		} finally {
			setSystemTime();
			registry.mockRestore();
		}
	});

	it("starts no registry lookup for an already-aborted request", async () => {
		const registry = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(async () => latest("2.1.400")(), { preconnect: fetch.preconnect }),
		);
		const { providerFetch } = captureOAuthRequests();

		try {
			await streamAnthropic(OAUTH_MODEL, OAUTH_CONTEXT, {
				apiKey: "sk-ant-oat-test",
				fetch: providerFetch,
				signal: AbortSignal.abort(),
			}).result();
			expect(registry).not.toHaveBeenCalled();
		} finally {
			registry.mockRestore();
		}
	});
});
