import { describe, expect, test } from "bun:test";
import { compileCascade } from "../scripts/compat-compiler/compile-cascade";
import { AmbiguousOverlapError, globMatch, resolveCascade, resolveCascadeRules } from "../src/compat/cascade";
import type { CompiledCascade, ResolveTarget } from "../src/compat/types";

const compile = (text: string, file = "classes/test.kdl") => compileCascade([{ file, text }]);

const target = (overrides: Partial<ResolveTarget>): ResolveTarget => ({
	provider: "prov",
	api: "api",
	class: "cls",
	model: "model-1",
	reasoning: true,
	...overrides,
});
const resolve = (cascade: CompiledCascade, overrides: Partial<ResolveTarget> = {}) =>
	resolveCascadeRules(cascade, target(overrides));
const store = (cascade: CompiledCascade, overrides: Partial<ResolveTarget> = {}) =>
	resolve(cascade, overrides).wire.supportsStore;

describe("cascade rank precedence", () => {
	test("exact model selector outranks glob outranks selector-free", () => {
		const cascade = compile(`class "cls" {
			supports-store #false
			models "model-*" { supports-store #true }
			models "model-1" { max-tokens-field "max_tokens"; supports-store #false }
		}`);
		expect(resolve(cascade).wire).toMatchObject({ supportsStore: false, maxTokensField: "max_tokens" });
		// The glob wins for a sibling id the exact selector misses.
		expect(store(cascade, { model: "model-2" })).toBe(true);
	});

	test("more constrained dimensions win at equal exactness", () => {
		const cascade = compile(`class "cls" {
			supports-store #true
			family "fam" { supports-store #false }
		}`);
		expect(store(cascade, { family: "fam" })).toBe(false);
		expect(store(cascade)).toBe(true);
	});

	test("API selectors match independently of custom provider names", () => {
		const cascade = compile(
			`class "cls" { on-api "google-generative-ai" { requires-skip-thought-signature #true } }`,
		);
		expect(resolve(cascade, { api: "google-generative-ai" }).wire).toEqual({ requiresSkipThoughtSignature: true });
		expect(resolve(cascade, { api: "google-vertex" }).wire).toEqual({});
	});

	test("priority breaks intentional equal-specificity overlap; without it the conflict throws", () => {
		const overlap = (priority: string) =>
			compile(`class "cls" {
				family "fam" { supports-store #true }
				revision ">=2"${priority} { supports-store #false }
			}`);
		const lookup = { family: "fam", revision: "2.5.0" };
		expect(store(overlap(" priority=1"), lookup)).toBe(false);
		expect(() => resolve(overlap(""), lookup)).toThrow(AmbiguousOverlapError);
	});

	test("upstream selector adds specificity without changing equal-rank ambiguity", () => {
		const rules = compile(
			`provider "prov" {
				supports-store #true
				on-upstream "up-a" { supports-store #false }
			}`,
			"providers/test.kdl",
		);
		expect(store(rules, { upstream: "up-a" })).toBe(false);
		expect(store(rules, { upstream: "up-b" })).toBe(true);
		expect(store(rules)).toBe(true);
		const ambiguous = compile(
			`provider "prov" {
				on-upstream "up-a" { supports-store #false }
				on-api "api" { supports-store #true }
			}`,
			"providers/test.kdl",
		);
		expect(() => resolve(ambiguous, { upstream: "up-a" })).toThrow(AmbiguousOverlapError);
	});

	test("revision range conjunctions must all hold and need a ranked target", () => {
		const cascade = compile(`class "cls" { revision ">=2.5 <3.8" { supports-store #false } }`);
		expect(store(cascade, { revision: "2.5.0" })).toBe(false);
		expect(store(cascade, { revision: "3.8.0" })).toBeUndefined();
		expect(store(cascade)).toBeUndefined();
	});

	test("thinking axes are reasoning-gated except exact-selector upgrades", () => {
		const cascade = compile(`class "cls" {
			thinking-mode "effort"
			models "model-1" { thinking-efforts "low" "high" }
		}`);
		// Broad thinking rules never leak onto a non-reasoning sibling…
		expect(resolve(cascade, { model: "model-2", reasoning: false }).thinking).toEqual({});
		// …but an exact-selector efforts rule upgrades its target.
		const upgraded = resolve(cascade, { model: "model-1", reasoning: false });
		expect(upgraded.thinking).toMatchObject({ efforts: ["low", "high"], mode: "effort" });
	});

	test("identity-scoped neutral opt-in activates reviewed class and revision ladders only", () => {
		const cascade = compile(`provider "prov" {
			thinking-upgrade-neutral #true
			thinking-efforts "minimal" "low"
			class "cls" {
				thinking-upgrade-neutral #true
				revision ">=2" { thinking-efforts "low" "medium" "xhigh" }
			}
			class "other" { revision ">=2" { thinking-efforts "high" "max" } }
		}`);
		const upgraded = resolve(cascade, { revision: "2.1", reasoning: false });
		expect(upgraded.reasoning).toBe(true);
		expect(upgraded.thinking).toMatchObject({ efforts: ["low", "medium", "xhigh"], upgradeNeutral: true });
		// Provider-wide opt-in must not turn every neutral discovery row into a reasoning model.
		const unrelated = resolve(cascade, { class: "other", model: "other-model", revision: "2.1", reasoning: false });
		expect(unrelated.reasoning).toBe(false);
		expect(unrelated.thinking).toEqual({});
	});

	test("compound wildcard and token selectors preserve conjunction semantics", () => {
		const compoundWire = { supportsStore: true, maxTokensField: "max_completion_tokens" } as const;
		const cascade: CompiledCascade = {
			rules: [
				{ source: "global", wire: { supportsStore: false } },
				{
					source: "compound",
					class: "cls",
					providers: ["prov"],
					apis: ["api"],
					family: "fam",
					revision: [
						{ op: ">=", revision: "2.0.0" },
						{ op: "<", revision: "3.0.0" },
					],
					models: [
						{ kind: "glob", value: "model-*-pro" },
						{ kind: "token", value: "preview" },
					],
					wire: compoundWire,
				},
			],
		};
		for (const model of ["MODEL-X-PRO", "acme-preview-v2"]) {
			expect(resolve(cascade, { family: "fam", revision: "2.4", model }).wire).toEqual(compoundWire);
		}
		const pro = { model: "MODEL-X-PRO" };
		expect(resolve(cascade, { ...pro, family: "other", revision: "2.4" }).wire).toEqual({ supportsStore: false });
		expect(resolve(cascade, { ...pro, family: "fam", revision: "3" }).wire).toEqual({ supportsStore: false });
	});

	test("candidate buckets retain declaration order for ambiguity diagnostics", () => {
		const cascade: CompiledCascade = {
			rules: [
				{ source: "provider-first", providers: ["prov"], wire: { supportsStore: true } },
				{ source: "irrelevant", providers: ["other"], wire: { supportsStore: true } },
				{ source: "class-second", class: "cls", wire: { supportsStore: false } },
			],
		};
		let caught: unknown;
		try {
			resolve(cascade);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(AmbiguousOverlapError);
		expect(caught).toMatchObject({ axis: "supportsStore", first: "provider-first", second: "class-second" });
	});

	test("custom cascades are isolated from result mutation and one another", () => {
		const effortMap = (source: string, low: string): CompiledCascade => ({
			rules: [{ source, class: "cls", wire: { reasoningEffortMap: { low } } }],
		});
		const first = effortMap("first", "minimal");
		(resolve(first).wire.reasoningEffortMap as Record<string, string>).low = "poisoned";
		expect(resolve(first).wire.reasoningEffortMap).toEqual({ low: "minimal" });
		expect(resolve(effortMap("second", "low")).wire.reasoningEffortMap).toEqual({ low: "low" });
	});
});

describe("resolveCascade over committed rules", () => {
	const glm52: ResolveTarget = {
		provider: "alibaba-coding-plan",
		api: "openai-completions",
		class: "glm",
		model: "glm-5.2",
		revision: "5.2",
		reasoning: true,
	};
	const GLM_LADDER = ["minimal", "low", "medium", "high", "max"];

	test("glm-5.2 on a blanket-glm provider resolves without overlapping the class ladder", () => {
		// Regression: the provider's direct `class "glm"` efforts block used to tie
		// with the classes/glm.kdl revision >=5.2 ladder and throw AmbiguousOverlapError.
		expect(resolveCascade({ ...glm52 }).thinking.efforts).toEqual(GLM_LADDER);
	});

	test("memoized bundled results cannot be contaminated by consumers", () => {
		const first = resolveCascade({ ...glm52 });
		(first.thinking.efforts as string[])[0] = "poisoned";
		first.thinking.mode = "poisoned";
		const repeated = resolveCascade({ ...glm52 });
		expect(repeated.thinking.efforts).toEqual(GLM_LADDER);
		expect(repeated.thinking.mode).not.toBe("poisoned");
		expect(repeated).not.toBe(first);
		expect(repeated.thinking.efforts).not.toBe(first.thinking.efforts);
		expect(resolveCascade({ ...glm52, reasoning: false }).thinking).toEqual({});
	});

	test("glob matching is anchored and case-insensitive", () => {
		expect(globMatch("gpt-*-codex", "gpt-5.2-codex")).toBe(true);
		expect(globMatch("gpt-*-codex", "xgpt-5.2-codex")).toBe(false);
		expect(globMatch("gpt-*-codex", "gpt-5.2-codex-mini")).toBe(false);
		expect(globMatch("*sonnet*", "claude-sonnet-4-5")).toBe(true);
	});
});
