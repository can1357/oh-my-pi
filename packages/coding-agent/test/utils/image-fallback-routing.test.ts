import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Api, Context, completeSimple, ImageContent, Model } from "@oh-my-pi/pi-ai";
import type { SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	resolveImagesFallbackRouting,
	resolveImageQuestionRouting,
	selectCheapestVisionModel,
} from "@oh-my-pi/pi-coding-agent/utils/image-fallback-routing";
import { resolveImageQuestionModel } from "@oh-my-pi/pi-coding-agent/utils/image-question";
import {
	type DescribeAttachedImagesDeps,
	describeAttachedImagesForTextModel,
	shouldDescribeImagesForTextModel,
} from "@oh-my-pi/pi-coding-agent/utils/image-vision-fallback";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage } from "../helpers/ucodingagen14";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const TINY: ImageContent = { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" };
const OTHER: ImageContent = {
	type: "image",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=",
	mimeType: "image/png",
};
function visionModel(
	provider: string,
	id: string,
	cost: { input: number; output: number },
	extra: Partial<Model<Api>> = {},
): Model<Api> {
	return {
		...buildModel({
			id,
			name: id,
			api: "openai-responses",
			provider,
			baseUrl: "https://example.test/v1",
			reasoning: false,
			input: ["text", "image"],
			cost: { ...cost, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4_096,
		}),
		...extra,
	};
}

const textOnly = visionModel("localproxy", "deepseek-v4-flash", { input: 0, output: 0 }, { input: ["text"] });
const expensive = visionModel("anthropic", "claude-opus-5-6", { input: 15, output: 75 });
const cheap = visionModel("openai", "gpt-4o-mini", { input: 0.15, output: 0.6 });
const localFree = visionModel("ollama", "local-llava", { input: 0, output: 0 });
const declaredFree = visionModel("ollama", "free-llava", { input: 0, output: 0 }, { pricingStatus: "free" });

type CompleteArgs = [model: Model<Api>, context: Context, options?: SimpleStreamOptions];

function makeCompleteStub(text: string) {
	const calls: CompleteArgs[] = [];
	const fn = (async (...args: CompleteArgs) => {
		calls.push(args);
		return assistantMessage([{ type: "text", text }], {
			api: cheap.api,
			provider: cheap.provider,
			model: cheap.id,
		});
	}) as typeof completeSimple;
	return { calls, fn };
}

let artifacts: TempDir;
beforeEach(() => {
	artifacts = TempDir.createSync("image-fallback-routing-");
});
afterEach(async () => {
	await artifacts.remove();
});

function makeDescribeDeps(
	available: Model<Api>[],
	completeImpl: typeof completeSimple,
	settings = Settings.isolated(),
): DescribeAttachedImagesDeps {
	return {
		activeModel: textOnly,
		modelRegistry: {
			getAvailable: () => available,
			getAvailableForProviders: (providers: ReadonlySet<string>) =>
				available.filter(model => providers.has(model.provider)),
			getApiKey: async () => "test-key",
			resolver: () => async () => "test-key",
		} as unknown as DescribeAttachedImagesDeps["modelRegistry"],
		settings,
		localProtocolOptions: { getArtifactsDir: () => artifacts.path(), getSessionId: () => "test-session" },
		activeModelString: `${textOnly.provider}/${textOnly.id}`,
		completeImpl,
	};
}

function makeQuestionSession(available: Model<Api>[], settings = Settings.isolated()): ToolSession {
	return {
		settings,
		hasUI: false,
		modelRegistry: {
			getAvailable: () => available,
			getAvailableForProviders: (providers: ReadonlySet<string>) =>
				available.filter(model => providers.has(model.provider)),
		} as unknown as NonNullable<ToolSession["modelRegistry"]>,
		getModelString: () => `${textOnly.provider}/${textOnly.id}`,
		getActiveModelString: () => `${textOnly.provider}/${textOnly.id}`,
		getActiveModel: () => textOnly,
	} as unknown as ToolSession;
}

describe("images.fallbackRouting defaults and legacy mapping", () => {
	it("defaults to configured and maps explicit legacy keys onto their own paths", () => {
		expect(resolveImagesFallbackRouting(Settings.isolated())).toBe("configured");
		expect(resolveImageQuestionRouting(Settings.isolated())).toBe("configured");
		expect(resolveImagesFallbackRouting(Settings.isolated({ "images.questionRouting": "auto" }))).toBe("configured");
		expect(resolveImageQuestionRouting(Settings.isolated({ "images.questionRouting": "auto" }))).toBe("auto");
		expect(resolveImagesFallbackRouting(Settings.isolated({ "images.describeForTextModels": true }))).toBe("auto");
		expect(resolveImageQuestionRouting(Settings.isolated({ "images.describeForTextModels": true }))).toBe(
			"configured",
		);
		expect(resolveImageQuestionRouting(Settings.isolated({ "images.questionRouting": "active" }))).toBe("active");
		expect(
			resolveImagesFallbackRouting(
				Settings.isolated({ "images.fallbackRouting": "auto", "images.questionRouting": "active" }),
			),
		).toBe("auto");
	});

	it("does not let legacy questionRouting auto authorize attachment descriptions", async () => {
		const settings = Settings.isolated({ "images.questionRouting": "auto" });
		const stub = makeCompleteStub("should not run");
		const [block] = await describeAttachedImagesForTextModel(
			[TINY],
			makeDescribeDeps([textOnly, cheap], stub.fn, settings),
		);
		expect(stub.calls).toHaveLength(0);
		expect(block!.text).toContain("None of the models you chose have vision capabilities");
	});

	it("keeps describeForTextModels false from describing even when a vision model is available", () => {
		expect(
			shouldDescribeImagesForTextModel(
				textOnly,
				Settings.isolated({ "images.describeForTextModels": false, "images.fallbackRouting": "auto" }),
			),
		).toBe(false);
		expect(shouldDescribeImagesForTextModel(textOnly, Settings.isolated())).toBe(true);
	});
});

describe("configured fail-closed routing", () => {
	it("refuses a read ?q= fallback when chosen models cannot see images", async () => {
		await expect(resolveImageQuestionModel(makeQuestionSession([textOnly, expensive, cheap]))).rejects.toThrow(
			/None of the models you chose have vision capabilities/,
		);
	});

	it("does not bill a catalog vision model for attachment descriptions", async () => {
		const stub = makeCompleteStub("should not run");
		const [block] = await describeAttachedImagesForTextModel(
			[TINY],
			makeDescribeDeps([textOnly, expensive], stub.fn),
		);
		expect(stub.calls).toHaveLength(0);
		expect(block!.text).toContain("None of the models you chose have vision capabilities");
		expect(block!.text).not.toContain("anthropic");
	});

	it("still uses a vision-capable configured role", async () => {
		const settings = Settings.isolated({ modelRoles: { vision: "openai/gpt-4o-mini" } });
		const resolved = await resolveImageQuestionModel(makeQuestionSession([textOnly, expensive, cheap], settings));
		expect(`${resolved.model.provider}/${resolved.model.id}`).toBe("openai/gpt-4o-mini");

		const stub = makeCompleteStub("A cheap description.");
		const [block] = await describeAttachedImagesForTextModel(
			[TINY],
			makeDescribeDeps([textOnly, expensive, cheap], stub.fn, settings),
		);
		expect(stub.calls[0]![0]).toMatchObject({ provider: "openai", id: "gpt-4o-mini" });
		expect(block!.text).toContain("A cheap description.");
	});
});

describe("auto mode cheapest selection, pricing, and enabledModels", () => {
	it("picks the cheaper later catalog row on both paths", async () => {
		const settings = Settings.isolated({ "images.fallbackRouting": "auto" });
		const resolved = await resolveImageQuestionModel(makeQuestionSession([textOnly, expensive, cheap], settings));
		expect(`${resolved.model.provider}/${resolved.model.id}`).toBe("openai/gpt-4o-mini");

		const stub = makeCompleteStub("cheap");
		await describeAttachedImagesForTextModel(
			[TINY],
			makeDescribeDeps([textOnly, expensive, cheap], stub.fn, settings),
		);
		expect(stub.calls[0]![0]).toMatchObject({ provider: "openai", id: "gpt-4o-mini" });
	});

	it("ranks declared free models ahead of paid rows and keeps unknown cards behind known prices", () => {
		expect(selectCheapestVisionModel([expensive, declaredFree])?.id).toBe("free-llava");
		expect(selectCheapestVisionModel([expensive, localFree])?.id).toBe("claude-opus-5-6");
		expect(selectCheapestVisionModel([localFree, cheap])?.id).toBe("gpt-4o-mini");
	});

	it("does not call a vision model excluded by enabledModels", async () => {
		const settings = Settings.isolated({
			"images.fallbackRouting": "auto",
			enabledModels: ["openai/*"],
		});
		const resolved = await resolveImageQuestionModel(makeQuestionSession([textOnly, expensive, cheap], settings));
		expect(`${resolved.model.provider}/${resolved.model.id}`).toBe("openai/gpt-4o-mini");

		const stub = makeCompleteStub("scoped");
		await describeAttachedImagesForTextModel(
			[TINY],
			makeDescribeDeps([textOnly, expensive, cheap], stub.fn, settings),
		);
		expect(stub.calls[0]![0]).toMatchObject({ provider: "openai", id: "gpt-4o-mini" });

		const anthropicOnly = Settings.isolated({
			"images.fallbackRouting": "auto",
			enabledModels: ["localproxy/*"],
		});
		await expect(
			resolveImageQuestionModel(makeQuestionSession([textOnly, expensive, cheap], anthropicOnly)),
		).rejects.toThrow(/vision capabilities|does not support image input|Unable to resolve/);
		const blocked = makeCompleteStub("should not run");
		const [block] = await describeAttachedImagesForTextModel(
			[OTHER],
			makeDescribeDeps([textOnly, expensive, cheap], blocked.fn, anthropicOnly),
		);
		expect(blocked.calls).toHaveLength(0);
		expect(block!.text).toContain("None of the models you chose have vision capabilities");
	});
});

describe("legacy active question routing", () => {
	it("still keeps ?q= on the active model", async () => {
		const settings = Settings.isolated({ "images.questionRouting": "active" });
		await expect(resolveImageQuestionModel(makeQuestionSession([textOnly, cheap], settings))).rejects.toThrow(
			/images.questionRouting=active/,
		);
	});
});
