import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	applyChatCompletionsCompatPolicy,
	applyOpenAIExtraBody,
	type OpenAICompletionsParams,
	resolveOpenAICompatPolicy,
	resolveOpenAIRequestSetup,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { sarvamModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";

const BASE_URL = "https://api.sarvam.ai/v2";

function spec(id: string, overrides: Partial<ModelSpec<"openai-completions">> = {}): ModelSpec<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "sarvam",
		baseUrl: BASE_URL,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
		...overrides,
	};
}

/** The Chat Completions reasoning fields omp sends for `model`, with thinking at `effort`, off, or unset. */
function reasoningFields(model: Model<"openai-completions">, effort?: Effort | "off"): Record<string, unknown> {
	const params: OpenAICompletionsParams = { model: model.id, messages: [], stream: true };
	const policy = resolveOpenAICompatPolicy(
		model,
		effort === "off"
			? { endpoint: "chat-completions", disableReasoning: true }
			: { endpoint: "chat-completions", ...(effort && { reasoning: effort }) },
	);
	applyChatCompletionsCompatPolicy(params, policy);
	applyOpenAIExtraBody(params, policy.compat.extraBody);
	const { model: _model, messages: _messages, stream: _stream, store: _store, ...fields } = params;
	return fields;
}

/** A `GET /v2/models` row in Sarvam's shape. */
function row(
	id: string,
	options: { type?: string; access?: string; input?: string[]; reasoning?: boolean; displayName?: string } = {},
) {
	return {
		id,
		object: "model",
		created: 0,
		owned_by: "sarvam",
		type: options.type ?? "chat",
		access: options.access ?? "standard",
		display_name: options.displayName ?? id,
		context_length: 131072,
		modalities: { input: options.input ?? ["text"], output: ["text"] },
		...(options.reasoning && { reasoning: { can_disable: true, efforts: ["none", "low", "high"] } }),
	};
}

function rosterFetch(rows: object[], calls?: string[]): FetchImpl {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		calls?.push(`${new Headers(init?.headers).get("authorization")} ${String(input)}`);
		return Response.json({ object: "list", data: rows });
	}) as FetchImpl;
}

let tempDir: string | undefined;

afterEach(async () => {
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	tempDir = undefined;
	vi.restoreAllMocks();
});

async function discover(rows: object[], calls?: string[]) {
	tempDir ??= await fs.mkdtemp(path.join(os.tmpdir(), "omp-sarvam-"));
	return resolveProviderModels(
		{
			...sarvamModelManagerOptions({ apiKey: "sk_test", fetch: rosterFetch(rows, calls) }),
			cacheDbPath: path.join(tempDir, "models.db"),
		},
		"online",
	);
}

// Expected bodies are the ones measured against https://api.sarvam.ai/v2/chat/completions (2026-12-15).
describe("Sarvam reasoning request bodies", () => {
	test("Sarvam 105B offers low/medium/high and turns reasoning off with `none`", () => {
		const model = buildModel(spec("sarvam-105b"));
		expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High]);
		expect(reasoningFields(model, Effort.Medium)).toEqual({ reasoning_effort: "medium" });
		expect(reasoningFields(model, "off")).toEqual({ reasoning_effort: "none" });
	});

	test("GLM 5.3 and 5.3 Flash offer only the tiers the host accepts and send `low` when off", () => {
		// The host returns 400 for minimal, medium, xhigh and none on both ids.
		for (const id of ["glm5.3", "glm5.3-flash"]) {
			const model = buildModel(spec(id));
			expect(model.identity).toMatchObject({ class: "glm", revision: "5.3.0" });
			expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
			expect(model.thinking?.requiresEffort).toBe(true);
			expect(reasoningFields(model, "off")).toEqual({ reasoning_effort: "low" });
		}
	});

	test("Qwen 3.8 27B reads as revision 3.8 and never sends the rejected `enable_thinking`", () => {
		const model = buildModel(spec("qwen38-27b", { input: ["text", "image"] }));
		// The bare `qwen` revision prefix alone would read `qwen38` as revision 38.
		expect(model.identity).toMatchObject({ class: "qwen", revision: "3.8.0" });
		expect(reasoningFields(model, Effort.High)).toEqual({ reasoning_effort: "high" });
		expect(reasoningFields(model, "off")).toEqual({ reasoning_effort: "none" });
	});

	test("the DeepSeek V4.1 Flash 1017 and 1214 lanes take the Flash ladder and turn off with `none`", () => {
		for (const id of ["deepseekv4.1-flash-1017", "deepseekv4.1-flash-1017-interactive", "deepseekv4.1-flash-1214"]) {
			const model = buildModel(spec(id, { input: ["text", "image"] }));
			expect(model.identity).toMatchObject({ class: "deepseek", family: "flash", revision: "4.1.0" });
			expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
			expect(reasoningFields(model, "off")).toEqual({ reasoning_effort: "none" });
		}
	});

	test("Gemma 4 keeps a ladder on a bare row that publishes no reasoning block, and stays off unless asked", () => {
		const model = buildModel(spec("gemma4", { reasoning: false, input: ["text", "image"] }));
		expect(model.reasoning).toBe(true);
		expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(reasoningFields(model)).toEqual({});
		expect(reasoningFields(model, Effort.High)).toEqual({ reasoning_effort: "high" });
		expect(reasoningFields(model, "off")).toEqual({ reasoning_effort: "none" });
	});
});

