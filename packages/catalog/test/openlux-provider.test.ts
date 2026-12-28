import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { openluxModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl, Model } from "@oh-my-pi/pi-catalog/types";

const BASE_URL = "https://api.openlux.ai/v1";

/** A `GET /v1/models` row in OpenLux's shape: no prices or limits, capabilities only in `tags`. */
function row(id: string, options: { type?: string; endpoints?: string[]; tags?: string } = {}) {
	return {
		id,
		object: "model",
		created: 1626777600,
		owned_by: "custom",
		supported_endpoint_types: options.endpoints ?? ["openai"],
		model_type: options.type ?? "对话",
		tags: options.tags ?? "对话",
	};
}

function rosterFetch(rows: object[], calls?: string[]): FetchImpl {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		calls?.push(`${new Headers(init?.headers).get("authorization")} ${String(input)}`);
		return Response.json({ object: "list", data: rows, success: true });
	}) as FetchImpl;
}

let tempDir: string | undefined;

afterEach(async () => {
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	tempDir = undefined;
});

async function discover(rows: object[], options: { apiKey?: string; calls?: string[]; cacheDbPath?: string } = {}) {
	tempDir ??= await fs.mkdtemp(path.join(os.tmpdir(), "omp-openlux-"));
	const result = await resolveProviderModels(
		{
			...openluxModelManagerOptions({
				apiKey: options.apiKey ?? "sk-openlux",
				fetch: rosterFetch(rows, options.calls),
			}),
			cacheDbPath: options.cacheDbPath ?? path.join(tempDir, "models.db"),
		},
		"online",
	);
	return new Map(result.models.map(model => [model.id, model as Model<"openai-completions">]));
}

