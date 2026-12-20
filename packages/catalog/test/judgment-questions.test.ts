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
	// Jev has no separate question count limit on these hosted routes.
	["jev-latest", "typesafe", "typesafe", undefined],
	["jev-preview", "typesafe", "typesafe", undefined],
	["jev-1.14.0", "typesafe", "typesafe", undefined],
	["jev-1.16.0", "typesafe", "typesafe", undefined],
	["~typesafe/jev-latest", "openrouter-decisions", "openrouter", undefined],
	["typesafe/jev-1.14", "openrouter-decisions", "openrouter", undefined],
	["typesafe/jev-1.16", "openrouter-decisions", "openrouter", undefined],
	["jev-latest", "stencil-systemone", "stencil", undefined],
	["jev-1.14.0", "stencil-systemone", "stencil", undefined],
	["jev-1.16.0", "stencil-systemone", "stencil", undefined],
	// A matching wire name alone does not lift a gateway's cap.
	["jev-latest", "typesafe", "my-judge", 32],
	["typesafe/jev-1.16", "openrouter-decisions", "my-relay", 32],
	["jev-1.16.0", "stencil-systemone", "my-relay", 32],
	["jev-1.13-free", "typesafe", "opencode-go", 32],
	["typesafe/jev", "typesafe", "commandcode", 32],
	["jev-1.13-free", "typesafe", "opencode-zen", 32],
	["gpt-6-luna-decisions", "openai-decisions", "openai", undefined],
	// GitHub Copilot's direct API, per route; scoped to the provider, so OpenAI's own row stays uncapped.
	["gpt-6-luna-decisions", "openai-decisions", "github-copilot", 256],
	["microsoft-decision-1-1", "typesafe", "github-copilot", 255],
	// Cloudflare Clef: the Workers AI schema's 64, on Workers AI and through OpenRouter only.
	["@cf/cloudflare/clef", "workers-ai-systemone", "cloudflare-workers-ai", 64],
	["@cf/cloudflare/clef-flash", "workers-ai-systemone", "cloudflare-workers-ai", 64],
	["cloudflare/clef-flash", "openrouter-decisions", "openrouter", 64],
	["cloudflare/clef", "typesafe", "my-judge", undefined],
	["gemini-decision-1", "google-decisions", "google", 1000],
	["subq-snap-1.3", "subq-systemone", "subq", 256],
	["subq-snap-latest", "subq-systemone", "subq", 256],
	["subq-snap-1.2", "subq-systemone", "subq", 128],
	["subq-snap-1.1", "subq-systemone", "subq", 128],
	["subq-snap-preview", "subq-systemone", "subq", 128],
])("%s via %s on %s caps at %p questions", (id, api, provider, max) => {
	expect(resolveJudgmentQuestionsMax(buildModel(spec(api, provider, id)))).toBe(max);
});