describe("Sarvam request limits and headers", () => {
	test("a discovered Sarvam 105B row keeps a 16K output reserve inside its 128K window", async () => {
		// `/v2/models` publishes the window but no output cap. 105B's tokenizer counts about
		// 1.76x the chars/4 estimate, so the 32K reserve the other rows get could overflow it.
		const { models } = await discover([
			{ ...row("sarvam-105b", { reasoning: true }), context_length: 128000 },
			row("glm5.3", { reasoning: true }),
		]);
		const sarvam = models.find(model => model.id === "sarvam-105b");
		expect(sarvam).toMatchObject({ contextWindow: 128000, maxTokens: 16384 });
		expect(models.find(model => model.id === "glm5.3")?.maxTokens).toBe(32768);
	});

	test("Gemma 4 routes a conversation by `x-session-affinity`, and no model gets `prompt_cache_key`", () => {
		const headersFor = (id: string) => {
			const model = buildModel(spec(id, { input: ["text", "image"] }));
			expect(model.compat.supportsPromptCacheKey).toBeFalsy();
			const { headers } = resolveOpenAIRequestSetup(model, {
				apiKey: "sk_test",
				messages: [],
				sessionId: "conv-1",
			});
			return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
		};
		expect(headersFor("gemma4")["x-session-affinity"]).toBe("conv-1");
		for (const id of ["sarvam-105b", "glm5.3", "deepseekv4.1-flash-1214", "qwen38-27b"]) {
			expect(headersFor(id)["x-session-affinity"]).toBeUndefined();
		}
	});
});

