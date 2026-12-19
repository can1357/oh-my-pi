import { afterEach, describe, expect, it } from "bun:test";
import type { Api, AuthStorage, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { fetchReadUrl } from "@oh-my-pi/pi-coding-agent/tools/fetch";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { mockFetch } from "../helpers/fetch-mock";
import { isolateEnv } from "../helpers/Ucodingagen6";

const KEY = "selected-glm-key";
const PAGE_URL = "https://example.com/article";
const JINA_URL = `https://r.jina.ai/${PAGE_URL}`;
const LOCAL_PROSE = "This article is available directly from the publisher and reads fine locally. ";
const ARTICLE = `<html><body><article><h1>Local article</h1><p>${LOCAL_PROSE.repeat(4)}</p></article></body></html>`;
const CHALLENGE = '<html><body><form><input type="hidden" name="js_challenge"></form></body></html>';
const ZAI_CONTENT = `# Z.AI article\n\n${"Content read by Z.AI's Web Reader. ".repeat(8)}`.trim();
/** `ReaderResponse` shape from https://docs.z.ai/api-reference/tools/web-reader. */
const ZAI_REPLY = {
	id: "20251215101559c2a7c3c0a0b54c3b",
	created: 1765764959,
	request_id: "20251215101559c2a7c3c0a0b54c3b",
	reader_result: { title: "Z.AI article", description: "", url: PAGE_URL, content: ZAI_CONTENT, metadata: {} },
};

const CHAT = {
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 131_072,
} satisfies Partial<ModelSpec<Api>>;
const zai = buildModel({
	...CHAT,
	id: "glm-5.3",
	name: "GLM-5.3",
	provider: "zai",
	api: "anthropic-messages",
	baseUrl: "https://api.z.ai/api/anthropic",
});
const zhipu = buildModel({
	...CHAT,
	id: "glm-5.4",
	name: "GLM-5.4",
	provider: "zhipu-coding-plan",
	api: "openai-completions",
	baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
});
const claude = buildModel({
	...CHAT,
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	provider: "anthropic",
	api: "anthropic-messages",
	baseUrl: "https://api.anthropic.com",
});

isolateEnv([
	"ZAI_API_KEY",
	"ZHIPU_API_KEY",
	"ANTHROPIC_API_KEY",
	"JINA_API_KEY",
	"FIRECRAWL_API_KEY",
	"PARALLEL_API_KEY",
]);

interface Sent {
	url: string;
	headers: Headers;
	body?: unknown;
}

describe("read URL: Z.AI Web Reader for GLM sessions", () => {
	const storages: AuthStorage[] = [];

	afterEach(() => {
		for (const storage of storages.splice(0)) storage.close();
	});

	/**
	 * Read {@link PAGE_URL} in a session on `model`, with `keys` stored per provider. The page answers `page`,
	 * Z.AI's reader answers `zai`, Jina answers 404; every request is recorded.
	 */
	async function read(
		model: Model<Api>,
		settings: Record<string, unknown>,
		{
			keys = {},
			page = ARTICLE,
			zaiReply = { status: 200, body: ZAI_REPLY },
		}: { keys?: Record<string, string[]>; page?: string; zaiReply?: { status: number; body: object } } = {},
	) {
		const authStorage = createInMemoryAuthStorage();
		storages.push(authStorage);
		for (const [provider, values] of Object.entries(keys)) {
			await authStorage.credentials.set(
				provider,
				values.map(key => ({ type: "api_key" as const, key })),
			);
		}
		const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
		const sent: Sent[] = [];
		const session: ToolSession = {
			cwd: process.cwd(),
			hasUI: false,
			settings: Settings.isolated({ "tools.maxTimeout": 5, ...settings }),
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			getSessionId: () => "glm-session",
			getActiveModel: () => model,
			modelRegistry,
			fetch: mockFetch((input, init) => {
				const url = String(input);
				// The native reader hands its JSON body over as bytes.
				const body = init?.body instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(init.body)) : undefined;
				sent.push({ url, headers: new Headers(init?.headers), body });
				if (url === PAGE_URL) return new Response(page, { headers: { "content-type": "text/html" } });
				if (url.endsWith("/api/paas/v4/reader")) return Response.json(zaiReply.body, { status: zaiReply.status });
				return new Response(null, { status: 404 });
			}),
		};
		const result = await fetchReadUrl(session, { path: PAGE_URL });
		return { method: result.details.method, text: result.content, sent, modelRegistry };
	}

	const remoteUrls = (sent: Sent[]) => sent.map(request => request.url).filter(url => url !== PAGE_URL);

	it("reads through the model's own host with its key when zai is the preferred reader", async () => {
		const { method, text, sent } = await read(zai, { "providers.fetch": "zai" }, { keys: { zai: [KEY] } });

		const reader = sent.find(request => request.url === "https://api.z.ai/api/paas/v4/reader");
		expect(reader?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
		expect(reader?.body).toEqual({ url: PAGE_URL, return_format: "markdown", no_cache: true });
		expect(method).toBe("zai");
		expect(text).toContain("Content read by Z.AI's Web Reader.");
		expect(text).not.toContain(LOCAL_PROSE.trim());
	});

	it("reads a Zhipu Coding Plan session through the mainland host", async () => {
		const { method, sent } = await read(
			zhipu,
			{ "providers.fetch": "zai" },
			{ keys: { "zhipu-coding-plan": [KEY] } },
		);

		expect(remoteUrls(sent)).toEqual(["https://open.bigmodel.cn/api/paas/v4/reader"]);
		expect(method).toBe("zai");
	});

	it("never asks Z.AI in auto mode, even when a bot wall stops the direct fetch", async () => {
		const { method, sent } = await read(
			zai,
			{ "providers.fetch": "auto", "providers.webKeyless": true },
			{ keys: { zai: [KEY] }, page: CHALLENGE },
		);

		// The per-call-billed reader is an explicit choice only: auto asks Jina, never Z.AI.
		expect(remoteUrls(sent)).toEqual([JINA_URL]);
		expect(method).not.toBe("zai");
	});

	it("reads locally once without retrying or swapping the session's credential when Z.AI refuses", async () => {
		const { method, text, sent, modelRegistry } = await read(
			zai,
			{ "providers.fetch": "zai" },
			{
				keys: { zai: ["zai-key-a", "zai-key-b"] },
				zaiReply: {
					status: 429,
					body: {
						error: { code: "1113", message: "Insufficient balance or no resource package. Please recharge." },
					},
				},
			},
		);
		const sessionKey = await modelRegistry.getApiKeyForProvider("zai", "glm-session");

		const readerAuth = sent
			.filter(request => request.url.endsWith("/api/paas/v4/reader"))
			.map(request => request.headers.get("authorization"));
		expect(readerAuth).toEqual([`Bearer ${sessionKey}`]);
		expect(method).not.toBe("zai");
		expect(text).toContain("Local article");
	});

	it.each([
		["a GLM session without a Z.AI credential", zai, {}],
		["a non-GLM session with its own and a Z.AI credential", claude, { anthropic: ["anthropic-key"], zai: [KEY] }],
	])("keeps %s on the local rendering under providers.fetch: zai", async (_label, model, keys) => {
		const { text, sent } = await read(model, { "providers.fetch": "zai", "providers.webKeyless": true }, { keys });

		// No Z.AI request, and no other remote reader promoted in its place.
		expect(remoteUrls(sent)).toEqual([]);
		expect(text).toContain("Local article");
	});

	it("keeps a non-zai preferred reader that is unavailable on the local rendering", async () => {
		// `firecrawl` is named but has no key; a Parallel key exists and used to be promoted ahead of
		// local rendering on every page. A page the local reader handles must now stay local.
		const { method, text, sent } = await read(
			claude,
			{ "providers.fetch": "firecrawl" },
			{ keys: { parallel: ["parallel-key"] } },
		);

		// No remote reader promoted in the unavailable preferred reader's place.
		expect(remoteUrls(sent)).toEqual([]);
		expect(method).not.toBe("parallel");
		expect(text).toContain("Local article");
	});
});