describe("OpenLux discovery", () => {
	test("keeps only chat rows served on Chat Completions", async () => {
		const calls: string[] = [];
		const byId = await discover(
			[
				row("gpt-5.4-nano", { endpoints: ["openai", "openai-response"] }),
				row("claude-sonnet-5", { endpoints: ["anthropic", "openai"] }),
				// Responses-only chat model.
				row("gpt-5.4-pro", { endpoints: ["openai-response"] }),
				// Image and audio rows, including ones that also list `openai`.
				row("gemini-3.1-flash-image", { type: "图像", endpoints: ["gemini", "openai"] }),
				row("gemini-3.8-flash-tts", { type: "音视频", endpoints: ["gemini", "openai", "geminitts"] }),
				row("doubao-seedance-2-6-261215", { type: "音视频", endpoints: ["Doubao video"] }),
				row("text-embedding-3-large", { type: "检索", endpoints: ["Embedding"] }),
			],
			{ calls },
		);

		expect([...byId.keys()].sort()).toEqual(["claude-sonnet-5", "gpt-5.4-nano"]);
		expect(calls[0]).toBe(`Bearer sk-openlux ${BASE_URL}/models`);
		for (const model of byId.values()) {
			expect(model).toMatchObject({ api: "openai-completions", provider: "openlux", baseUrl: BASE_URL });
		}
	});

	test("keeps plain OpenAI rows from a proxy that omits model_type and supported_endpoint_types", async () => {
		const byId = await discover([{ id: "gpt-5.4-nano", object: "model", owned_by: "openai" }]);
		expect([...byId.keys()]).toEqual(["gpt-5.4-nano"]);
	});

	test("first-party vendor ids take the vendor's limits, modalities and reasoning, not another gateway's", async () => {
		const vendors = {
			"claude-sonnet-5": "anthropic",
			"gpt-5.4-nano": "openai",
			"gemini-3.1-flash-lite": "google",
			"glm-5.3": "zai",
		} as const;
		// Deliberately sparse tags: the vendor row is the source of truth.
		const byId = await discover(Object.keys(vendors).map(id => row(id)));

		for (const id in vendors) {
			const vendor = getBundledModel(vendors[id as keyof typeof vendors], id);
			expect(byId.get(id)).toMatchObject({
				name: vendor.name,
				reasoning: vendor.reasoning,
				input: vendor.input,
				contextWindow: vendor.contextWindow,
				maxTokens: vendor.maxTokens,
			});
		}
	});

	test("a dated snapshot takes its alias's vendor row, so gpt-4.1 snapshots get no reasoning_effort", async () => {
		const byId = await discover([row("gpt-4.1-2025-04-14", { tags: "对话,识图,1M" })]);
		const alias = getBundledModel("openai", "gpt-4.1");
		expect(byId.get("gpt-4.1-2025-04-14")).toMatchObject({
			reasoning: false,
			contextWindow: alias.contextWindow,
			maxTokens: alias.maxTokens,
		});
		expect(byId.get("gpt-4.1-2025-04-14")?.thinking).toBeUndefined();
	});

	test("other ids read image input, reasoning and context from the row's tags", async () => {
		const byId = await discover([
			row("doubao-seed-2-1-pro-260628", { tags: "对话,工具,识图,思考,256K" }),
			row("deepseek-v4.1-flash", { tags: "对话,工具,思考,识图,1M" }),
			row("qwen-flash", { tags: "对话,1M" }),
		]);

		expect(byId.get("doubao-seed-2-1-pro-260628")).toMatchObject({
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 256_000,
		});
		expect(byId.get("deepseek-v4.1-flash")).toMatchObject({
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 1_000_000,
		});
		// No `思考` tag: no guessed reasoning controls.
		expect(byId.get("qwen-flash")).toMatchObject({ reasoning: false, input: ["text"], contextWindow: 1_000_000 });
		expect(byId.get("qwen-flash")?.thinking).toBeUndefined();
	});

	test("no price is surfaced, since OpenLux rates depend on the key's account group", async () => {
		const byId = await discover([row("claude-sonnet-5"), row("qwen-flash")]);
		for (const model of byId.values()) {
			expect(model.cost).toMatchObject({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		}
	});

	test("nothing is bundled: the keyed roster is the catalog", () => {
		expect(getBundledModels("openlux")).toEqual([]);
	});

	test("a second key never reads the first key's cached roster", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-openlux-"));
		const cacheDbPath = path.join(tempDir, "shared.db");
		const first = await discover([row("claude-sonnet-5")], { apiKey: "sk-a", cacheDbPath });
		expect([...first.keys()]).toEqual(["claude-sonnet-5"]);

		expect(resolveModelCacheProviderId("openlux", { apiKey: "sk-a" })).not.toBe(
			resolveModelCacheProviderId("openlux", { apiKey: "sk-b" }),
		);

		const calls: string[] = [];
		const second = await resolveProviderModels(
			{
				...openluxModelManagerOptions({ apiKey: "sk-b", fetch: rosterFetch([row("gpt-5.4-nano")], calls) }),
				cacheDbPath,
			},
			"online-if-uncached",
		);
		expect(calls[0]).toBe(`Bearer sk-b ${BASE_URL}/models`);
		expect(second.models.map(model => model.id)).toEqual(["gpt-5.4-nano"]);
	});
});

describe("OpenLux login", () => {
	test("validates a pasted key against the keyed /v1/models", async () => {
		const login = getProviderDefinition("openlux")?.login;
		if (!login) throw new Error("openlux login missing");

		const probed: string[] = [];
		const accept: FetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
			probed.push(`${new Headers(init?.headers).get("authorization")} ${String(input)}`);
			return Response.json({ object: "list", data: [row("gpt-5.4-nano")], success: true });
		};
		await expect(login({ onAuth: vi.fn(), onPrompt: async () => "  Bearer sk-test  ", fetch: accept })).resolves.toBe(
			"sk-test",
		);
		expect(probed).toEqual([`Bearer sk-test ${BASE_URL}/models`]);

		// The host answers a bad key with 401 "Invalid token".
		const reject: FetchImpl = async () =>
			Response.json({ error: { message: "Invalid token", type: "new_api_error" } }, { status: 401 });
		await expect(login({ onAuth: vi.fn(), onPrompt: async () => "sk-bogus", fetch: reject })).rejects.toThrow();
	});
});
