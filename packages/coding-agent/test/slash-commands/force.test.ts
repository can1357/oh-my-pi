import { describe, expect, it, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { SlashCommandPrompt } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { buildNamedToolChoice } from "@oh-my-pi/pi-coding-agent/utils/tool-choice";
import { stubTool, useSessionHarness } from "../helpers/agent-session-9";
import { tuiSlash } from "../helpers/codingagen-29";

const harness = (setForcedToolChoice = vi.fn((_toolName: string) => {})) =>
	tuiSlash({ session: { setForcedToolChoice } as unknown, setForcedToolChoice });

const sessions = useSessionHarness();

describe("/force slash command", () => {
	it.each<[string, SlashCommandPrompt | true]>([
		["/force:write", true],
		["/force:write fix the tests", { prompt: "fix the tests", typedRequest: true }],
		["/force write", true],
		["/force write fix the tests", { prompt: "fix the tests", typedRequest: true }],
	])("forces the next turn's tool for %j and returns the remaining prompt", async (input, result) => {
		const h = harness();
		expect(await h.run(input)).toEqual(result);
		expect(h.setForcedToolChoice).toHaveBeenCalledWith("write");
		expect(h.showStatus).toHaveBeenCalledWith("Next turn forced to use write.");
		expect(h.showError).not.toHaveBeenCalled();
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});

	it("shows usage when the tool name is missing", async () => {
		const h = harness();
		expect(await h.run("/force")).toBe(true);
		expect(h.setForcedToolChoice).not.toHaveBeenCalled();
		expect(h.showError).toHaveBeenCalledWith("Usage: /force:<tool-name> [prompt]");
	});

	it("surfaces session validation errors", async () => {
		const h = harness(
			vi.fn(() => {
				throw new Error('Tool "write" is not currently active.');
			}),
		);
		expect(await h.run("/force:write")).toBe(true);
		expect(h.showError).toHaveBeenCalledWith('Tool "write" is not currently active.');
		expect(h.showStatus).not.toHaveBeenCalled();
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});

	it.each([
		getBundledModel("anthropic", "claude-opus-5-5")!,
		getBundledModel("amazon-bedrock", "global.anthropic.claude-sonnet-5-5")!,
	])("rejects /force on $provider/$id without pinning the next turn", async model => {
		const read = stubTool("read");
		const { session } = sessions.create({ model, tools: [read], toolRegistry: new Map([[read.name, read]]) });
		const h = tuiSlash({ session });

		expect(await h.run("/force:read")).toBe(true);
		expect(h.showError).toHaveBeenCalledWith(expect.stringContaining("does not support forcing a specific tool"));
		expect(h.showStatus).not.toHaveBeenCalled();
		expect(session.nextToolChoiceDirective()).toBeUndefined();
	});

	const spec = (api: "ollama-chat" | "openrouter", id: string, compat?: { supportsToolChoice: boolean }) =>
		buildModel({
			id,
			name: "Test model",
			api,
			provider: api === "openrouter" ? "openrouter" : "ollama",
			baseUrl: api === "openrouter" ? "https://openrouter.ai/api/v1" : "http://127.0.0.1:11434",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32_768,
			maxTokens: 8_192,
			compat,
		});

	it.each([
		["a local Ollama model", spec("ollama-chat", "ggml-org/gemma-3-1b-it/GGUF"), { type: "function", name: "write" }],
		// OpenRouter became its own api; /force used to refuse every OpenRouter model.
		["an OpenRouter model", spec("openrouter", "openai/gpt-5"), { type: "function", name: "write" }],
		// supportsToolChoice: false drops tool_choice on the wire, so a named choice would claim a force that never lands.
		[
			"an OpenRouter model that drops tool_choice",
			spec("openrouter", "amazon/nova-lite-v1", { supportsToolChoice: false }),
			undefined,
		],
		// api.meta.ai rejects every tool_choice except "auto".
		["a meta host", buildModel(seedModels<"openai-responses">("meta")[0]!), undefined],
		["a muse-code host", buildModel(seedModels<"openai-responses">("muse-code")[0]!), undefined],
	] as const)("builds the named choice for %s", (_case, model, expected) => {
		expect(buildNamedToolChoice("write", model)).toEqual(expected);
	});
});
