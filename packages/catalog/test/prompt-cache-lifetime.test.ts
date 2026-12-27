import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { spec } from "./helpers/ucatalog2";

// Without a declared lifetime omp assumes 5 minutes and compacts a prompt these hosts still have cached.
test.each([
	["openai", "gpt-5.6-sol", 1800],
	["openai", "daybreak-blue-latest", 1800],
	["stencil", "openai/gpt-6.3-astra", 1800],
	["openai-codex", "gpt-6.2-sol", 1800],
	["openai-codex", "gpt-daybreak-blue-latest", 1800],
	["openai", "gpt-5.5", undefined],
	["openrouter", "openai/gpt-6.3-astra", undefined],
] as const)("%s/%s keeps a prompt cached for %p seconds", (provider, id, seconds) => {
	const { promptCache } = buildModel(spec("openai-responses", provider, id, { reasoning: true }));
	expect(promptCache).toEqual(seconds === undefined ? undefined : { short: seconds, long: seconds });
});
