import { describe, expect, it } from "bun:test";
import { parseResetUsageTarget } from "../src/slash-commands/helpers/reset-usage";

describe("saved-reset targets", () => {
	it("resolves omp pass aliases to the stencil provider", () => {
		for (const alias of ["stencil", "omp", "PASS"]) {
			expect(parseResetUsageTarget(`${alias}/7`, "/usage reset")).toEqual({
				provider: "stencil",
				account: "7",
				credentialId: 7,
			});
		}
		expect(parseResetUsageTarget("codex/Active", "/usage reset")).toEqual({
			provider: "openai-codex",
			account: "active",
		});
	});

	it("lists every reset provider when the provider is unknown", () => {
		const parsed = parseResetUsageTarget("gemini/1", "/usage reset");
		expect(parsed).toEqual({
			error: 'Unknown reset provider "gemini". Use anthropic, openai-codex or stencil.',
		});
	});
});
