import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEditFuzzyMatch, cfgEditMode, cfgEditModelVariants } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { type EditMode } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import { resolveEditMode } from "@oh-my-pi/pi-coding-agent/utils/edit-mode";

const ENV_KEYS = ["PI_EDIT_VARIANT", "PI_STRICT_EDIT_MODE", "PI_EDIT_FUZZY"] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, Bun.env[key]]));

beforeEach(() => {
	for (const key of ENV_KEYS) delete Bun.env[key];
});
afterEach(() => {
	for (const key of ENV_KEYS) {
		if (originalEnv[key] === undefined) delete Bun.env[key];
		else Bun.env[key] = originalEnv[key];
	}
});

function resolve(activeModel: string, options: { modelVariant?: EditMode; settingsMode?: EditMode } = {}) {
	// Persisted (global-layer) values: a runtime override would outrank `PI_EDIT_VARIANT`.
	const settings = Settings.isolated();
	if (options.settingsMode) cfgEditMode.set(settings, options.settingsMode);
	if (options.modelVariant) cfgEditModelVariants.set(settings, { [activeModel]: options.modelVariant });
	return resolveEditMode({ getActiveModelString: () => activeModel, settings });
}

describe("resolveEditMode", () => {
	test.each(["openai-codex/gpt-6.2-sol", "anthropic/claude-sonnet-5-5", "fal-deepseek/deepseek-v4.1-flash"])(
		"uses sloppy for %s without an edit override",
		model => expect(resolve(model)).toBe("sloppy"),
	);

	test.each([
		"openrouter/moonshotai/Kimi-K2-Instruct",
		"k3",
		"kimi-code/k3",
		"kimi-coding/K3",
		"k3-256k",
		"K3-256K",
		"kimi-code/k3-256k",
		"kimi-coding/K3-256K",
		"xiaomi/MiMo-V2.5-Pro",
		"tensormesh/deepseek-ai/DeepSeek-V4-Flash",
		"deepseek/deepseek-chat",
		"deepseek/deepseek-reasoner",
		"kilo/stepfun/step-3.7-flash:free",
		"openai-codex/gpt-5.3-codex-spark",
		"openrouter/minimax/minimax-m1",
		"minimax/MiniMax-M2.5",
		"minimax/MiniMax-M3",
		"zai/glm-5.3-flash",
		"omlx/Qwen3.8-Flash-Next-oQ6e-mtp",
		"lm-studio/qwen3.8-27b",
	])("falls back from hashline to replace for %s", model => {
		expect(resolve(model, { settingsMode: "hashline" })).toBe("replace");
	});

	test.each([
		"openai/gpt-5.5",
		"k30",
		"k3-custom",
		"k3-256kb",
		"kimi-code/k3-256k-custom",
		"openai-codex/gpt-5.3-codex",
		"zai/glm-5.3",
		"zai/glm-4.7-flash",
		"openrouter/qwen/qwen3-coder",
		"openrouter/qwen/qwen3.5-35b-a3b",
		"moonshot/moonshot-v1-128k",
	])("keeps hashline for near-miss or unrelated model %s", model => {
		expect(resolve(model, { settingsMode: "hashline" })).toBe("hashline");
	});

	test.each(["openrouter/moonshotai/Kimi-K2-Instruct", "kimi-coding/K3-256K"])(
		"keeps explicit edit-mode choices ahead of the fallback for %s",
		model => {
			expect(resolve(model, { modelVariant: "hashline" })).toBe("hashline");
			// Only a resolved hashline mode falls back.
			expect(resolve(model, { settingsMode: "apply_patch" })).toBe("apply_patch");
			Bun.env.PI_EDIT_VARIANT = "hashline";
			expect(resolve(model)).toBe("hashline");
			delete Bun.env.PI_EDIT_VARIANT;
			Bun.env.PI_STRICT_EDIT_MODE = "1";
			expect(resolve(model, { settingsMode: "hashline" })).toBe("hashline");
		},
	);
});

test("PI_EDIT_FUZZY forces fuzzy matching with 1/true and 0/false, deferring to edit.fuzzyMatch otherwise", () => {
	const fuzzyWith = (raw: string, configured: boolean) => {
		Bun.env.PI_EDIT_FUZZY = raw;
		const settings = Settings.isolated();
		cfgEditFuzzyMatch.set(settings, configured);
		return cfgEditFuzzyMatch.get(settings);
	};
	expect(
		[
			["1", false],
			["true", false],
			["0", true],
			["false", true],
			["auto", true],
			["auto", false],
			["bogus", true],
		].map(([raw, configured]) => fuzzyWith(raw as string, configured as boolean)),
	).toEqual([true, true, false, false, true, false, true]);
});
