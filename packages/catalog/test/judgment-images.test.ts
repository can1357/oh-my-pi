import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveJudgmentImageInput } from "@oh-my-pi/pi-catalog/compat/judgment-images";
import { spec } from "./helpers/ucatalog2";

const JEV_IMAGE_INPUT = {
	mimeTypes: ["image/png", "image/jpeg"],
	maxBytes: 16 * 1024 * 1024,
	minPixels: 78_400,
	maxPixels: 2_458_624,
	minSide: 280,
	maxSide: 1_568,
};

// Only the image-enabled TypeSafe and OpenRouter Jev selectors are bounded.
test.each<[string, "typesafe" | "openrouter-decisions", string, boolean]>([
	["jev-latest", "typesafe", "typesafe", true],
	["jev-preview", "typesafe", "typesafe", true],
	["jev-1.13.0", "typesafe", "typesafe", true],
	["jev-1.14.0", "typesafe", "typesafe", true],
	["jev-1.16.0", "typesafe", "typesafe", true],
	["~typesafe/jev-latest", "openrouter-decisions", "openrouter", true],
	["typesafe/jev-1.13", "openrouter-decisions", "openrouter", true],
	["typesafe/jev-1.14", "openrouter-decisions", "openrouter", true],
	["typesafe/jev-1.16", "openrouter-decisions", "openrouter", true],
	["custom-vision-model", "typesafe", "self-hosted", false],
	["jev-latest", "typesafe", "self-hosted", false],
	["jev-fast", "typesafe", "typesafe", false],
	["typesafe/jev-unverified", "openrouter-decisions", "openrouter", false],
])("%s via %s on %s bounded=%p", (id, api, provider, bounded) => {
	const model = buildModel(spec(api, provider, id, { input: ["text", "image"] }));
	expect(resolveJudgmentImageInput(model)).toEqual(bounded ? JEV_IMAGE_INPUT : undefined);
});