describe("Sarvam discovery", () => {
	test("keeps only serverless chat rows, without the voice-agent variant", async () => {
		const calls: string[] = [];
		const { models } = await discover(
			[
				row("glm5.3", { reasoning: true }),
				row("deepseekv4-pro", { access: "provisioned", reasoning: true }),
				row("clef", { type: "decision" }),
				row("embeddinggemma-2", { type: "embedding" }),
				row("sarvam-105b-conversations"),
				row("sarvam-next", { input: ["text", "image"], reasoning: true, displayName: "Sarvam Next" }),
			],
			calls,
		);
		// The unseeded reasoning row also looks up a published effort ladder elsewhere.
		expect(calls.filter(call => call.includes("api.sarvam.ai"))).toEqual([`Bearer sk_test ${BASE_URL}/models`]);
		expect(models.map(model => model.id).sort()).toEqual(["glm5.3", "sarvam-next"]);
		// The live roster is authoritative: seed rows it no longer lists are pruned.
		expect(models.some(model => model.id === "sarvam-105b")).toBe(false);

		const unseeded = models.find(model => model.id === "sarvam-next");
		expect(unseeded).toMatchObject({ name: "Sarvam Next", reasoning: true, input: ["text", "image"] });
		// The row's own none/low/high ladder and off switch survive discovery.
		expect(unseeded?.thinking?.efforts).toEqual([Effort.Low, Effort.High]);
		expect(unseeded?.thinking?.requiresEffort).toBe(false);
		expect(reasoningFields(unseeded!, "off")).toEqual({ reasoning_effort: "none" });
	});

	test("keeps plain OpenAI rows from a proxy that omits type and access", async () => {
		const { models } = await discover([{ id: "sarvam-next", object: "model", owned_by: "proxy" }]);
		expect(models.map(model => model.id)).toEqual(["sarvam-next"]);
	});

	test("a proxy row's boolean reasoning flag keeps its thinking controls", async () => {
		const { models } = await discover([
			{ id: "sarvam-proxy-a", object: "model", owned_by: "proxy", reasoning: true },
			{ id: "sarvam-proxy-b", object: "model", owned_by: "proxy", supports_reasoning: true },
			{ id: "sarvam-proxy-c", object: "model", owned_by: "proxy" },
		]);
		for (const id of ["sarvam-proxy-a", "sarvam-proxy-b"]) {
			const model = models.find(candidate => candidate.id === id);
			expect(model?.reasoning).toBe(true);
			expect(clampThinkingLevelForModel(model, Effort.High)).toBeDefined();
		}
		// A row with no reasoning signal stays a plain chat model.
		expect(models.find(model => model.id === "sarvam-proxy-c")?.reasoning).toBe(false);
	});

	test("a seeded id keeps its reviewed KDL ladder over the row's", async () => {
		// The row advertises none/low/high; the reviewed GLM 5.3 rule says low/high/max and cannot turn off.
		const { models } = await discover([row("glm5.3", { reasoning: true })]);
		const glm = models.find(model => model.id === "glm5.3");
		expect(glm?.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(glm?.thinking?.requiresEffort).toBe(true);
	});

	test("a row that cannot disable reasoning keeps its ladder, default and lock", async () => {
		const { models } = await discover([
			{
				id: "sarvam-locked",
				type: "chat",
				access: "standard",
				reasoning: { can_disable: false, efforts: ["low", "medium", "high"], default_effort: "medium" },
			},
		]);
		const locked = models.find(model => model.id === "sarvam-locked");
		expect(locked?.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High]);
		// Sarvam's published default_effort, not the ladder's lowest tier.
		expect(locked?.thinking?.defaultLevel).toBe(Effort.Medium);
		expect(locked?.thinking?.requiresEffort).toBe(true);
	});

	test("a row's live input modalities win over the seed's", async () => {
		const { models } = await discover([row("glm5.3-flash", { input: ["text"], reasoning: true })]);
		expect(models.find(model => model.id === "glm5.3-flash")?.input).toEqual(["text"]);
	});

	test("scopes the model cache to the configured endpoint, never the key", () => {
		const canonical = resolveModelCacheProviderId("sarvam", {});
		expect(sarvamModelManagerOptions({ apiKey: "sk_a" }).cacheProviderId).toBe(canonical);
		expect(resolveModelCacheProviderId("sarvam", { baseUrl: `${BASE_URL}/`, apiKey: "sk_b" })).toBe(canonical);

		const proxied = sarvamModelManagerOptions({
			apiKey: "sk_a",
			baseUrl: "https://proxy.example/v2",
		}).cacheProviderId;
		expect(proxied).toBe(resolveModelCacheProviderId("sarvam", { baseUrl: "https://proxy.example/v2" }));
		expect(proxied).not.toBe(canonical);
	});
});

describe("Sarvam login", () => {
	test("validates a pasted key with a one-token completion, since /v2/models is public", async () => {
		const login = getProviderDefinition("sarvam")?.login;
		if (!login) throw new Error("sarvam login missing");

		const probed: string[] = [];
		const accept: FetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as { model: string };
			probed.push(`${new Headers(init?.headers).get("authorization")} ${String(input)} ${body.model}`);
			return Response.json({ choices: [] });
		};
		await expect(login({ onAuth: vi.fn(), onPrompt: async () => "  Bearer sk_test  ", fetch: accept })).resolves.toBe(
			"sk_test",
		);
		expect(probed).toEqual([`Bearer sk_test ${BASE_URL}/chat/completions sarvam-105b`]);

		// The host answers a bad key with 403 invalid_api_key_error.
		const reject: FetchImpl = async () =>
			Response.json(
				{ error: { message: "Invalid or missing authentication credentials", code: "invalid_api_key_error" } },
				{ status: 403 },
			);
		await expect(login({ onAuth: vi.fn(), onPrompt: async () => "sk_bogus", fetch: reject })).rejects.toThrow();
	});
});
