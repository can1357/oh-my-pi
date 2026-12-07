import { afterEach, describe, expect, it } from "bun:test";
import { heuristicExtractFacts, parseExtractedFactCategories } from "@oh-my-pi/pi-mnemopi/core/extraction";
import { resetExtractionStats } from "@oh-my-pi/pi-mnemopi/core/extraction/diagnostics";
import { resetHostLlmBackendForTests } from "@oh-my-pi/pi-mnemopi/core/llm-backends";

afterEach(() => {
	resetHostLlmBackendForTests();
	resetExtractionStats();
});

describe("structured extraction", () => {
	it("keeps plain-line facts up to the JSON path's total of 20", () => {
		const lines = Array.from({ length: 25 }, (_, index) => `Detail ${index + 1} of the memory is kept`);
		const output = lines.join("\n");

		expect(parseExtractedFactCategories(output).facts).toEqual(lines.slice(0, 20));
	});

	it("captures `Instruction:` facts only when a subject precedes always/never", () => {
		// Subject-led imperatives are still captured.
		expect(heuristicExtractFacts("I never use semicolons and you always wrap lines at 100.")).toEqual([
			"Instruction: never use semicolons",
			"Instruction: always wrap lines at 100",
		]);
	});

	it("ignores subjectless always/never sentences (issue #3372)", () => {
		// Pre-fix this would have produced `Instruction: never activates` and
		// `Instruction: never populates …` from assistant narrative prose.
		const transcript =
			"[role: assistant]\nso reorder never activates and the panel never populates (because pointer events fire before the drop handler binds).\n[assistant:end]";
		const facts = heuristicExtractFacts(transcript);
		expect(facts.some(f => f.startsWith("Instruction:"))).toBe(false);
	});
});
