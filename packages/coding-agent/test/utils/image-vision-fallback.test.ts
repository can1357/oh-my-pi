import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { Api, Context, completeSimple, ImageContent, Model } from "@oh-my-pi/pi-ai";
import type { ModelSpec, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { litellmModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type DescribeAttachedImagesDeps,
	describeAttachedImagesForTextModel,
	ImageDescriptions,
} from "@oh-my-pi/pi-coding-agent/utils/image-vision-fallback";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage } from "../helpers/ucodingagen14";

// 1x1 transparent PNG, and a second, distinct 1x1 red PNG.
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const RED_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=";
const image = (data: string): ImageContent => ({ type: "image", data, mimeType: "image/png" });
const TINY = image(TINY_PNG_BASE64);
/** Distinct (undecodable) images labelled by index. */
const images = (count: number, label = "image") =>
	Array.from({ length: count }, (_, index) => image(Buffer.from(`${label} ${index}`).toString("base64")));

const visionModel: Model<"openai-responses"> = buildModel({
	id: "gpt-4o",
	name: "GPT-4o",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 5, output: 15, cacheRead: 0.5, cacheWrite: 5 },
	contextWindow: 128000,
	maxTokens: 4096,
});
const textModel: Model<"openai-responses"> = { ...visionModel, id: "gpt-4.1-mini", input: ["text"] };
const cheaperVisionModel: Model<"openai-responses"> = {
	...visionModel,
	id: "gpt-4o-mini",
	cost: { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 },
};
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** An openai-completions proxy model declaring image input, with the given compat. */
function proxyModel(compat: ModelSpec["compat"]): Model<Api> {
	return buildModel({
		id: "deepseek-v4-flash",
		name: "deepseek-v4-flash",
		api: "openai-completions",
		provider: "myproxy",
		baseUrl: "https://proxy.example.com/v1",
		reasoning: false,
		input: ["text", "image"],
		cost: ZERO_COST,
		contextWindow: 128_000,
		maxTokens: 8_192,
		compat,
	} as ModelSpec);
}

type CompleteArgs = [model: Model<Api>, context: Context, options?: SimpleStreamOptions];

/** A completion stub answering `text`, recording its calls. */
function makeCompleteStub(text: string) {
	const calls: CompleteArgs[] = [];
	const fn = (async (...args: CompleteArgs) => {
		calls.push(args);
		const usage = { ...assistantMessage().usage, input: 1, output: 1, totalTokens: 2 };
		return assistantMessage([{ type: "text", text }], {
			api: visionModel.api,
			provider: visionModel.provider,
			model: visionModel.id,
			usage,
		});
	}) as typeof completeSimple;
	return { calls, fn };
}

let artifacts: TempDir;
beforeEach(() => {
	artifacts = TempDir.createSync("vision-fallback-");
});
afterEach(async () => {
	vi.restoreAllMocks();
	await artifacts.remove();
});

function makeDeps(available: Model<Api>[], completeImpl: typeof completeSimple, settings = Settings.isolated()) {
	const deps: DescribeAttachedImagesDeps = {
		activeModel: textModel,
		modelRegistry: {
			getAvailable: () => {
				if (cfgOffline.get(deps.settings)) throw new Error("Offline mode read every provider's catalog");
				return available;
			},
			getAvailableForProviders: (providers: ReadonlySet<string>) =>
				available.filter(model => providers.has(model.provider)),
			getApiKey: async () => "test-key",
			resolver: () => async () => "test-key",
		} as unknown as DescribeAttachedImagesDeps["modelRegistry"],
		settings,
		localProtocolOptions: { getArtifactsDir: () => artifacts.path(), getSessionId: () => "test-session" },
		activeModelString: `${textModel.provider}/${textModel.id}`,
		completeImpl,
	};
	return deps;
}

/** The saved artifact a block's `local://` path points at, as base64. */
async function savedImage(text: string): Promise<string> {
	const file = text.match(/path="local:\/\/([^"]+)"/)![1]!;
	const bytes = await Bun.file(artifacts.join("local", file)).bytes();
	return Buffer.from(bytes).toString("base64");
}

