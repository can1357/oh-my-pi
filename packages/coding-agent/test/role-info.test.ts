import { describe, expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getRoleInfo } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createModelBrowserSource } from "@oh-my-pi/pi-coding-agent/modes/model-browser-source";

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
	...(["tiny", "image", "search", "tts", "judge"] as const).map(kind => makeModel(kind, { kind })),
	makeModel("local-dictation", { api: "local-inference", kind: "stt" }),
	makeModel("cloud-dictation", { api: "openai-transcriptions", kind: "stt" }),
	makeModel("video", { api: "openrouter-video", kind: "video" }),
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
		expect(acceptedIds("web", settings)).toEqual(["grounded-chat", "search"]);
		expect(acceptedIds("speech", settings)).toEqual(["tts"]);
		expect(acceptedIds("dictation", settings)).toEqual(["local-dictation", "cloud-dictation"]);
		expect(acceptedIds("judge", settings)).toEqual(["chat", "explicit-chat", "grounded-chat", "tiny", "judge"]);
	});

	test("media job roles never offer chat models, and those without catalog models stay out of the browser", () => {
		const settings = Settings.isolated({
			modelRoles: { music: "studio/composer", video: "studio/video" },
			modelTags: { music: { name: "Songs", color: "success" } },
		});
		const { knownRoleIds, getRoleInfo: info } = createModelBrowserSource(settings);
		const shown = knownRoleIds.filter(role => !info(role).hidden);
		for (const role of ["music", "sfx", "mesh", "videoEdit"]) {
			expect(acceptedIds(role, settings)).toEqual([]);
			expect(shown).not.toContain(role);
		}
		expect(acceptedIds("video", settings)).toEqual(["video"]);
		expect(shown).toContain("video");
		expect(info("video").section).toBe("kind");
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

	test("a media role that names a chat model lists chat models", () => {
		const settings = Settings.isolated({ modelRoles: { video: "fixture/chat:high", music: "studio/composer" } });
		const registry = {
			getAll: () => fixtures,
			find: (provider: string, id: string) => fixtures.find(model => model.provider === provider && model.id === id),
			hasProvider: (provider: string) => fixtures.some(model => model.provider === provider),
			getProviderMediaJobs: () => ({
				models: [],
				submit: async () => ({ id: "1", model: "", status: "queued" as const }),
				get: async () => ({ id: "1", model: "", status: "queued" as const }),
			}),
		};
		const { getRoleInfo: info } = createModelBrowserSource(settings, undefined, registry);
		expect(info("video").section).toBe("chat");
		expect(fixtures.filter(info("video").accepts).map(model => model.id)).toContain("chat");
		expect(info("music").hidden).toBe(true);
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
