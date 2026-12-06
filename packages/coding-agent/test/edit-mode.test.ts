import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEditFuzzyMatch, cfgEditMode, cfgEditModelVariants } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { HashlineFallback } from "@oh-my-pi/pi-coding-agent/edit/hashline-fallback";
import { type EditMode } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import { ToolConversationState } from "@oh-my-pi/pi-coding-agent/tools/tool-state";
import {
	type EditModeSessionLike,
	hashlineFallbackApplies,
	resolveEditMode,
} from "@oh-my-pi/pi-coding-agent/utils/edit-mode";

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

interface SessionOptions {
	modelVariant?: EditMode;
	settingsMode?: EditMode;
	state?: ToolConversationState;
}

function editSession(activeModel: string, options: SessionOptions = {}): EditModeSessionLike {
	// Persisted (global-layer) values: a runtime override would outrank `PI_EDIT_VARIANT`.
	const settings = Settings.isolated();
	cfgEditMode.set(settings, options.settingsMode ?? "hashline");
	if (options.modelVariant) cfgEditModelVariants.set(settings, { [activeModel]: options.modelVariant });
	return { getActiveModelString: () => activeModel, settings, state: options.state };
}

function resolve(activeModel: string, options: SessionOptions = {}) {
	return resolveEditMode(editSession(activeModel, options));
}

/** Conversation state whose hashline edits were rejected three times in a row, switching it to `replace`. */
async function fellBack(): Promise<ToolConversationState> {
	const state = new ToolConversationState();
	const fallback = new HashlineFallback();
	for (let call = 0; call < 3; call++) fallback.record(true);
	await fallback.engage();
	state.hashlineFallback = fallback;
	return state;
}

describe("resolveEditMode", () => {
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
		expect(resolve(model)).toBe("replace");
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
		expect(resolve(model)).toBe("hashline");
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
			expect(resolve(model)).toBe("hashline");
		},
	);
});

describe("resolveEditMode for provider-prefixed model ids", () => {
	test.each<[string, string, EditMode]>([
		["org/deepseek-v3.2", "deepseek-v3.2", "replace"],
		["custom/deepseek-v3.2", "deepseek-v3.2", "replace"],
		["vllm/deepseek-ai/DeepSeek-V3.2", "DeepSeek-V3.2", "replace"],
		["openrouter/deepseek/deepseek-chat-v3.1:free", "deepseek-chat-v3.1:free", "replace"],
		["openrouter/deepseek/deepseek-v3.2@deepinfra", "deepseek-v3.2", "replace"],
		["custom/gpt-5.5", "gpt-5.5", "hashline"],
		["openrouter/openai/gpt-5.5", "gpt-5.5", "hashline"],
	])("resolves %s like its bare id %s", (prefixed, bare, expected) => {
		expect([resolve(prefixed), resolve(bare)]).toEqual([expected, expected]);
	});
});

describe("hashline session fallback", () => {
	test("a session whose hashline edits kept being rejected takes replace", async () => {
		expect(hashlineFallbackApplies(editSession("openai/gpt-5.5"))).toBe(true);
		const session = editSession("openai/gpt-5.5", { state: await fellBack() });
		expect(resolveEditMode(session)).toBe("replace");
		expect(hashlineFallbackApplies(session)).toBe(false);
	});

	test("PI_EDIT_VARIANT, PI_STRICT_EDIT_MODE and edit.modelVariants keep hashline and stop tracking", async () => {
		Bun.env.PI_EDIT_VARIANT = "hashline";
		const envPinned = editSession("openai/gpt-5.5", { state: await fellBack() });
		expect(resolveEditMode(envPinned)).toBe("hashline");
		expect(hashlineFallbackApplies(envPinned)).toBe(false);
		delete Bun.env.PI_EDIT_VARIANT;

		Bun.env.PI_STRICT_EDIT_MODE = "1";
		const strict = editSession("openai/gpt-5.5", { state: await fellBack() });
		expect(resolveEditMode(strict)).toBe("hashline");
		expect(hashlineFallbackApplies(strict)).toBe(false);
		delete Bun.env.PI_STRICT_EDIT_MODE;

		const variantPinned = editSession("openai/gpt-5.5", { modelVariant: "hashline", state: await fellBack() });
		expect(resolveEditMode(variantPinned)).toBe("hashline");
		expect(hashlineFallbackApplies(variantPinned)).toBe(false);
	});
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
