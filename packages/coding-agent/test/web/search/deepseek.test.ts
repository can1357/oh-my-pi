import { afterEach, beforeEach, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search/index";
import { searchDeepSeek } from "@oh-my-pi/pi-coding-agent/web/search/providers/deepseek";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const envKeys = ["DEEPSEEK_TOOLS_BASE_URL", "DEEPSEEK_TOOLS_API_KEY"] as const;
let previousEnv: (string | undefined)[];

beforeEach(() => {
	previousEnv = envKeys.map(key => process.env[key]);
	for (const key of envKeys) delete process.env[key];
});
afterEach(() => {
	for (const [index, key] of envKeys.entries()) {
		const value = previousEnv[index];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

it("uses a prefixed DeepSeek gateway with its own key through the web/deepseek role", async () => {
	const requests: unknown[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			requests.push({
				path: new URL(request.url).pathname,
				method: request.method,
				key: request.headers.get("authorization"),
				body: await request.json(),
			});
			return Response.json({ results: [{ url: "https://example.org/guide", title: "Gateway guide" }] });
		},
	});
	const authStorage = createInMemoryAuthStorage();
	try {
		process.env.DEEPSEEK_TOOLS_BASE_URL = new URL("/prefix/v1/", server.url).href;
		process.env.DEEPSEEK_TOOLS_API_KEY = "gateway-key";
		const settings = Settings.isolated({ "providers.webKeyless": false });
		const result = await runSearchQuery(
			{ query: "gateway query", model: "web/deepseek", limit: 1 },
			{ authStorage, settings },
		);
		expect(requests).toEqual([
			{
				path: "/prefix/v1/tools/search",
				method: "POST",
				key: "Bearer gateway-key",
				body: { query: "gateway query", count: 1 },
			},
		]);
		expect(result.details.response.sources[0]?.url).toBe("https://example.org/guide");
	} finally {
		server.stop(true);
		authStorage.close();
	}
});

it("uses the official credential only for the default DeepSeek endpoint", async () => {
	const requests: { url: string; key: string | null }[] = [];
	const fetch: FetchImpl = async (url, init) => {
		requests.push({ url: String(url), key: new Headers(init?.headers).get("authorization") });
		return Response.json({ results: [] });
	};
	const authStorage = createInMemoryAuthStorage();
	try {
		authStorage.keys.setRuntime("deepseek", "official-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("web", "deepseek")!;
		const params = { authStorage, fetch, modelRegistry, model, systemPrompt: "" };
		await searchDeepSeek({ ...params, query: "official query" });
		process.env.DEEPSEEK_TOOLS_BASE_URL = "https://gateway.example.org";
		await expect(searchDeepSeek({ ...params, query: "gateway query" })).rejects.toThrow("DEEPSEEK_TOOLS_API_KEY");
		expect(requests).toEqual([{ url: "https://api.deepseek.com/v1/tools/search", key: "Bearer official-key" }]);
	} finally {
		authStorage.close();
	}
});

it.each([
	["https://gateway.example.org", undefined, "Set DEEPSEEK_TOOLS_API_KEY"],
	[undefined, "gateway-key", "Set DEEPSEEK_TOOLS_BASE_URL"],
	["ftp://gateway.example.org", "gateway-key", "expected an HTTP or HTTPS URL"],
	["https://user:secret@gateway.example.org", "gateway-key", "URL credentials are not allowed"],
	["https://gateway.example.org/v1?tenant=example", "gateway-key", "query strings and fragments are not allowed"],
	["https://gateway.example.org/v1#section", "gateway-key", "query strings and fragments are not allowed"],
])("reports the gateway configuration error through web/deepseek (%s)", async (url, key, expected) => {
	if (url !== undefined) process.env.DEEPSEEK_TOOLS_BASE_URL = url;
	if (key !== undefined) process.env.DEEPSEEK_TOOLS_API_KEY = key;
	const authStorage = createInMemoryAuthStorage();
	try {
		authStorage.keys.setRuntime("deepseek", "official-key");
		const result = await runSearchQuery(
			{ query: "gateway query", model: "web/deepseek" },
			{ authStorage, settings: Settings.isolated() },
		);
		expect(result.details.error).toContain(expected);
	} finally {
		authStorage.close();
	}
});
