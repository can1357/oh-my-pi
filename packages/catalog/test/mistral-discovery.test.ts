import { describe, expect, it } from "bun:test";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { mistralModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { discoverById, listFetch } from "./helpers/ucatalog2";

/** Every capability flag false except `on`. */
const caps = (...on: string[]) => {
	const flags: Record<string, boolean> = {
		completion_chat: false,
		function_calling: false,
		reasoning: false,
		vision: false,
		ocr: false,
		moderation: false,
		audio_transcription: false,
		audio_speech: false,
	};
	for (const flag of on) flags[flag] = true;
	return flags;
};
const discover = (data: unknown[]) =>
	discoverById(mistralModelManagerOptions({ apiKey: "k", fetch: listFetch(data).fetch }));

/** The metadata an alias row should inherit from the bundled model it aliases. */
const contract = (model?: ModelSpec) =>
	model && {
		reasoning: model.reasoning,
		input: model.input,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		cost: model.cost,
		efforts: model.thinking?.efforts,
	};

describe("mistral discovery", () => {
	it("keeps chat-capable rows and rows without capabilities, reading context/vision/reasoning", async () => {
		const models = await discover([
			{ id: "labs-chat", max_context_length: 262144, capabilities: caps("completion_chat", "vision", "reasoning") },
			{ id: "labs-text", max_context_length: 32768, capabilities: caps("completion_chat") },
			{ id: "gateway-model" },
			{ id: "mistral-embed", capabilities: caps() },
			{ id: "mistral-ocr-latest", capabilities: caps("ocr", "function_calling") },
			{ id: "mistral-moderation-2603", capabilities: caps("moderation") },
			{ id: "voxtral-mini-transcribe-3", capabilities: caps("audio_transcription") },
			{ id: "voxtral-mini-tts-latest", capabilities: caps("audio_speech") },
		]);
		expect([...models.keys()].sort()).toEqual(["gateway-model", "labs-chat", "labs-text"]);
		expect(models.get("labs-chat")).toMatchObject({
			contextWindow: 262144,
			input: ["text", "image"],
			reasoning: true,
		});
		expect(models.get("labs-text")).toMatchObject({ contextWindow: 32768, input: ["text"], reasoning: false });
	});

	it("maps an alias id to the bundled row it aliases, keeping its own id; unknown aliases keep defaults", async () => {
		const chat = caps("completion_chat", "function_calling", "reasoning", "vision");
		const models = await discover([
			{
				id: "mistral-vibe-cli-latest",
				name: "mistral-medium-latest",
				aliases: ["mistral-medium-latest", "mistral-medium-2604", "mistral-vibe-cli-with-tools"],
				max_context_length: 262144,
				capabilities: chat,
			},
			{
				id: "mistral-vibe-cli-fast",
				name: "mistral-small-2603",
				aliases: ["mistral-small-2603", "mistral-small-latest"],
				max_context_length: 262144,
				capabilities: chat,
			},
			{
				id: "acme-chat-1",
				name: "acme-chat-latest",
				aliases: ["acme-chat-latest"],
				capabilities: caps("completion_chat"),
			},
		]);
		const bundled = (id: string) => contract(getBundledModels("mistral").find(model => model.id === id));

		expect([...models.keys()].sort()).toEqual(["acme-chat-1", "mistral-vibe-cli-fast", "mistral-vibe-cli-latest"]);
		expect(contract(models.get("mistral-vibe-cli-latest"))).toEqual(bundled("mistral-medium-latest"));
		expect(contract(models.get("mistral-vibe-cli-fast"))).toEqual(bundled("mistral-small-2603"));
		expect(models.get("mistral-vibe-cli-latest")?.cost.input).toBeGreaterThan(0);
		expect(contract(models.get("acme-chat-1"))).toEqual({
			reasoning: false,
			input: ["text"],
			contextWindow: null,
			maxTokens: null,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			efforts: undefined,
		});
	});
});
