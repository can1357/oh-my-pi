import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import { recordingFetch, withEnv } from "../../helpers/Ucodingagen4";

const stencil = "https://stencil.example.test/v1/search";
const parallel = "https://api.parallel.ai/v1/search";
const openai = "https://api.openai.com/v1/responses";
const source = { title: "Search result", url: "https://example.test/result" };
const luna = "openai/gpt-6-luna:low";

describe("Parallel accounts in the Web role", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		setSystemTime();
		resetSettingsForTest();
	});

	async function search({
		chain = ["web/stencil-parallel", "web/parallel-api", luna],
		stencilStatus = 200,
		parallelStatus = 200,
		credentials = true,
		directKey = true,
		storedStencil = false,
		withSession = true,
		repeat = false,
		restricted = false,
	} = {}) {
		// Keep the 429 cooldown expired for every other case, including the six-hour Stencil access pause.
		if (stencilStatus === 429) setSystemTime(new Date(Date.now() - 14 * 60 * 60_000));
		else if (stencilStatus === 403) setSystemTime(new Date(Date.now() - 7 * 60 * 60_000));
		const { fetch: respond, requests } = recordingFetch(({ href }) => {
			if (href === openai) {
				return {
					output: [
						{ type: "web_search_call", status: "completed", action: { type: "search", sources: [source] } },
						{ type: "message", content: [{ type: "output_text", text: "Found it." }] },
					],
				};
			}
			if (href !== stencil && href !== parallel) throw new Error(`Unexpected search request: ${href}`);
			const status = href === stencil ? stencilStatus : parallelStatus;
			if (status === 200) return { search_id: "result", results: [{ ...source, excerpts: ["Match"] }] };
			const type = status === 429 ? "rate_limited" : "waitlisted";
			return Response.json({ error: { type, message: "Refused" } }, { status });
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(Object.assign(respond, { preconnect: fetch.preconnect }));
		const env = {
			STENCIL_SEARCH_URL: stencil,
			STENCIL_CLOUD_URL: undefined,
			STENCIL_API_KEY: credentials ? `test-stencil-${stencilStatus}` : undefined,
			PARALLEL_API_KEY: undefined,
			TERN_PANE: undefined,
			TERN_PANE_SOCKET: undefined,
		};
		return withEnv(env, async () => {
			await Settings.init({ inMemory: true });
			const settings = Settings.isolated({
				modelRoles: { web: chain[0] },
				"retry.fallbackChains": { web: chain.slice(1) },
				"providers.webKeyless": true,
			});
			const authStorage = createInMemoryAuthStorage();
			try {
				authStorage.keys.setRuntime("openai", "test-openai");
				if (credentials && directKey) authStorage.keys.setRuntime("parallel", "test-parallel");
				if (storedStencil) {
					await authStorage.credentials.set("stencil", [
						{ type: "oauth", access: "stored-stencil", refresh: "refresh", expires: Date.now() + 3_600_000 },
					]);
				}
				const sessionId = "parallel-role";
				if (restricted) {
					authStorage.sessions.restrict("stencil", sessionId, []);
					authStorage.sessions.restrict("parallel", sessionId, []);
				}
				const modelRegistry = new ModelRegistry(authStorage, undefined, { settings, ignoreLocalModelConfig: true });
				const options = { settings, modelRegistry, sessionId: withSession ? sessionId : undefined };
				const run = () => runSearchQuery({ query: "example" }, options);
				const { details, content } = await run();
				const next = repeat ? await run() : undefined;
				return {
					provider: details.response.provider,
					urls: requests.map(r => r.url.href),
					requests,
					content,
					next,
				};
			} finally {
				authStorage.close();
			}
		});
	}

	it("prefers STENCIL_API_KEY to stored OAuth with and without a session, even with a direct key", async () => {
		for (const withSession of [true, false]) {
			const { provider, urls, requests } = await search({ storedStencil: true, withSession });
			expect(provider).toBe("stencil-parallel");
			expect(urls).toEqual([stencil]);
			expect(requests[0]!.headers.get("authorization")).toBe("Bearer test-stencil-200");
			expect(requests[0]!.headers.has("x-api-key")).toBe(false);
		}
		const automatic = await search({ chain: ["web/parallel"], storedStencil: true, directKey: false });
		expect(automatic.urls).toEqual([stencil]);
		expect(automatic.requests[0]!.headers.get("authorization")).toBe("Bearer test-stencil-200");
	});

	it("uses the native API key after a Stencil rate limit, not public MCP", async () => {
		const { provider, urls, requests } = await search({ stencilStatus: 429 });
		expect(provider).toBe("parallel-api");
		expect(urls).toEqual([stencil, parallel]);
		expect(requests[1]!.headers.get("x-api-key")).toBe("test-parallel");
		expect(requests[1]!.headers.has("authorization")).toBe(false);
	});

	it("reaches Luna after both accounts refuse and reports the Stencil pause without retrying", async () => {
		const { provider, urls, requests, next } = await search({
			stencilStatus: 403,
			parallelStatus: 400,
			repeat: true,
		});
		expect(provider).toBe("openai");
		expect(next?.details.response.provider).toBe("openai");
		expect(urls).toEqual([stencil, parallel, openai, parallel, openai]);
		const until = new Date(Date.now() + 6 * 60 * 60_000).toISOString();
		expect(next?.content[0]?.text).toContain(until);
		expect(requests[2]!.body).toMatchObject({ model: "gpt-6-luna", reasoning: { effort: "low" } });
	});

	it("falls back from native Parallel to Stencil despite the configured direct key", async () => {
		const { provider, urls } = await search({
			chain: ["web/parallel-api", "web/stencil-parallel", luna],
			parallelStatus: 400,
		});
		expect(provider).toBe("stencil-parallel");
		expect(urls).toEqual([parallel, stencil]);
	});

	it("skips both missing keys even when keyless search is enabled", async () => {
		const { provider, urls, content } = await search({ credentials: false });
		expect(content[0]?.text).toContain("STENCIL_API_KEY");
		expect(provider).toBe("openai");
		expect(urls).toEqual([openai]);
	});

	it("does not spend either configured key when the session denies both accounts", async () => {
		const { provider, urls } = await search({ restricted: true });
		expect(provider).toBe("openai");
		expect(urls).toEqual([openai]);
	});

	it("keeps automatic web/parallel native-first when both keys exist", async () => {
		const { provider, urls } = await search({ chain: ["web/parallel"] });
		expect(provider).toBe("parallel");
		expect(urls).toEqual([parallel]);
	});
});
