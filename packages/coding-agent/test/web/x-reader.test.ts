import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { fetchReadUrl } from "@oh-my-pi/pi-coding-agent/tools/fetch";
import { withRequestHostGuard } from "@oh-my-pi/pi-coding-agent/web/host-guard";
import { parseXUrl, type XTarget } from "@oh-my-pi/pi-coding-agent/web/x";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { asGlobalFetch } from "../helpers/fetch-mock";

describe("parseXUrl", () => {
	it.each<[string, XTarget | null]>([
		["https://x.com/jack/status/20/photo/1", { kind: "post", id: "20" }],
		["https://twitter.com/i/web/status/20", { kind: "post", id: "20" }],
		["https://mobile.x.com/jack", { kind: "profile", handle: "jack", tab: "posts" }],
		["https://x.com/jack/with_replies", { kind: "profile", handle: "jack", tab: "replies" }],
		["https://x.com/search?q=omp%20tern&f=live", { kind: "search", query: "omp tern", latest: true }],
		["https://x.com/search?q=omp&f=media", { kind: "search", query: "omp filter:media", latest: true }],
		["https://x.com/search?q=can&f=user", { kind: "users", query: "can" }],
		["https://x.com/hashtag/rustlang", { kind: "search", query: "#rustlang", latest: false }],
		["https://x.com/home", { kind: "unsupported" }],
		["https://x.com/jack/followers", { kind: "unsupported" }],
		["https://developer.x.com/en/docs", null],
		["https://example.com/jack/status/20", null],
	])("classifies %s", (url, target) => {
		expect(parseXUrl(url)).toEqual(target);
	});
});

/**
 * Grok reads an X URL for the read through the reader's site request: the read's host guard sees the endpoint
 * the request really goes to (an `XAI_BASE_URL` override included) and every redirect hop, and a refused one is
 * skipped with a note while the read falls back to the page.
 */
describe("X reads under a request host guard", () => {
	const POST = "https://x.com/jack/status/20";
	const PARAGRAPH = "The X page body is ordinary prose that renders to markdown. ".repeat(12);
	const authStorages: AuthStorage[] = [];

	async function xaiSession(): Promise<ToolSession> {
		const settings = await Settings.init({ inMemory: true });
		cfgRetryFallbackChains.set(settings, { web: [] });
		const authStorage = createInMemoryAuthStorage();
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("xai", "test-xai-key");
		const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
		return { cwd: os.tmpdir(), hasUI: false, settings, modelRegistry } as unknown as ToolSession;
	}

	/** Answers the X page with an article and Grok with `grok`; records every URL requested. */
	function serve(grok: (url: string) => Response): string[] {
		const requested: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async input => {
				const url = String(input instanceof Request ? input.url : input);
				requested.push(url);
				if (new URL(url).hostname === "x.com") {
					const html = `<!doctype html><html><head><title>Post</title></head><body><article><h1>Post</h1><p>${PARAGRAPH}</p></article></body></html>`;
					return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
				}
				return grok(url);
			}),
		);
		return requested;
	}

	// A shell-level XAI_BASE_URL would move every request off api.x.ai: each test starts without one.
	const originalXaiBaseUrl = Bun.env.XAI_BASE_URL;
	beforeEach(() => {
		delete Bun.env.XAI_BASE_URL;
	});

	afterEach(() => {
		if (originalXaiBaseUrl === undefined) delete Bun.env.XAI_BASE_URL;
		else Bun.env.XAI_BASE_URL = originalXaiBaseUrl;
		vi.restoreAllMocks();
		resetSettingsForTest();
		for (const authStorage of authStorages.splice(0)) authStorage.close();
	});

	it("does not call Grok when the guard refuses the xAI endpoint, and reads the page with a note", async () => {
		const session = await xaiSession();
		const requested = serve(() => Response.json({ output_text: "## Post\nhello" }));
		const asked: string[] = [];
		// The read's own host is allowed; every other host is refused.
		const refuse = (host: string) => {
			if (host === "x.com") return;
			asked.push(host);
			throw new Error(`no ${host}`);
		};

		const { result, skipped } = await withRequestHostGuard(refuse, () => fetchReadUrl(session, { path: POST }));

		expect(asked[0]).toBe("api.x.ai");
		expect(requested.some(url => new URL(url).hostname === "api.x.ai")).toBe(false);
		expect(result.details.method).not.toBe("x-search");
		expect(result.content).toContain("The X page body is ordinary prose");
		expect(skipped).toContain("Skipped requests to api.x.ai: not allowed by the sandbox's network policy");
	});

	it("asks the guard about the XAI_BASE_URL host, not api.x.ai, and sends nothing to a refused override", async () => {
		const session = await xaiSession();
		Bun.env.XAI_BASE_URL = "https://xai-proxy.example.test/v1/";
		const requested = serve(() => Response.json({ output_text: "## Post\nhello" }));
		const asked: string[] = [];
		const refuse = (host: string) => {
			if (host === "x.com") return;
			asked.push(host);
			throw new Error(`no ${host}`);
		};

		const { result, skipped } = await withRequestHostGuard(refuse, () => fetchReadUrl(session, { path: POST }));

		expect(asked[0]).toBe("xai-proxy.example.test");
		expect(asked).not.toContain("api.x.ai");
		expect(requested.some(url => new URL(url).hostname === "xai-proxy.example.test")).toBe(false);
		expect(result.details.method).not.toBe("x-search");
		expect(skipped).toContain(
			"Skipped requests to xai-proxy.example.test: not allowed by the sandbox's network policy",
		);
	});

	it("sends to an XAI_BASE_URL host the guard admits", async () => {
		const session = await xaiSession();
		Bun.env.XAI_BASE_URL = "https://xai-proxy.example.test/v1/";
		const requested = serve(() => Response.json({ output_text: "## Post\nhello" }));
		const asked: string[] = [];

		const { result, skipped } = await withRequestHostGuard(
			host => void asked.push(host),
			() => fetchReadUrl(session, { path: POST }),
		);

		expect(result.details.method).toBe("x-search");
		expect(result.content).toContain("## Post\nhello");
		expect(asked).toEqual(["xai-proxy.example.test"]);
		expect(requested).toEqual(["https://xai-proxy.example.test/v1/responses"]);
		expect(skipped).toEqual([]);
	});

	it("asks the guard about a redirect's host and does not follow it when refused", async () => {
		const session = await xaiSession();
		const requested = serve(
			() =>
				new Response(null, { status: 303, headers: { location: "https://elsewhere.example.test/v1/responses" } }),
		);
		const asked: string[] = [];
		const guard = (host: string) => {
			asked.push(host);
			if (host === "elsewhere.example.test") throw new Error(`no ${host}`);
		};

		const { result, skipped } = await withRequestHostGuard(guard, () => fetchReadUrl(session, { path: POST }));

		expect(asked.slice(0, 2)).toEqual(["api.x.ai", "elsewhere.example.test"]);
		expect(requested[0]).toBe("https://api.x.ai/v1/responses");
		expect(requested.some(url => new URL(url).hostname === "elsewhere.example.test")).toBe(false);
		expect(result.details.method).not.toBe("x-search");
		expect(skipped).toEqual([
			"Skipped requests to elsewhere.example.test: not allowed by the sandbox's network policy",
		]);
	});
});
