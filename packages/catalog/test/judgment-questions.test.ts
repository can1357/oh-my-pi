import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveJudgmentQuestionsMax } from "@oh-my-pi/pi-catalog/compat/judgment-questions";
import type { Api } from "@oh-my-pi/pi-catalog/types";
import { spec } from "./helpers/ucatalog2";

test.each<[string, Api, string, number | undefined]>([
	// Unidentified OpenJEV judges cap at 16; razorback16/openjev wire names at 256 over the glob.
	["openjev-4b", "typesafe", "my-openjev", 16],
	["openjev-latest", "typesafe", "my-openjev", 256],
	["verdict-1.4", "typesafe", "my-openjev", 256],
	// Hosted jev: 32 on TypeSafe, OpenRouter, Command Code, and OpenCode Zen.
	["jev-latest", "typesafe", "typesafe", 32],
	["jev-1.14.0", "typesafe", "typesafe", 32],
	["~typesafe/jev-latest", "openrouter-decisions", "openrouter", 32],
	["typesafe/jev-1.14", "openrouter-decisions", "openrouter", 32],
	["typesafe/jev", "typesafe", "commandcode", 32],
	["jev-1.13-free", "typesafe", "opencode-zen", 32],
	["gpt-6-luna-decisions", "openai-decisions", "openai", undefined],
	// Cloudflare Clef: the Workers AI schema's 64, on Workers AI and through OpenRouter only.
	["@cf/cloudflare/clef", "workers-ai-systemone", "cloudflare-workers-ai", 64],
	["@cf/cloudflare/clef-flash", "workers-ai-systemone", "cloudflare-workers-ai", 64],
	["cloudflare/clef-flash", "openrouter-decisions", "openrouter", 64],
	["cloudflare/clef", "typesafe", "my-judge", undefined],
	["gemini-decision-1", "google-decisions", "google", 1000],
])("%s via %s on %s caps at %p questions", (id, api, provider, max) => {
	expect(resolveJudgmentQuestionsMax(buildModel(spec(api, provider, id)))).toBe(max);
});

test("a model's own maxQuestions caps an id no catalog rule identifies", () => {
	const model = buildModel(spec("typesafe", "my-gateway", "vendor-internal-7", { maxQuestions: 16 }));
	expect(resolveJudgmentQuestionsMax(model)).toBe(16);
});

test("a model's own maxQuestions replaces the catalog cap", () => {
	const model = buildModel(spec("typesafe", "my-openjev", "openjev-4b", { maxQuestions: 8 }));
	expect(resolveJudgmentQuestionsMax(model)).toBe(8);
});

test("an unset maxQuestions leaves an unidentified judge uncapped", () => {
	expect(resolveJudgmentQuestionsMax(buildModel(spec("typesafe", "my-gateway", "vendor-internal-7")))).toBeUndefined();
});

test.each<[string, unknown]>([
	["zero", 0],
	["negative", -1],
	["fractional", 1.5],
	["NaN", Number.NaN],
])("an invalid %s maxQuestions falls back to the catalog cap", (_label, bad) => {
	const model = buildModel(spec("typesafe", "my-openjev", "openjev-4b", { maxQuestions: bad as number }));
	expect(resolveJudgmentQuestionsMax(model)).toBe(16);
});