describe("describeAttachedImagesForTextModel", () => {
	it("saves the image under local:// and injects a vision description block", async () => {
		const stub = makeCompleteStub("A man holding a red balloon.");
		const deps = makeDeps([textModel, visionModel], stub.fn);
		const [block, ...rest] = await describeAttachedImagesForTextModel([TINY], deps);

		expect(rest).toEqual([]);
		expect(block!.text).toMatch(/^<image path="local:\/\/[^"]+\.png">\nA man holding a red balloon\.\n<\/image>$/);
		expect(stub.calls).toHaveLength(1);
		expect(await savedImage(block!.text)).toBe(TINY_PNG_BASE64);
	});

	it("counts each description against the session's cost cap and describes nothing at it", async () => {
		const stub = makeCompleteStub("A man holding a red balloon.");
		const billed = (async (...args: CompleteArgs) => {
			const message = await stub.fn(...args);
			message.usage.cost.total = 1.2;
			return message;
		}) as typeof completeSimple;
		const costGate = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 0, () => {});
		const deps = { ...makeDeps([textModel, visionModel], billed), costGate };
		await describeAttachedImagesForTextModel([TINY], deps);
		expect(costGate.spent).toBe(1.2);
		// A different image: the first one's saved description would be reused without a request.
		const capped = await describeAttachedImagesForTextModel([image(RED_PNG_BASE64)], deps);

		expect(stub.calls).toHaveLength(1);
		expect(capped[0]!.text).not.toContain("red balloon");
	});

	it("journals each description once as usage-only `image-describe`", async () => {
		const usageLedger = SessionManager.inMemory();
		await describeAttachedImagesForTextModel([TINY], {
			...makeDeps([textModel, visionModel], makeCompleteStub("A balloon.").fn),
			usageLedger,
		});

		const journaled = usageLedger.getEntries().filter(entry => entry.type === "model_usage");
		expect(journaled).toHaveLength(1);
		expect(journaled[0]).toMatchObject({
			purpose: "image-describe",
			model: visionModel.id,
			usage: { input: 1, output: 1, totalTokens: 2 },
		});
		// The description is already in the transcript, and the request text is a fixed instruction.
		expect(journaled[0]).not.toHaveProperty("completion");
	});

	const elsewhere = { ...cheaperVisionModel, provider: "elsewhere", id: "elsewhere-vision" };
	it.each([
		[
			"the cheaper available vision model instead of catalog order",
			[textModel, { ...visionModel, id: "unpriced-vision", cost: ZERO_COST }, visionModel, cheaperVisionModel],
			{},
			{ id: "gpt-4o-mini" },
		],
		[
			"a declared free vision model over a paid one listed after it",
			[
				textModel,
				{ ...visionModel, id: "free-vision", pricingStatus: "free" as const, cost: ZERO_COST },
				cheaperVisionModel,
			],
			{},
			{ id: "free-vision" },
		],
		[
			"a configured vision role ahead of the cheaper fallback",
			[textModel, visionModel, cheaperVisionModel],
			{ modelRoles: { vision: "openai/gpt-4o" } },
			{ id: "gpt-4o" },
		],
		[
			"the active model's provider in offline mode, over the vision role",
			[textModel, elsewhere, visionModel],
			{ "models.offline": true, modelRoles: { vision: "elsewhere/elsewhere-vision" } },
			{ provider: "openai", id: "gpt-4o" },
		],
	])("chooses %s", async (_name, available, settings, expected) => {
		const stub = makeCompleteStub("description");
		await describeAttachedImagesForTextModel([TINY], makeDeps(available, stub.fn, Settings.isolated(settings)));
		expect(stub.calls).toHaveLength(1);
		expect(stub.calls[0]![0]).toMatchObject(expected);
	});

	it("prefers a priced vision model over a LiteLLM one the gateway reports at zero", async () => {
		const routes: Record<string, unknown> = {
			"https://litellm.example.net/v1/models": { data: [{ id: "unpriced-vision", object: "model" }] },
			"https://litellm.example.net/model_group/info": {
				data: [
					{
						model_group: "unpriced-vision",
						mode: "chat",
						supports_vision: true,
						input_cost_per_token: 0,
						output_cost_per_token: 0,
					},
				],
			},
		};
		const gatewayFetch = Object.assign(
			async (input: string | URL | Request) => {
				const body = routes[input instanceof Request ? input.url : String(input)];
				return body ? Response.json(body) : new Response(null, { status: 404 });
			},
			{ preconnect: fetch.preconnect },
		);
		const discovered = await litellmModelManagerOptions({
			apiKey: "sk-gateway",
			baseUrl: "https://litellm.example.net/v1",
			fetch: gatewayFetch,
		}).fetchDynamicModels?.();
		const gatewayModels = (discovered ?? []).map(spec => buildModel(spec));
		expect(gatewayModels.map(model => [model.id, model.input])).toEqual([["unpriced-vision", ["text", "image"]]]);

		const stub = makeCompleteStub("description");
		await describeAttachedImagesForTextModel(
			[TINY],
			makeDeps([textModel, ...gatewayModels, cheaperVisionModel], stub.fn),
		);
		expect(stub.calls.map(([model]) => model.id)).toEqual([cheaperVisionModel.id]);
	});

	it.each([
		["no vision model is available", [textModel], {}, "No vision-capable model"],
		[
			"the only image model is a wire-stripped completions model",
			[proxyModel({ stripImageInput: true })],
			{},
			"No vision-capable model",
		],
		// The note names the provider offline mode holds the session to.
		[
			"offline mode leaves only another provider's vision model",
			[textModel, { ...visionModel, provider: "elsewhere" }],
			{ "models.offline": true },
			"openai",
		],
	])("saves the image but emits a note when %s", async (_name, available, settings, note) => {
		const stub = makeCompleteStub("should not be used");
		const deps = makeDeps(available, stub.fn, Settings.isolated(settings));
		const blocks = await describeAttachedImagesForTextModel([TINY], deps);

		expect(stub.calls).toHaveLength(0);
		expect(blocks).toHaveLength(1);
		expect(blocks[0]!.text).toContain(note);
		expect(await savedImage(blocks[0]!.text)).toBe(TINY_PNG_BASE64);
	});

	it("falls back to a note when the vision model returns no text", async () => {
		const stub = makeCompleteStub("   ");
		const blocks = await describeAttachedImagesForTextModel([TINY], makeDeps([textModel, visionModel], stub.fn));
		expect(stub.calls).toHaveLength(1);
		expect(blocks[0]!.text).toContain("Image description unavailable");
	});

	it("is content-addressed: identical images reuse one saved file path", async () => {
		const blocks = await describeAttachedImagesForTextModel(
			[TINY, TINY],
			makeDeps([textModel, visionModel], makeCompleteStub("desc").fn),
		);
		const paths = blocks.map(block => block.text.match(/path="(local:\/\/[^"]+)"/)![1]);
		expect(paths[0]).toBe(paths[1]);
	});
});

