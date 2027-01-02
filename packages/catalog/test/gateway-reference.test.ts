import { describe, expect, test } from "bun:test";
import { buildModel } from "../src/build";
import { getBundledModelReferenceIndex } from "../src/identity/bundled";
import { buildModelReferenceIndex, inheritReferenceThinking, resolveModelReference } from "../src/identity/reference";
import { getBundledModel } from "../src/models";
import { spec } from "./helpers/ucatalog2";

const index = getBundledModelReferenceIndex();

describe("Bundled model references", () => {
	test("excludes providers isolated from cross-provider bare-id enrichment", () => {
		const reference = resolveModelReference("glm-5.3-flash", index);
		expect(reference).toBeDefined();
		expect(reference?.provider).not.toBe("cline-pass");
	});

	test("standalone search engines resolve by provider, not as proxy references", () => {
		expect(getBundledModel("web", "deepseek")?.api).toBe("web-search");
		for (const id of ["deepseek", "proxy/deepseek-search", "google"]) {
			expect(resolveModelReference(id, index)?.api).not.toBe("web-search");
		}
	});

	test("Portkey @modal ids do not fuzzy-match bundled catalog entries", () => {
		expect(resolveModelReference("@modal/GLM-5-2-FP8", index)).toBeUndefined();
	});

	test("a normalized wire id wins over its suffix alias, which wins over the stripped base", () => {
		const base = buildModel(spec("openai-completions", "base", "gpt-5.5"));
		const scoped = buildModel(spec("openai-completions", "scoped", "vendor/gpt-5.5-search"));
		const exact = buildModel(spec("openai-completions", "exact", "gpt-5.5-search"));
		const references = buildModelReferenceIndex([base, scoped, exact]);
		expect(resolveModelReference(" GPT-5.5-SEARCH ", references)?.provider).toBe("exact");
		references.exact.delete(exact.id);
		expect(resolveModelReference(exact.id, references)?.provider).toBe("scoped");
		expect(resolveModelReference(`[proxy] ${exact.id}`, references)?.provider).toBe("scoped");
		expect(resolveModelReference("gpt:5.5:search", references)?.provider).toBe("scoped");
	});

	test("blank and opaque gateway ids cannot borrow metadata even from an exact entry", () => {
		const references = buildModelReferenceIndex([
			buildModel(spec("openai-completions", "gateway", " ")),
			buildModel(spec("openai-completions", "gateway", "@vendor/gpt-5.5")),
		]);
		expect(resolveModelReference("  ", references)).toBeUndefined();
		expect(resolveModelReference("@vendor/gpt-5.5", references)).toBeUndefined();
	});

	test.each(["fp8", "search", "thinking", "free"])("strips the compiled -%s marker for proxy recovery", marker => {
		expect(resolveModelReference(`claude-opus-4-6-${marker}`, index)?.id).toBe("claude-opus-4-6");
	});

	test("cross-provider references do not inherit wire routing thinking", () => {
		const kiloGigaPotato = resolveModelReference("giga-potato", index);
		expect(kiloGigaPotato?.provider).toBe("kilo");
		expect(kiloGigaPotato?.thinking?.effortRouting).toBeDefined();
		expect(inheritReferenceThinking(undefined, kiloGigaPotato, "gateway")).toBeUndefined();
	});
});

test.each(["openai-completions", "openai-responses"] as const)(
	"resolves %s Vercel cache controls only for the Vercel endpoint",
	api => {
		const routing = { only: ["anthropic"], caching: "auto" as const, cacheAnchorItems: 1, cacheTtl: "1h" as const };
		const build = (provider: string, baseUrl: string) =>
			buildModel(
				spec(api, provider, "anthropic/claude-sonnet-4.6", { baseUrl, compat: { vercelGatewayRouting: routing } }),
			);
		const vercel = build("vercel-ai-gateway", "https://ai-gateway.vercel.sh/v1");
		expect(vercel.compat.isVercelGatewayHost).toBe(true);
		expect(vercel.compat.vercelGatewayRouting).toEqual(routing);
		expect(build("custom", "https://api.example.com/v1").compat.isVercelGatewayHost).toBe(false);
	},
);
