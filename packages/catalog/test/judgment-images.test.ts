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

const RETIRED_SNAP_IMAGE_INPUT = {
	mimeTypes: ["image/png", "image/jpeg", "image/webp"],
	maxCount: 4,
	maxBytes: 4 * 1024 * 1024,
	maxTotalBytes: 8 * 1024 * 1024,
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

// Ollama Cloud's request limits hold behind a local server's `:cloud` tags, not for models it runs itself.
test.each<[string, string, boolean]>([
	["clef-2:35b-a3b", "ollama-cloud", true],
	["clef:cloud", "ollama", true],
	["clef-2:35b-a3b-cloud", "ollama", true],
	["clef-flash:latest", "ollama", false],
])("Ollama decision model %s on %s cloud-bounded=%p", (id, provider, bounded) => {
	const model = buildModel(spec("ollama-systemone", provider, id, { input: ["text", "image"] }));
	expect(resolveJudgmentImageInput(model)).toEqual(
		bounded ? { ...RETIRED_SNAP_IMAGE_INPUT, maxPixels: 16_000_000 } : undefined,
	);
});

test.each(["subq-snap-1.1", "subq-snap-1.2", "subq-snap-preview"])(
	"retired SubQ Snap id %s keeps the four-image request cap",
	id => {
		const model = buildModel(spec("subq-systemone", "subq", id, { input: ["text", "image"] }));
		expect(resolveJudgmentImageInput(model)).toEqual(RETIRED_SNAP_IMAGE_INPUT);
	},
);
