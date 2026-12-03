import { describe, expect, it } from "bun:test";
import { resolveMemoryCompletionInput } from "../src/mnemopi/backend";
import memoryExtractionPrompt from "../src/prompts/system/memory-extraction-system.md" with { type: "text" };

describe("resolveMemoryCompletionInput", () => {
	it("splits an extraction call into instruction and input turns, discarding the rendered prompt", () => {
		const request = resolveMemoryCompletionInput("whatever Mnemopi rendered", {
			task: { kind: "memory-extraction", input: "Sam works at Globex." },
		});
		expect(request).toEqual({ systemPrompt: memoryExtractionPrompt, prompt: "Sam works at Globex." });
	});

	it("keeps the rendered prompt and adds no system turn without an extraction task", () => {
		// Consolidation reaches the same completion fn with no task.
		const rendered = "Summarize these memories faithfully.";
		for (const options of [undefined, {}, { maxTokens: 256 }]) {
			expect(resolveMemoryCompletionInput(rendered, options)).toEqual({ prompt: rendered });
		}
	});
});
