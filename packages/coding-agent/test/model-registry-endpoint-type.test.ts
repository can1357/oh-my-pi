import { describe, expect, test } from "bun:test";
import { writeThinkingCapability } from "@oh-my-pi/pi-catalog/thinking-capability";
import type { FetchImpl, Model } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { writesToolCallsAsText } from "@oh-my-pi/pi-ai/utils/stream-markup-healing";
import { capturePayload } from "../../ai/test/helpers/tai8";
import { offlineFetch, useRegistryFixture, writeProviders } from "./helpers/t-model-3";

const DEEPSEEK = "deepseek-ai/DeepSeek-V4.1-Flash";

describe("provider endpoint type (models.yml `type`)", () => {
	const fx = useRegistryFixture("pi-test-endpoint-type-");
	const open = async (providers: Record<string, unknown>, fetch: FetchImpl = offlineFetch) =>
		new ModelRegistry(fx.auth, await writeProviders(fx.dir.join("models.yml"), providers), {
			fetch,
			cacheDbPath: fx.dir.join("models.db"),
		});
	const sglangProvider = (extra: Record<string, unknown> = {}) => ({
		type: "sglang",
		baseUrl: "https://hosted.example.invalid/v1",
		apiKey: "HOSTED_API_KEY",
		models: [{ id: DEEPSEEK }],
		...extra,
	});

	test("a typed provider without api serves chat completions under its engine's rules", async () => {
		const registry = await open({
			"hosted-deepseek": sglangProvider(),
			"untyped-deepseek": { ...sglangProvider(), type: undefined, api: "openai-completions" },
		});
		expect(registry.getError()).toBeUndefined();
		const typed = registry.find("hosted-deepseek", DEEPSEEK);
		expect(typed).toMatchObject({
			provider: "hosted-deepseek",
			providerType: "sglang",
			api: "openai-completions",
			compat: {
				thinkingFormat: "chat-template",
				reasoningDisableMode: "chat-template-thinking-false",
				handoffToolChoice: "omit",
			},
		});
		const untyped = registry.find("untyped-deepseek", DEEPSEEK);
		expect(untyped?.providerType).toBeUndefined();
		expect(untyped?.compat).toMatchObject({ thinkingFormat: "openai" });
		expect(untyped?.compat).not.toMatchObject({ handoffToolChoice: "omit" });
	});

	test.each([
		["lmdeploy", { thinkingFormat: "chat-template", reasoningDisableMode: "chat-template-thinking-false" }],
		["tensorrt-llm", { thinkingFormat: "openai", reasoningDisableMode: "none-effort" }],
	])("a KDL-declared engine type (%s) loads and resolves that engine's dialect", async (engine, compat) => {
		const registry = await open({ "gpu-box": sglangProvider({ type: engine }) });
		expect(registry.getError()).toBeUndefined();
		expect(registry.find("gpu-box", DEEPSEEK)).toMatchObject({
			providerType: engine,
			api: "openai-completions",
			compat,
		});
	});

	test("a provider's name implies the engine it starts or ends with; two engines or a catalog provider imply none", async () => {
		const untyped = { ...sglangProvider(), type: undefined, api: "openai-completions" };
		const registry = await open({
			"vllm-box": untyped,
			"acme-sglang": untyped,
			"aphrodite-prod": untyped,
			"ollama-vllm": untyped,
			"ollama-cloud": untyped,
		});
		expect(registry.getError()).toBeUndefined();
		expect(registry.find("vllm-box", DEEPSEEK)).toMatchObject({
			providerType: "vllm",
			compat: { thinkingFormat: "chat-template" },
		});
		expect(registry.find("acme-sglang", DEEPSEEK)?.providerType).toBe("sglang");
		expect(registry.find("aphrodite-prod", DEEPSEEK)?.providerType).toBe("vllm");
		const ambiguous = registry.find("ollama-vllm", DEEPSEEK);
		expect(ambiguous?.providerType).toBeUndefined();
		expect(ambiguous?.compat).toMatchObject({ thinkingFormat: "openai" });
		expect(registry.find("ollama-cloud", DEEPSEEK)?.providerType).toBeUndefined();
	});

	test("modelOverrides keep the provider's endpoint type", async () => {
		const registry = await open({
			"hosted-deepseek": sglangProvider({
				modelOverrides: { [DEEPSEEK]: { name: "Renamed", contextWindow: 64_000 } },
			}),
		});
		expect(registry.find("hosted-deepseek", DEEPSEEK)).toMatchObject({
			name: "Renamed",
			contextWindow: 64_000,
			providerType: "sglang",
			compat: { thinkingFormat: "chat-template" },
		});
	});

	test("a gateway type applies the gateway's rules to static models", async () => {
		const registry = await open({
			"my-relay": {
				type: "openrouter",
				baseUrl: "https://relay.example.invalid/api/v1",
				apiKey: "RELAY_KEY",
				models: [{ id: "anthropic/claude-sonnet-4.5" }],
			},
		});
		expect(registry.find("my-relay", "anthropic/claude-sonnet-4.5")).toMatchObject({
			providerType: "openrouter",
			compat: { thinkingFormat: "openrouter" },
		});
	});

	test("custom-named ollama discovery resolves ollama's rules", async () => {
		const fetch: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://ollama.example.invalid:11434/api/tags") {
				return Response.json({ models: [{ name: "qwen3:8b", model: "qwen3:8b" }] });
			}
			if (url === "http://ollama.example.invalid:11434/api/show") {
				return Response.json({ capabilities: ["completion", "thinking", "tools"] });
			}
			return new Response("not found", { status: 404 });
		};
		const registry = await open(
			{
				"gpu-box": {
					baseUrl: "http://ollama.example.invalid:11434",
					auth: "none",
					api: "openai-completions",
					discovery: { type: "ollama" },
				},
			},
			fetch,
		);
		await registry.refreshProvider("gpu-box", "online");
		expect(registry.find("gpu-box", "qwen3:8b")).toMatchObject({
			providerType: "ollama",
			compat: { reasoningDisableMode: "none-effort" },
		});
	});

	test("custom-named LM Studio discovery preserves tool schemas on handoffs", async () => {
		const fetch: FetchImpl = async input =>
			String(input) === "http://lms.example.invalid:1234/v1/models"
				? Response.json({ data: [{ id: "local-model" }] })
				: new Response("not found", { status: 404 });
		const registry = await open(
			{
				"desk-lms": {
					baseUrl: "http://lms.example.invalid:1234/v1",
					auth: "none",
					api: "openai-completions",
					discovery: { type: "lm-studio" },
				},
			},
			fetch,
		);
		await registry.refreshProvider("desk-lms", "online");
		expect(registry.find("desk-lms", "local-model")).toMatchObject({
			providerType: "lm-studio",
			compat: { handoffToolChoice: "omit" },
		});
	});

	test("an explicit type applies to generic model-list discovery", async () => {
		const fetch: FetchImpl = async input =>
			String(input) === "http://vllm.example.invalid:8000/v1/models"
				? Response.json({ data: [{ id: DEEPSEEK }] })
				: new Response("not found", { status: 404 });
		const registry = await open(
			{
				"vllm-box": {
					type: "vllm",
					baseUrl: "http://vllm.example.invalid:8000/v1",
					auth: "none",
					discovery: { type: "openai-models-list" },
				},
			},
			fetch,
		);
		expect(registry.getError()).toBeUndefined();
		await registry.refreshProvider("vllm-box", "online");
		expect(registry.find("vllm-box", DEEPSEEK)).toMatchObject({
			providerType: "vllm",
			api: "openai-completions",
			compat: { thinkingFormat: "chat-template" },
		});
	});

	test("rejects a type that contradicts the one discovery implies", async () => {
		const registry = await open({
			"gpu-box": {
				type: "vllm",
				baseUrl: "http://ollama.example.invalid:11434",
				auth: "none",
				discovery: { type: "ollama" },
			},
		});
		expect(registry.getError()?.message).toContain(
			'"type: vllm" conflicts with "discovery.type: ollama", which implies type "ollama"',
		);
	});
});

