import { afterEach, describe, expect, test } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { stream, streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, Context, Tool } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { ollamaCloudModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/ollama";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { modelSpec, ollamaChat, ollamaHost } from "./helpers/tcatalog2";

const originalApiKey = Bun.env.OLLAMA_CLOUD_API_KEY;

afterEach(() => {
	if (originalApiKey === undefined) delete Bun.env.OLLAMA_CLOUD_API_KEY;
	else Bun.env.OLLAMA_CLOUD_API_KEY = originalApiKey;
});

const cloudModel: Model<"ollama-chat"> = buildModel(
	modelSpec("gpt-oss:120b", "ollama-chat", "ollama-cloud", {
		baseUrl: "https://ollama.com",
		input: ["text", "image"],
		contextWindow: 262_144,
		maxTokens: 8_192,
	}),
);

const readFileTool = {
	name: "read_file",
	description: "Read a file from disk",
	parameters: { type: "object", required: ["path"], properties: { path: { type: "string" } } } as never,
} satisfies Tool;

const userTurn = (content: string): Context => ({ messages: [{ role: "user", content, timestamp: Date.now() }] });
const readReadmeCall = { type: "toolCall" as const, id: "tool-1", name: "read_file", arguments: { path: "README.md" } };
const wireReadmeCall = { type: "function", function: { name: "read_file", arguments: { path: "README.md" } } };

/** A replayed tool round: user turn, assistant tool call (with `assistantContent`), tool result. */
function toolRound(
	user: Context["messages"][number]["content"],
	assistantContent: AssistantMessage["content"],
): Context {
	return {
		messages: [
			{ role: "user", content: user, timestamp: Date.now() } as Context["messages"][number],
			{
				role: "assistant",
				content: assistantContent,
				api: "ollama-chat",
				provider: "ollama-cloud",
				model: "gpt-oss:120b",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: Date.now(),
			},
			{
				role: "toolResult",
				toolCallId: "tool-1",
				toolName: "read_file",
				content: [{ type: "text", text: "README contents" }],
				isError: false,
				timestamp: Date.now(),
			},
		],
		tools: [readFileTool],
	};
}

async function discover(
	ids: readonly (string | { name?: string; model?: string })[],
	show?: (model: string) => Record<string, unknown> | Response,
) {
	const host = ollamaHost(ids, show);
	const options = ollamaCloudModelManagerOptions({ apiKey: "cloud-test-key", fetch: host.fetch });
	return { host, options, models: (await options.fetchDynamicModels?.()) ?? [] };
}

describe("ollama-cloud provider support", () => {
	test("resolves OLLAMA_CLOUD_API_KEY from environment", () => {
		Bun.env.OLLAMA_CLOUD_API_KEY = "ollama-cloud-test-key";
		expect(getEnvApiKey("ollama-cloud")).toBe("ollama-cloud-test-key");
	});

	test("discovers ollama-cloud models from native cloud endpoints", async () => {
		const { host, options, models } = await discover(
			[{ name: "gpt-oss:120b" }, { model: "qwen3:32b", name: "Qwen 3 32B" }],
			model =>
				model === "gpt-oss:120b"
					? {
							capabilities: ["completion", "thinking", "vision"],
							model_info: { "gpt-oss.context_length": 262_144 },
						}
					: { capabilities: ["completion", "vision"] },
		);
		expect(options.providerId).toBe("ollama-cloud");
		expect(host.authorizations.every(header => header === "Bearer cloud-test-key")).toBe(true);
		expect(host.fetch).toHaveBeenCalledWith(
			"https://ollama.com/api/tags",
			expect.objectContaining({ method: "GET" }),
		);
		expect(models.find(model => model.id === "gpt-oss:120b")).toMatchObject({
			provider: "ollama-cloud",
			api: "ollama-chat",
			baseUrl: "https://ollama.com",
			reasoning: true,
			contextWindow: 262_144,
			input: ["text", "image"],
		});
		expect(models.find(model => model.id === "qwen3:32b")).toMatchObject({
			name: "Qwen 3 32B",
			input: ["text", "image"],
		});
		expect(
			(
				await discover([{ name: "qwen3-omni:cloud" }], () => ({
					capabilities: ["completion", "vision", "audio", "video"],
				}))
			).models[0]?.input,
		).toEqual(["text", "image"]);
	});

	test("applies rule-owned effort ladders to discovered thinking models", async () => {
		// `/api/show` reports only the boolean `thinking` capability, so discovery must not synthesize a tier
		// vocabulary that would shadow the KDL ladder and clamp DeepSeek V4's `max` to `high` (#8334).
		// `deepseek-v4.1-flash` and the dated tags are the ids Ollama Cloud actually serves.
		const ladders: Record<string, Effort[]> = {
			"deepseek-v4.1-flash": [Effort.Low, Effort.High, Effort.Max],
			"deepseek-v4-flash:0731": [Effort.Low, Effort.High, Effort.Max],
			"deepseek-v4-pro:0813": [Effort.Low, Effort.High, Effort.Max],
			"deepseek-v4-flash": [Effort.Low, Effort.High, Effort.Max],
			"glm-5.3": [Effort.Low, Effort.High, Effort.Max],
			// GLM-5.2 stays on Ollama Cloud's two-tier high/max scale.
			"glm-5.2": [Effort.High, Effort.Max],
		};
		const { models } = await discover(Object.keys(ladders), () => ({
			capabilities: ["completion", "thinking"],
			model_info: { "deepseek.context_length": 1_048_576 },
		}));
		// No ladder may advertise `minimal`: `/api/chat` rejects it (`invalid think value: "minimal"`).
		for (const model of models) expect(getSupportedEfforts(buildModel(model)), model.id).toEqual(ladders[model.id]);
		expect(buildModel(models.find(model => model.id === "glm-5.2")!).thinking).toEqual({
			mode: "effort",
			efforts: [Effort.High, Effort.Max],
		});
	});

	test("discovers decision models as System One judges, not chat models", async () => {
		const { models } = await discover(["clef-2:35b-a3b", "gpt-oss:120b"], model =>
			model === "clef-2:35b-a3b"
				? { capabilities: ["decision", "vision"], model_info: { "clef2.context_length": 65_536 } }
				: { capabilities: ["completion"] },
		);
		expect(models.find(model => model.id === "clef-2:35b-a3b")).toMatchObject({
			api: "ollama-systemone",
			kind: "judge",
			baseUrl: "https://ollama.com",
			reasoning: false,
			supportsTools: false,
			input: ["text", "image"],
			contextWindow: 65_536,
			maxTokens: null,
		});
		expect(models.find(model => model.id === "gpt-oss:120b")?.api).toBe("ollama-chat");
	});

	test("keeps a bundled decision model a judge when /api/show fails", async () => {
		const { models } = await discover(["clef:27b"], () => new Response(null, { status: 500 }));
		expect(models[0]).toMatchObject({ id: "clef:27b", api: "ollama-systemone", kind: "judge" });
	});

	test("tolerates individual /api/show failures during model discovery", async () => {
		const { models } = await discover(["model-a", "model-b"], model => {
			if (model === "model-b") throw new Error("network error");
			return { capabilities: ["completion"] };
		});
		expect(models.map(model => model.id).sort()).toEqual(["model-a", "model-b"]);
		expect(models.find(model => model.id === "model-b")?.input).toEqual(["text"]);
	});

	test("falls back to bundled metadata when /api/show metadata is unavailable", async () => {
		const { models } = await discover(["gpt-oss:120b"], () => new Response(null, { status: 500 }));
		const model = models.find(candidate => candidate.id === "gpt-oss:120b");
		expect(model).toMatchObject({ api: "ollama-chat", provider: "ollama-cloud", reasoning: true });
		expect(model?.contextWindow).toBeGreaterThan(0);
		expect(model?.maxTokens).toBeGreaterThan(0);
	});

	test("prunes bundled models that live /api/tags no longer serves", async () => {
		const served = ["glm-5.2", "gpt-oss:120b"];
		expect(getBundledModels("ollama-cloud").some(model => !served.includes(model.id))).toBe(true);
		const host = ollamaHost(served);
		const options = ollamaCloudModelManagerOptions({ apiKey: "cloud-test-key", fetch: host.fetch });
		const { models } = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online");
		expect(models.map(model => model.id).sort()).toEqual(served);
	});

	test("keeps the bundled roster when no API key allows discovery", async () => {
		const options = ollamaCloudModelManagerOptions();
		const { models } = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online");
		expect(models.map(model => model.id).sort()).toEqual(
			getBundledModels("ollama-cloud")
				.map(model => model.id)
				.sort(),
		);
	});

	test("caps cross-provider reference input fallback to text and image on unbundled /api/show 404", async () => {
		const { models } = await discover(["gemini-3-pro-preview"], () => new Response(null, { status: 404 }));
		const model = models.find(candidate => candidate.id === "gemini-3-pro-preview");
		expect(model?.input).toEqual(["text", "image"]);
		expect(buildModel(model!).input).toEqual(["text", "image"]);
	});

	test("streams native chat responses with thinking, text, and usage mapping", async () => {
		const chat = ollamaChat([
			{ message: { role: "assistant", thinking: "Need to think." }, done: false },
			{ message: { role: "assistant", content: "Hello" }, done: false },
			{ message: { role: "assistant", content: " world" }, done: false },
			{ done: true, done_reason: "stop", prompt_eval_count: 11, eval_count: 4 },
		]);
		const response = stream(cloudModel, userTurn("Say hello"), { apiKey: "cloud-test-key", fetch: chat.fetch });
		const eventTypes: string[] = [];
		for await (const event of response) eventTypes.push(event.type);
		const result = await response.result();

		expect(chat.requests[0]).toMatchObject({ url: "https://ollama.com/api/chat" });
		expect(chat.requests[0].headers.get("Authorization")).toBe("Bearer cloud-test-key");
		expect(eventTypes).toEqual(
			expect.arrayContaining(["thinking_start", "thinking_delta", "text_start", "text_delta"]),
		);
		expect(result).toMatchObject({ stopReason: "stop", usage: { input: 11, output: 4 } });
		expect(result.content).toMatchObject([
			{ type: "thinking", thinking: "Need to think." },
			{ type: "text", text: "Hello world" },
		]);
	});

	test("surfaces empty length completions as context-window errors", async () => {
		const chat = ollamaChat([{ done: true, done_reason: "length", prompt_eval_count: 1000, eval_count: 0 }]);
		const result = await stream(cloudModel, userTurn("Large task prompt"), {
			apiKey: "cloud-test-key",
			fetch: chat.fetch,
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("prompt filled the context window");
	});

	test("sends native max for GLM-5.2 max reasoning on Ollama Cloud", async () => {
		const chat = ollamaChat();
		const model = buildModel(
			modelSpec("glm-5.2", "ollama-chat", "ollama-cloud", {
				baseUrl: "https://ollama.com",
				thinking: { mode: "effort", efforts: [Effort.High, Effort.Max] },
				contextWindow: 1_000_000,
				maxTokens: 131_072,
			}),
		);
		await stream(model, userTurn("hello"), {
			apiKey: "cloud-test-key",
			fetch: chat.fetch,
			reasoning: Effort.Max,
		}).result();
		expect(chat.body()?.think).toBe("max");
	});

	test("supports ollama-cloud through streamSimple option mapping", async () => {
		const chat = ollamaChat([
			{ message: { role: "assistant", content: "Mapped through streamSimple" }, done: false },
			{ done: true, done_reason: "stop", prompt_eval_count: 2, eval_count: 4 },
		]);
		const response = await streamSimple(cloudModel, userTurn("Say hi"), {
			apiKey: "cloud-test-key",
			toolChoice: "auto",
			fetch: chat.fetch,
		}).result();
		expect(response).toMatchObject({ stopReason: "stop", usage: { input: 2, output: 4 } });
		expect(response.content).toEqual([{ type: "text", text: "Mapped through streamSimple" }]);
	});

	test("streams tool calls and maps native tool stop reasons", async () => {
		const chat = ollamaChat([
			{
				message: {
					role: "assistant",
					tool_calls: [
						{ type: "function", function: { index: 0, name: "read_file", arguments: { path: "README.md" } } },
					],
				},
				done: false,
			},
			{ done: true, done_reason: "tool_calls", prompt_eval_count: 5, eval_count: 2 },
		]);
		const response = stream(
			cloudModel,
			{ ...userTurn("Read README"), tools: [readFileTool] },
			{ apiKey: "cloud-test-key", fetch: chat.fetch },
		);
		const eventTypes: string[] = [];
		for await (const event of response) eventTypes.push(event.type);
		const result = await response.result();

		expect(eventTypes).toEqual(expect.arrayContaining(["toolcall_start", "toolcall_end"]));
		expect(result.stopReason).toBe("toolUse");
		expect(result.content.find(block => block.type === "toolCall")).toMatchObject({
			name: "read_file",
			arguments: { path: "README.md" },
		});
	});

	test("converts replay history, tools, and images into native ollama chat payloads", async () => {
		const chat = ollamaChat();
		const context = toolRound(
			[
				{ type: "text", text: "Inspect this image" },
				{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
			],
			[readReadmeCall],
		);
		await stream(cloudModel, context, { apiKey: "cloud-test-key", fetch: chat.fetch }).result();

		const body = chat.body();
		expect(body).toMatchObject({ model: "gpt-oss:120b", stream: true });
		expect(Array.isArray(body?.tools)).toBe(true);
		expect(body?.messages).toMatchObject([
			{ role: "user", content: "Inspect this image", images: ["aW1hZ2U="] },
			{ role: "assistant", tool_calls: [wireReadmeCall] },
			{ role: "tool", tool_name: "read_file", content: "README contents" },
		]);
	});

	test("strips `thinking` from assistant history messages on ollama-cloud", async () => {
		const chat = ollamaChat();
		const context = toolRound("kick off", [{ type: "thinking", thinking: "internal reasoning" }, readReadmeCall]);
		await stream(cloudModel, context, { apiKey: "cloud-test-key", fetch: chat.fetch }).result();

		const messages = chat.body()?.messages as Record<string, unknown>[];
		const assistant = messages.find(message => message.role === "assistant");
		expect(assistant).not.toHaveProperty("thinking");
		expect(assistant?.tool_calls).toEqual([wireReadmeCall]);
	});

	test("emits one Ollama system message per ordered system prompt entry", async () => {
		const chat = ollamaChat();
		await stream(
			cloudModel,
			{ systemPrompt: ["Stable instruction.", "Extra policy."], ...userTurn("Hello") },
			{ apiKey: "cloud-test-key", fetch: chat.fetch },
		).result();
		const messages = chat.body()?.messages as Record<string, unknown>[];
		expect(messages.slice(0, 2)).toEqual([
			{ role: "system", content: "Stable instruction." },
			{ role: "system", content: "Extra policy." },
		]);
		expect(messages.map(message => message.role)).toEqual(["system", "system", "user"]);
	});

	test.each([
		["auto", undefined],
		["none", "none"],
		["required", "required"],
	] as const)("maps ToolChoice %s to tool_choice %s", async (toolChoice, expected) => {
		const chat = ollamaChat();
		await stream(
			cloudModel,
			{ ...userTurn("hi"), tools: [readFileTool] },
			{ apiKey: "cloud-test-key", toolChoice, fetch: chat.fetch },
		).result();
		expect(chat.body()?.tool_choice).toBe(expected);
	});
});
