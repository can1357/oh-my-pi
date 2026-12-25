import { describe, expect, test } from "bun:test";
import { resolveCatalogPolicy } from "../src/compat/catalog-policy";
import { getBundledModel } from "../src/models";

describe("Gemini 4 Carbon snapcompact-image-reads", () => {
	test("opts Google AI Ultra Gemini 4 Carbon in without opting sibling models or unmeasured hosts in", () => {
		expect(resolveCatalogPolicy(getBundledModel("google-ai-ultra", "gemini-4-carbon")).snapcompactImageReads).toBe(
			"catalog-endpoint",
		);
		// Sibling models, prefixed Carbon ids, and unmeasured routes stay opted out.
		for (const id of ["gemini-helium", "gemini-4-neon", "gemini-4-hydrogen", "gemini-3.5-flash-lite"] as const) {
			expect(resolveCatalogPolicy(getBundledModel("google-ai-ultra", id)).snapcompactImageReads).toBeUndefined();
		}
		expect(
			resolveCatalogPolicy({
				api: "google-interactions",
				provider: "google-ai-ultra",
				id: "acme/gemini-4-carbon",
			}).snapcompactImageReads,
		).toBeUndefined();
		expect(
			resolveCatalogPolicy({ api: "openai-completions", provider: "google-ai-ultra", id: "gemini-4-carbon" })
				.snapcompactImageReads,
		).toBeUndefined();
		expect(
			resolveCatalogPolicy(getBundledModel("antigravity-cli", "gemini-4-carbon")).snapcompactImageReads,
		).toBeUndefined();
		expect(
			resolveCatalogPolicy({ api: "devin-agent", provider: "devin", id: "gemini-4-carbon" }).snapcompactImageReads,
		).toBeUndefined();
	});
});