describe("ImageDescriptions", () => {
	const imageContext = (data = RED_PNG_BASE64): Context => ({
		systemPrompt: [],
		messages: [{ role: "user", content: [{ type: "text", text: "what is this?" }, image(data)], timestamp: 1 }],
	});
	const shown = (context: Context) => JSON.stringify(context.messages);
	/** A transform over a fresh deps factory. */
	const transformer = (available: () => Model<Api>[], complete: typeof completeSimple, epoch?: () => number) =>
		describer(available, complete, epoch).transform;
	const describer = (available: () => Model<Api>[], complete: typeof completeSimple, epoch?: () => number) =>
		new ImageDescriptions(() => ({ ...makeDeps(available(), complete), sentFormEpoch: epoch }));

	it("falls back for a wire-stripped model that declares image input, not for an opted-out one", async () => {
		const stub = makeCompleteStub("should not be used");
		const transform = transformer(() => [], stub.fn);
		const context = imageContext(TINY_PNG_BASE64);

		const stripped = await transform(context, proxyModel({ stripImageInput: true }));
		expect(stripped.messages[0]?.content).toEqual([
			{ type: "text", text: "what is this?" },
			{ type: "text", text: expect.stringContaining("No vision-capable model") },
		]);
		expect(await transform(context, proxyModel({ stripImageInput: false }))).toBe(context);
		expect(stub.calls).toHaveLength(0);
	});

	it("describes an image once, for later requests and for a resumed session", async () => {
		const stub = makeCompleteStub("A red pixel.");
		const deps = () => makeDeps([textModel, visionModel], stub.fn);

		const first = await new ImageDescriptions(deps).transform(imageContext(), textModel);
		const { transform } = new ImageDescriptions(deps);
		await transform(imageContext(), textModel);
		const resumed = await transform(imageContext(), textModel);

		expect(shown(first)).toContain("A red pixel.");
		expect(shown(resumed)).toContain("A red pixel.");
		expect(shown(resumed)).not.toContain('"type":"image"');
		expect(stub.calls).toHaveLength(1);
	});

	it("leaves summary archive frames and tool-result images to the provider", async () => {
		const stub = makeCompleteStub("should not be used");
		const red = image(RED_PNG_BASE64);
		const context: Context = {
			systemPrompt: [],
			messages: [
				{ role: "user", content: [red], historyRewriteAt: 1, timestamp: 1 },
				{ role: "toolResult", toolCallId: "call", toolName: "read", content: [red], isError: false, timestamp: 2 },
			],
		};
		expect(await transformer(() => [textModel, visionModel], stub.fn)(context, textModel)).toBe(context);
		expect(stub.calls).toHaveLength(0);
	});

	it("asks again after a failed description, and hands the late one over as a notice, not a rewrite", async () => {
		let fail = true;
		const stub = makeCompleteStub("A red pixel.");
		const flaky = (async (...args: CompleteArgs) => {
			const message = await stub.fn(...args);
			return fail ? { ...message, stopReason: "error" as const } : message;
		}) as typeof completeSimple;
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		let epoch = 0;
		const descriptions = describer(
			() => [textModel, visionModel],
			flaky,
			() => epoch,
		);
		const { transform } = descriptions;

		const failed = await transform(imageContext(), textModel);
		fail = false;
		const meanwhile = await transform(imageContext(), textModel);
		// Another failure note is not news.
		expect(descriptions.takeLateDescriptions(textModel)).toEqual([]);
		now += 61_000;
		// The retry succeeds, but the image keeps the form it was sent in: no sent message is rewritten.
		const retried = await transform(imageContext(), textModel);
		const late = descriptions.takeLateDescriptions(textModel);
		epoch++;
		const folded = await transform(imageContext(), textModel);

		expect(shown(failed)).toContain("Image description unavailable");
		expect(shown(meanwhile)).toContain("Image description unavailable");
		expect(shown(retried)).toContain("Image description unavailable");
		// The model gets the description once, appended after the history.
		expect(late).toHaveLength(1);
		expect(late[0]).toContain("A red pixel.");
		expect(descriptions.takeLateDescriptions(textModel)).toEqual([]);
		expect(shown(folded)).toContain("A red pixel.");
		expect(stub.calls).toHaveLength(2);
	});

	it("freezes each model's form apart, so a round trip back keeps what the first model was sent", async () => {
		let fail = true;
		const stub = makeCompleteStub("A red pixel.");
		const flaky = (async (...args: CompleteArgs) => {
			const message = await stub.fn(...args);
			return fail ? { ...message, stopReason: "error" as const } : message;
		}) as typeof completeSimple;
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const otherTextModel: Model<"openai-responses"> = { ...textModel, id: "gpt-4.1-nano" };
		// Each model's own epoch; neither moves across the switches.
		const descriptions = describer(
			() => [textModel, otherTextModel, visionModel],
			flaky,
			() => 0,
		);
		const { transform } = descriptions;

		const first = await transform(imageContext(), textModel);
		fail = false;
		now += 61_000;
		const other = await transform(imageContext(), otherTextModel);
		const back = await transform(imageContext(), textModel);

		expect(shown(first)).toContain("Image description unavailable");
		// The other model was never sent the image: it gets the newest form.
		expect(shown(other)).toContain("A red pixel.");
		// Back on the first model, the image keeps the form its cache holds; the description is a notice.
		expect(shown(back)).toContain("Image description unavailable");
		expect(descriptions.takeLateDescriptions(textModel)).toHaveLength(1);
		expect(descriptions.takeLateDescriptions(otherTextModel)).toEqual([]);
	});

	it("never announces a late description of an image only a side request sent to the main conversation", async () => {
		let fail = true;
		const stub = makeCompleteStub("A red pixel.");
		const flaky = (async (...args: CompleteArgs) => {
			const message = await stub.fn(...args);
			return fail ? { ...message, stopReason: "error" as const } : message;
		}) as typeof completeSimple;
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const descriptions = describer(
			() => [textModel, visionModel],
			flaky,
			() => 0,
		);
		const { transform } = descriptions;

		const failed = await descriptions.sideRequest(() => transform(imageContext(), textModel));
		fail = false;
		now += 61_000;
		// A side follow-up's retry describes the image; the main conversation never sent it.
		await descriptions.sideRequest(() => transform(imageContext(), textModel));
		await transform({ systemPrompt: [], messages: [{ role: "user", content: "hi", timestamp: 0 }] }, textModel);
		const mainLate = descriptions.takeLateDescriptions(textModel);
		// Once the main conversation sends the image (in the form already sent), it is owed the description.
		const mainSent = await transform(imageContext(), textModel);
		const late = descriptions.takeLateDescriptions(textModel);

		expect(shown(failed)).toContain("Image description unavailable");
		expect(mainLate).toEqual([]);
		expect(shown(mainSent)).toContain("Image description unavailable");
		expect(late).toHaveLength(1);
		expect(late[0]).toContain("A red pixel.");
	});

	it("describes an image once a vision model becomes available, not before", async () => {
		const stub = makeCompleteStub("A red pixel.");
		let available: Model<Api>[] = [textModel];
		let epoch = 0;
		const descriptions = describer(
			() => available,
			stub.fn,
			() => epoch,
		);
		const { transform } = descriptions;

		const unavailable = await transform(imageContext(), textModel);
		await transform(imageContext(), textModel);
		available = [textModel, visionModel];
		// Described now: the sent message keeps its note, and the description arrives as a notice.
		const held = await transform(imageContext(), textModel);
		const late = descriptions.takeLateDescriptions(textModel);
		epoch++;
		const described = await transform(imageContext(), textModel);

		expect(shown(held)).toContain("No vision-capable model");
		expect(late).toHaveLength(1);
		expect(late[0]).toContain("A red pixel.");
		expect(shown(unavailable)).toContain("No vision-capable model");
		expect(shown(described)).toContain("A red pixel.");
		expect(stub.calls).toHaveLength(1);
	});

	it("keeps at most four vision requests in flight", async () => {
		const stub = makeCompleteStub("A pixel.");
		let inFlight = 0;
		let peak = 0;
		// Requests hold until four are in flight, so an uncapped run would start a fifth meanwhile.
		const full = Promise.withResolvers<void>();
		const counted = (async (...args: CompleteArgs) => {
			peak = Math.max(peak, ++inFlight);
			if (inFlight === 4) full.resolve();
			await full.promise;
			inFlight--;
			return stub.fn(...args);
		}) as typeof completeSimple;

		const described = await transformer(() => [textModel, visionModel], counted)(
			{ systemPrompt: [], messages: [{ role: "user", content: images(9), timestamp: 1 }] },
			textModel,
		);

		expect(shown(described)).not.toContain('"type":"image"');
		expect(stub.calls).toHaveLength(9);
		expect(peak).toBe(4);
	});

	it("describes the newest images first, so a history backlog cannot delay the current prompt's", async () => {
		const stub = makeCompleteStub("A pixel.");
		const current = image(Buffer.from("current prompt").toString("base64"));
		// Requests hold until four are in flight, so the first four asked are the four started first,
		// however long saving each image to disk takes.
		let inFlight = 0;
		const full = Promise.withResolvers<void>();
		const gated = (async (...args: CompleteArgs) => {
			if (++inFlight === 4) full.resolve();
			await full.promise;
			return stub.fn(...args);
		}) as typeof completeSimple;

		await transformer(() => [textModel, visionModel], gated)(
			{
				systemPrompt: [],
				messages: [
					{ role: "user", content: images(8, "history"), timestamp: 1 },
					{ role: "user", content: [{ type: "text", text: "what is this?" }, current], timestamp: 2 },
				],
			},
			textModel,
		);

		const asked = stub.calls.map(([, context]) => {
			const content = context.messages[0]?.content;
			return Array.isArray(content) && content[0]?.type === "image" ? content[0].data : undefined;
		});
		expect(asked).toHaveLength(9);
		expect(asked.slice(0, 4)).toContain(current.data);
	});

	it("stops asking a vision model that is timing out, leaving the rest for later", async () => {
		let requests = 0;
		const hang = (async (_model, _context, options) => {
			requests++;
			// Saving the image can outlast the 30 ms timeout; a real request rejects on an already-aborted signal.
			if (options?.signal?.aborted) throw options.signal.reason;
			const { promise, reject } = Promise.withResolvers<never>();
			options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
			return promise;
		}) as typeof completeSimple;
		// A real, short timeout: the request timeout is an AbortSignal.timeout, which fake timers do not drive.
		const { transform } = new ImageDescriptions(() => ({
			...makeDeps([textModel, visionModel], hang),
			timeoutMs: 30,
		}));

		const result = await transform(
			{ systemPrompt: [], messages: [{ role: "user", content: images(9), timestamp: 1 }] },
			textModel,
		);

		expect(requests).toBe(4);
		expect(shown(result).match(/Image description unavailable/g)).toHaveLength(4);
		expect(shown(result).match(/"type":"image"/g)).toHaveLength(5);
	});

	it("finishes a description an aborted request started, for the next request", async () => {
		const stub = makeCompleteStub("A red pixel.");
		const release = Promise.withResolvers<void>();
		const held = (async (...args: CompleteArgs) => {
			await release.promise;
			return stub.fn(...args);
		}) as typeof completeSimple;
		const transform = transformer(() => [textModel, visionModel], held);
		const controller = new AbortController();

		const aborted = transform(imageContext(), textModel, controller.signal);
		controller.abort();
		await expect(aborted).rejects.toThrow();
		release.resolve();

		expect(shown(await transform(imageContext(), textModel))).toContain("A red pixel.");
		expect(stub.calls).toHaveLength(1);
	});
});