describe("provider endpoint type detection", () => {
	const fx = useRegistryFixture("pi-test-endpoint-detection-");
	const HOST = "http://gpu.example.invalid:8000";
	const vllmListing = {
		object: "list",
		data: [{ id: DEEPSEEK, object: "model", created: 1, owned_by: "vllm", root: DEEPSEEK, max_model_len: 131072 }],
	};
	const untyped = (extra: Record<string, unknown> = {}) => ({
		baseUrl: `${HOST}/v1`,
		api: "openai-completions",
		auth: "none",
		models: [{ id: DEEPSEEK }],
		...extra,
	});
	/** A fetch that records every URL it is asked for on the probed host. */
	const serve = (route: (url: string) => Response | Promise<Response>) => {
		const requests: string[] = [];
		const fetch: FetchImpl = async input => {
			const url = String(input);
			if (!url.startsWith(HOST)) return new Response("not found", { status: 404 });
			requests.push(url);
			return await route(url);
		};
		return { fetch, requests };
	};
	const open = async (providers: Record<string, unknown>, fetch: FetchImpl) =>
		new ModelRegistry(fx.auth, await writeProviders(fx.dir.join("models.yml"), providers), {
			fetch,
			cacheDbPath: fx.dir.join("models.db"),
		});

	test("an untyped provider takes the engine its listing fingerprints, and later registries reuse it", async () => {
		const vllm = serve(url =>
			url === `${HOST}/v1/models` ? Response.json(vllmListing) : new Response("not found", { status: 404 }),
		);
		const registry = await open({ "gpu-box": untyped() }, vllm.fetch);
		expect(registry.find("gpu-box", DEEPSEEK)?.providerType).toBeUndefined();
		await registry.refresh("online-if-uncached");
		expect(registry.find("gpu-box", DEEPSEEK)).toMatchObject({
			providerType: "vllm",
			compat: { thinkingFormat: "chat-template" },
		});
		// A decisive listing needs no engine-specific routes.
		expect(vllm.requests).toEqual([`${HOST}/v1/models`]);

		const offline = serve(() => {
			throw new Error("offline");
		});
		const reopened = await open({ "gpu-box": untyped() }, offline.fetch);
		expect(reopened.find("gpu-box", DEEPSEEK)).toMatchObject({
			providerType: "vllm",
			compat: { thinkingFormat: "chat-template" },
		});
		await reopened.refresh("online-if-uncached");
		expect(offline.requests).toEqual([]);
	});

	const ds4 = () =>
		serve(url =>
			url === `${HOST}/v1/models`
				? Response.json({ object: "list", data: [{ id: DEEPSEEK, object: "model", owned_by: "ds4.c" }] })
				: new Response("not found", { status: 404 }),
		);

	test("DS4 detection keeps the learned thinking-off request even when handoff omission is disabled", async () => {
		const provider = untyped({ compat: { handoffToolChoice: "none" } });
		writeThinkingCapability(
			{ provider: "gpu-box", api: "openai-completions", baseUrl: provider.baseUrl, id: DEEPSEEK },
			{
				disable: {
					checkedAt: Date.now(),
					mode: "chat-template-thinking-false",
					attempts: [{ mode: "chat-template-thinking-false", accepted: true, observed: false }],
				},
			},
			fx.dir.join("models.db"),
		);
		const registry = await open({ "gpu-box": provider }, ds4().fetch);
		const turn = () =>
			capturePayload(registry.find("gpu-box", DEEPSEEK) as Model<"openai-completions">, undefined, {
				disableReasoning: true,
			});
		const before = await turn();
		expect(before.chat_template_kwargs).toMatchObject({ thinking: false, enable_thinking: false });
		await registry.refresh("online-if-uncached");
		expect(registry.find("gpu-box", DEEPSEEK)?.providerType).toBe("ds4.c");
		expect(await turn()).toEqual(before);
	});

	test("DS4 detection preserves handoff schemas unless the model opts back into none", async () => {
		const server = ds4();
		const registry = await open(
			{
				"gpu-box": untyped({
					models: [{ id: DEEPSEEK }, { id: "other", compat: { handoffToolChoice: "none" } }],
				}),
			},
			server.fetch,
		);
		expect(registry.find("gpu-box", DEEPSEEK)?.compat).not.toMatchObject({ handoffToolChoice: "omit" });
		await registry.refresh("online-if-uncached");
		expect(registry.find("gpu-box", DEEPSEEK)).toMatchObject({
			providerType: "ds4.c",
			compat: { handoffToolChoice: "omit" },
		});
		expect(registry.find("gpu-box", "other")).toMatchObject({
			providerType: "ds4.c",
			compat: { handoffToolChoice: "none" },
		});
	});

	test("an explicit type is never probed", async () => {
		const host = serve(() => Response.json(vllmListing));
		const registry = await open({ "gpu-box": untyped({ type: "sglang" }) }, host.fetch);
		await registry.refresh("online");
		expect(host.requests).toEqual([]);
		expect(registry.find("gpu-box", DEEPSEEK)?.providerType).toBe("sglang");
	});

	test("an undetectable endpoint stays untyped and is not re-probed while its negative entry is fresh", async () => {
		const gateway = serve(() => Response.json({ detail: "Not Found" }, { status: 404 }));
		const registry = await open({ "gpu-box": untyped() }, gateway.fetch);
		await registry.refresh("online-if-uncached");
		expect(registry.find("gpu-box", DEEPSEEK)?.providerType).toBeUndefined();
		expect(gateway.requests).toContain(`${HOST}/v1/models`);
		expect(gateway.requests).toContain(`${HOST}/live`);
		const probes = gateway.requests.length;
		await registry.refresh("online-if-uncached");
		const reopened = await open({ "gpu-box": untyped() }, gateway.fetch);
		await reopened.refresh("online-if-uncached");
		expect(gateway.requests).toHaveLength(probes);
	});

	test("a transport failure is not cached, so the next refresh probes again", async () => {
		const down = serve(() => {
			throw new TypeError("connection refused");
		});
		const registry = await open({ "gpu-box": untyped() }, down.fetch);
		await registry.refresh("online-if-uncached");
		expect(down.requests).toEqual([`${HOST}/v1/models`]);
		await registry.refresh("online-if-uncached");
		expect(down.requests).toEqual([`${HOST}/v1/models`, `${HOST}/v1/models`]);
		expect(registry.find("gpu-box", DEEPSEEK)?.providerType).toBeUndefined();
	});

	test("a runtime-registered provider is typed by detection too", async () => {
		const ollama = serve(url =>
			url === `${HOST}/` ? new Response("Ollama is running") : new Response("not found", { status: 404 }),
		);
		const registry = await open({}, ollama.fetch);
		registry.registerProvider("gpu-runtime", {
			baseUrl: `${HOST}/v1`,
			api: "openai-completions",
			apiKey: "none",
			models: [
				{
					id: DEEPSEEK,
					name: DEEPSEEK,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 131_072,
					maxTokens: 8192,
				},
			],
		});
		await registry.refresh("online-if-uncached");
		expect(registry.find("gpu-runtime", DEEPSEEK)).toMatchObject({
			providerType: "ollama",
			compat: { reasoningDisableMode: "none-effort" },
		});
	});
});

