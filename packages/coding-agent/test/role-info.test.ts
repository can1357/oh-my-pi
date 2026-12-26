import { describe, expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getRoleInfo } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

function makeModel(id: string, metadata: Partial<Pick<Model, "api" | "kind" | "webSearch">> = {}): Model {
	return buildModel({
		id,
		name: id,
		api: "ollama-chat",
		provider: "fixture",
		baseUrl: "https://example.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 1024,
		...metadata,
	});
}

const fixtures = [
	makeModel("chat"),
	makeModel("explicit-chat", { kind: "chat" }),
	makeModel("grounded-chat", { webSearch: "gemini" }),
	...(["tiny", "image", "search", "tts", "sound", "judge"] as const).map(kind => makeModel(kind, { kind })),
	makeModel("local-dictation", { api: "local-inference", kind: "stt" }),
	makeModel("cloud-dictation", { api: "openai-transcriptions", kind: "stt" }),
];
const chatKinds = ["chat", "explicit-chat", "grounded-chat"];

function acceptedIds(role: string, settings: Settings): string[] {
	return fixtures.filter(getRoleInfo(role, settings).accepts).map(model => model.id);
}

describe("getRoleInfo", () => {
	test("built-in roles accept models by capability", () => {
		const settings = Settings.isolated({});

		expect(acceptedIds("default", settings)).toEqual(chatKinds);
		for (const role of ["tiny", "memory"]) expect(acceptedIds(role, settings)).toEqual([...chatKinds, "tiny"]);
		expect(acceptedIds("image", settings)).toEqual(["image"]);
		expect(acceptedIds("sound", settings)).toEqual(["sound"]);
		expect(acceptedIds("web", settings)).toEqual(["grounded-chat", "search"]);
		expect(acceptedIds("speech", settings)).toEqual(["tts"]);
		expect(acceptedIds("dictation", settings)).toEqual(["local-dictation", "cloud-dictation"]);
		expect(acceptedIds("judge", settings)).toEqual(["chat", "explicit-chat", "grounded-chat", "tiny", "judge"]);
	});

	test("custom metadata overrides presentation without widening model acceptance", () => {
		const settings = Settings.isolated({
			modelTags: {
				smol: { name: "My Smol", color: "success", hidden: true },
				custom: { name: "My Custom Tag", color: "error", hidden: true },
			},
		});

		const smol = getRoleInfo("smol", settings);
		expect(smol).toMatchObject({ name: "My Smol", color: "success", hidden: true, section: "chat" });
		expect(acceptedIds("smol", settings)).toEqual(chatKinds);

		const custom = getRoleInfo("custom", settings);
		expect(custom).toMatchObject({ name: "My Custom Tag", color: "error", hidden: true, section: "chat" });
		expect(acceptedIds("custom", settings)).toEqual(chatKinds);
	});

	test("kind roles remain in the kind section when their presentation is overridden", () => {
		const settings = Settings.isolated({
			modelTags: {
				image: { name: "Pictures", color: "warning" },
			},
		});

		const info = getRoleInfo("image", settings);
		expect(info).toMatchObject({ name: "Pictures", color: "warning", section: "kind" });
		expect(acceptedIds("image", settings)).toEqual(["image"]);
	});
});
