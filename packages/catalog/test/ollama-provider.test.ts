import { describe, expect, test } from "bun:test";
import { streamOllama } from "@oh-my-pi/pi-ai/providers/ollama";
import type { Tool } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { ollamaModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { Api, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { modelSpec, ollamaChat, ollamaHost, type ShowReply } from "./helpers/tcatalog2";

const LOCAL_V1 = "http://127.0.0.1:11434/v1";
const localSpec = <TApi extends Api>(id: string, api: TApi, overrides: Partial<ModelSpec<TApi>> = {}) =>
	modelSpec(id, api, "ollama", { baseUrl: LOCAL_V1, ...overrides });

async function discover(ids: string[], show: (model: string) => ShowReply) {
	const host = ollamaHost(ids, show);
	const models = (await ollamaModelManagerOptions({ fetch: host.fetch }).fetchDynamicModels?.()) ?? [];
	return { host, byId: new Map(models.map(model => [model.id, model])) };
}

describe("ollama local provider discovery", () => {
	test("applies /api/show context and thinking capabilities to OpenAI-compatible local models", async () => {
		const { host, byId } = await discover(["deepseek-v4:latest"], () => ({
			capabilities: ["completion", "tools", "thinking", "vision"],
			model_info: { "deepseek4.context_length": 1_048_576 },
		}));
		const model = byId.get("deepseek-v4:latest")!;
		expect(host.showCalls).toEqual(["deepseek-v4:latest"]);
		expect(model).toMatchObject({
			api: "openai-responses",
			contextWindow: 1_048_576,
			reasoning: true,
			input: ["text", "image"],
		});
		// The ladder is rule-owned and derived at build time: DeepSeek V4's wire-exact low/high/max lineage
		// ladder and its medium/xhigh → high folds (`classes/deepseek.kdl`) outrank the generic local-Ollama
		// fallback (`providers/ollama.kdl`).
		expect(model.thinking).toBeUndefined();
		expect(buildModel(model).thinking).toEqual({
			mode: "effort",
			efforts: [Effort.Low, Effort.High, Effort.Max],
			effortMap: { [Effort.Medium]: Effort.High, [Effort.XHigh]: Effort.High },
		});
	});

	test("serves decision models as System One judges from the server root", async () => {
		const { byId } = await discover(["nimble:latest", "llama-plain:latest"], model => ({
			capabilities: model === "nimble:latest" ? ["decision"] : ["completion"],
		}));
		expect(byId.get("nimble:latest")).toMatchObject({
			api: "ollama-systemone",
			kind: "judge",
			baseUrl: "http://127.0.0.1:11434",
			input: ["text"],
		});
		expect(byId.get("llama-plain:latest")).toMatchObject({ api: "openai-responses", baseUrl: LOCAL_V1 });
	});

	test("derives the rules ladder for thinking models and skips non-reasoning models", async () => {
		const { byId } = await discover(["gemma4:e4b", "llama-plain:latest"], model => ({
			capabilities: model === "gemma4:e4b" ? ["completion", "tools", "thinking"] : ["completion", "tools"],
			model_info: {},
		}));
		// Without a class lineage ladder the generic local-Ollama fallback derives from the `thinking` capability.
		const reasoning = byId.get("gemma4:e4b")!;
		expect(reasoning.reasoning).toBe(true);
		expect(buildModel(reasoning).thinking).toEqual({
			mode: "effort",
			efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.Max],
		});
		// Non-reasoning models never send an effort, so they carry no thinking metadata.
		const plain = byId.get("llama-plain:latest")!;
		expect(plain.reasoning).toBe(false);
		expect(buildModel(plain).thinking).toBeUndefined();
	});

	test("keeps GPT-OSS on the Harmony low/medium/high ladder over the generic fallback", () => {
		// The generic fallback carries priority=-1 so the unscoped `classes/gpt-oss.kdl` Harmony ladder wins
		// the equal-rank tie instead of throwing AmbiguousOverlapError.
		expect(buildModel(localSpec("gpt-oss:20b", "openai-responses")).thinking).toEqual({
			mode: "effort",
			efforts: [Effort.Low, Effort.Medium, Effort.High],
		});
	});

	test("disables thinking with effort none on the responses route", () => {
		// A caller disabling reasoning (titles, tiny roles) sent the lowest effort "low", which Gemma 4 still
		// thinks at (12-19 s per title); Ollama honors effort "none".
		expect(buildModel(localSpec("gemma4:e4b", "openai-responses")).compat.reasoningDisableMode).toBe("none-effort");
	});

	test("uses /api/show context_length for unbundled models and caches it across fetches", async () => {
		const host = ollamaHost(["deepseek-v4-flash:cloud", "llama3.2:3b"], model => ({
			model_info:
				model === "llama3.2:3b" ? { "llama.context_length": 131_072 } : { "deepseek4.context_length": 1_048_576 },
		}));
		const options = ollamaModelManagerOptions({ fetch: host.fetch });
		const models = await options.fetchDynamicModels?.();
		await options.fetchDynamicModels?.();
		expect(Object.fromEntries((models ?? []).map(model => [model.id, model.contextWindow]))).toEqual({
			"deepseek-v4-flash:cloud": 1_048_576,
			"llama3.2:3b": 131_072,
		});
		expect(host.showCalls.sort()).toEqual(["deepseek-v4-flash:cloud", "llama3.2:3b"]);
	});

	test("falls back to 128k when /api/show is unavailable", async () => {
		const { byId } = await discover(["mystery:1b"], () => new Response(null, { status: 500 }));
		expect(byId.get("mystery:1b")?.contextWindow).toBe(128_000);
	});

	test("drops audio and video capabilities the Ollama transports cannot send", async () => {
		const { byId } = await discover(["qwen-omni:latest", "audio-only:latest"], id => ({
			capabilities:
				id === "qwen-omni:latest" ? ["completion", "vision", "audio", "video"] : { completion: true, audio: true },
			model_info: {},
		}));
		expect(byId.get("qwen-omni:latest")?.input).toEqual(["text", "image"]);
		expect(byId.get("audio-only:latest")?.input).toEqual(["text"]);
	});
});

test("ollama tool forcing limits named forced tool requests to the selected tool", async () => {
	const chat = ollamaChat([{ done: true }]);
	const model = buildModel(
		localSpec("ggml-org/gemma-3-1b-it/GGUF", "ollama-chat", { baseUrl: "http://127.0.0.1:11434", reasoning: false }),
	);
	const tool = (name: string) =>
		({
			name,
			description: name,
			parameters: { type: "object", properties: {}, additionalProperties: false },
		}) satisfies Tool;
	const eventTypes: string[] = [];
	for await (const event of streamOllama(
		model,
		{
			messages: [{ role: "user", content: "Create README.md", timestamp: Date.now() }],
			tools: [tool("read"), tool("write")],
		},
		{ apiKey: "test-key", toolChoice: { type: "function", name: "write" }, fetch: chat.fetch },
	)) {
		eventTypes.push(event.type);
	}
	expect(eventTypes).toContain("done");
	expect(chat.body()?.tool_choice).toBe("required");
	const tools = chat.body()?.tools as { function: { name: string } }[] | undefined;
	expect(tools?.map(entry => entry.function.name)).toEqual(["write"]);
});

describe("ollama reasoning effort normalization (buildModel)", () => {
	const authoredEfforts = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High];
	// A cache row or hand-written config from the remap era: reasoning-capable with `minimal` offered.
	const staleOllamaSpec = (
		api: "openai-responses" | "openai-completions",
		compat?: ModelSpec<"openai-responses">["compat"],
	) =>
		localSpec("gemma4:e4b", api, { thinking: { mode: "effort", efforts: authoredEfforts }, compat } as Partial<
			ModelSpec<typeof api>
		>);

	test("preserves an authored ollama ladder on both OpenAI routes", () => {
		const model = buildModel(staleOllamaSpec("openai-responses"));
		expect(model.thinking?.efforts).toEqual(authoredEfforts);
		expect(model.thinking?.effortMap).toBeUndefined();
		// Selections clamp within the authored range.
		expect(clampThinkingLevelForModel(model, Effort.Minimal)).toBe(Effort.Minimal);
		expect(clampThinkingLevelForModel(model, Effort.XHigh)).toBe(Effort.High);
		expect(buildModel(staleOllamaSpec("openai-completions")).thinking?.efforts).toEqual(authoredEfforts);
	});

	test("explicit compat overrides survive for live tiers", () => {
		const model = buildModel(staleOllamaSpec("openai-responses", { reasoningEffortMap: { high: "medium" } }));
		expect(model.compat.reasoningEffortMap).toEqual({ high: "medium" });
		expect(model.thinking?.effortMap).toEqual({ high: "medium" });
	});
});