describe("text tool-call recovery for custom models (models.yml `compat.streamMarkupHealingPattern`)", () => {
	const fx = useRegistryFixture("pi-test-text-tool-calls-");
	const open = async (providers: Record<string, unknown>) =>
		new ModelRegistry(fx.auth, await writeProviders(fx.dir.join("models.yml"), providers), {
			fetch: offlineFetch,
			cacheDbPath: fx.dir.join("models.db"),
		});
	const hosted = (extra: Record<string, unknown> = {}) => ({
		baseUrl: "https://hosted.example.invalid/v1",
		apiKey: "HOSTED_API_KEY",
		api: "openai-completions",
		models: [{ id: DEEPSEEK }],
		...extra,
	});

	// A custom provider's model gets its class's text-call grammar; `compat` replaces it
	// per model or for a whole provider, on either OpenAI wire.
	test("a custom model takes its class's text-call grammar, and compat overrides it", async () => {
		const registry = await open({
			plain: hosted(),
			"per-model": hosted({ models: [{ id: DEEPSEEK, compat: { streamMarkupHealingPattern: "dsml" } }] }),
			"per-provider": hosted({ compat: { streamMarkupHealingPattern: "kimi" } }),
			responses: hosted({ api: "openai-responses", compat: { streamMarkupHealingPattern: "dsml" } }),
			engine: hosted({ type: "llama.cpp" }),
		});
		expect(registry.getError()).toBeUndefined();
		const recovers = (provider: string) => {
			const model = registry.find(provider, DEEPSEEK);
			const compat = model?.compat;
			if (!model || !compat || !("streamMarkupHealingPattern" in compat)) return undefined;
			return [compat.streamMarkupHealingPattern, writesToolCallsAsText(model, true)];
		};
		expect(recovers("plain")).toEqual(["dsml", true]);
		expect(recovers("per-model")).toEqual(["dsml", true]);
		expect(recovers("per-provider")).toEqual(["kimi", true]);
		expect(recovers("responses")).toEqual(["dsml", true]);
		expect(recovers("engine")).toEqual(["dsml", true]);
	});

	test("an unknown pattern is rejected instead of silently disabling recovery", async () => {
		const registry = await open({ typo: hosted({ compat: { streamMarkupHealingPattern: "deepseek" } }) });
		expect(registry.getError()?.message).toContain("streamMarkupHealingPattern");
	});
});
