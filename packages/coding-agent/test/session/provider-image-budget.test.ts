import { describe, expect, it } from "bun:test";
import type {
	Api,
	AssistantMessage,
	Context,
	ImageContent,
	Message,
	Model,
	ModelSpec,
	TextContent,
	Tool,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import { emptyUsage } from "@oh-my-pi/pi-ai/images/shared";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { ledgerEntries, planTurn } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import { streamFactoryDroid } from "@oh-my-pi/pi-ai/providers/factory-droid";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { factoryDroidRegistry } from "@oh-my-pi/pi-catalog/compat/factory-droid";
import { buildFactoryDroidModel } from "@oh-my-pi/pi-catalog/discovery";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { DEVIN_DEFAULT_BASE_URL } from "@oh-my-pi/pi-catalog/wire/devin";
import { factoryDroidWireBaseUrl } from "@oh-my-pi/pi-catalog/wire/factory-droid";
import { decorateContextImages } from "@oh-my-pi/pi-coding-agent/blob-broker/context-images";
import {
	capArchiveFrameBytes,
	clampProviderContextImageBytes,
	clampProviderContextImages,
} from "@oh-my-pi/pi-coding-agent/session/provider-image-budget";
import { isRecord } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "../helpers/settings-test-state";

const SPEC_BASE = {
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 64_000,
} satisfies Partial<ModelSpec>;
const testModel = <TApi extends Api>(api: TApi, provider: string, id: string, baseUrl: string, contextWindow: number) =>
	buildModel<TApi>({ ...SPEC_BASE, id, name: id, api, provider, baseUrl, contextWindow });

const rebase = (model: Model, baseUrl: string) => buildModel({ ...toModelSpec(model), baseUrl });
const UMANS_MODEL = testModel("anthropic-messages", "umans", "umans-glm-5.2", "https://api.code.umans.ai", 128_000);
const OPENAI_RESPONSES_MODEL = testModel("openai-responses", "openai", "gpt-5.2", "https://api.openai.com/v1", 400_000);
const ANTHROPIC_MODEL = testModel(
	"anthropic-messages",
	"anthropic",
	"claude-test",
	"https://api.anthropic.com",
	1_000_000,
);
const ANTHROPIC_PROXY_MODEL = rebase(ANTHROPIC_MODEL, "https://anthropic-proxy.example.com");
const CODEX_MODEL = getBundledModel("openai-codex", "gpt-6.1-sol");
const XAI_MODEL = getBundledModel("xai", "grok-4.7");
const XAI_OAUTH_MODEL = getBundledModel("xai-oauth", "grok-4.7");
const CURSOR_CLAUDE_MODEL = getBundledModel("cursor", "claude-opus-5-high");
const CURSOR_GPT_MODEL = getBundledModel("cursor", "gpt-5.5");
const DEEPSEEK_MODEL = getBundledModel("deepseek", "deepseek-flash");
const MINIMAX_M4_MODEL = getBundledModel("minimax", "MiniMax-M4");
const MINIMAX_CN_M4_MODEL = getBundledModel("minimax-cn", "MiniMax-M4");
const GOOGLE_AI_ULTRA_MODEL = getBundledModel("google-ai-ultra", "gemini-4-neon");
const OPENROUTER_MUSE_MODEL = testModel(
	"openrouter",
	"openrouter",
	"meta/muse-spark-1.3",
	"https://openrouter.ai/api/v1",
	1_048_576,
);
const factoryDroidModel = (baseUrl: string) =>
	testModel("factory-droid-agent", "factory-droid", "claude-haiku-4-5-20251001", baseUrl, 200_000);
const devinModel = (id: string, baseUrl = DEVIN_DEFAULT_BASE_URL) =>
	testModel("devin-agent", "devin", id, baseUrl, 1_000_000);
const DEVIN_GEMINI_MODEL = devinModel("gemini-4-carbon");
const DEVIN_GATEWAY_GEMINI_MODEL = devinModel("gemini-4-carbon", "https://devin-gateway.example.com");
const FACTORY_CLAUDE = factoryDroidModel(factoryDroidWireBaseUrl("anthropic-messages", "global"));

/** A model on Factory Droid's roster, routed on its registry wire. */
function factoryModel(id: string) {
	const entry = factoryDroidRegistry().find(model => model.spec.id === id);
	if (!entry) throw new Error(`Factory registry lost ${id}`);
	return buildModel(buildFactoryDroidModel(entry));
}
/** Factory GPT: its requests take the Responses wire, and the model has no native computer use. */
const FACTORY_GPT = factoryModel("gpt-5.6-terra");

// Factory's hosted HTTP routes refuse request bodies over 4,500,000 bytes (HTTP 413).
const FACTORY_LIMIT = 4_500_000;
// A base64 character occupies one byte in Anthropic's JSON request body.
const HALF_ANTHROPIC_IMAGE_BUDGET = "A".repeat(60_000_000);
// Anthropic's Messages API refuses request bodies over 128 MB (HTTP 413).
const ANTHROPIC_BODY_LIMIT = 128_000_000;
// omp's default 500 KiB image resize target, as base64.
const RESIZED = "A".repeat(Math.ceil((500 * 1024) / 3) * 4);
const IMAGE_OMITTED = "[image omitted: provider image limit]";

const seq = <T>(length: number, f: (index: number) => T): T[] => Array.from({ length }, (_, index) => f(index));
const image = (data: string): ImageContent => ({ type: "image", data, mimeType: "image/png" });
const text = (value: string): TextContent => ({ type: "text", text: value });
const ctx = (messages: Message[], extra: Partial<Context> = {}): Context => ({
	systemPrompt: [],
	tools: [],
	messages,
	...extra,
});
const user = (content: UserMessage["content"], timestamp = 0): UserMessage => ({ role: "user", content, timestamp });
const look = (data: string, timestamp = 1) => user([text("look at this"), image(data)], timestamp);
const toolResult = (
	index: number,
	content: ToolResultMessage["content"],
	extra: Partial<ToolResultMessage> = {},
): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: `call-${index}`,
	toolName: "screenshot",
	content,
	isError: false,
	timestamp: index,
	...extra,
});
/** `count` screenshot results, each `result-<i>` text followed by `data`. */
const shots = (count: number, data: string) => seq(count, i => toolResult(i, [text(`result-${i}`), image(data)]));
const assistant = (content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}): AssistantMessage => ({
	role: "assistant",
	content,
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-haiku-4-5",
	usage: emptyUsage(),
	stopReason: "stop",
	timestamp: 1,
	...extra,
});
const FACTORY_CLAUDE_TURN: Partial<AssistantMessage> = { provider: "factory-droid", model: FACTORY_CLAUDE.id };
const OPENAI_TURN: Partial<AssistantMessage> = { api: "openai-responses", provider: "openai", model: "gpt-5.2" };
const FACTORY_GPT_TURN: Partial<AssistantMessage> = {
	api: "openai-responses",
	provider: FACTORY_GPT.provider,
	model: FACTORY_GPT.id,
};
/** Native Responses history a turn replays when its own provider serves the next request. */
const history = (provider: string, item: Record<string, unknown>) => ({
	type: "openaiResponsesHistory" as const,
	provider,
	items: [item],
});

function parts(context: Context): (TextContent | ImageContent)[] {
	return context.messages.flatMap((message): readonly unknown[] =>
		typeof message.content === "string" ? [text(message.content)] : message.content,
	) as (TextContent | ImageContent)[];
}
const imageData = (context: Context) => parts(context).flatMap(part => (part.type === "image" ? [part.data] : []));
const textData = (context: Context) => parts(context).flatMap(part => (part.type === "text" ? [part.text] : []));

/** The note a message that keeps other content gets for the images the clamp dropped from it. */
function omitted(count = 1): string {
	return `[${count} image${count === 1 ? "" : "s"} omitted: provider image limit]`;
}

/**
 * One OpenAI computer-use step: the call and its screenshot result, which carries the screenshot both as content
 * (`shown`, by default the same image) and as `providerMetadata`.
 */
function computerTurn(index: number, screenshot: string, shown: ImageContent[] = [image(screenshot)]): Message[] {
	const id = `call_${index}|cu_${index}`;
	return [
		assistant(
			[
				{
					type: "toolCall",
					id,
					name: "computer",
					arguments: {},
					providerMetadata: {
						type: "computer",
						providerItemId: `cu_${index}`,
						actions: [{ type: "screenshot" }],
						pendingSafetyChecks: [],
					},
				},
			],
			{ ...OPENAI_TURN, stopReason: "toolUse", timestamp: index * 2 + 1 },
		),
		toolResult(index, [text(`result-${index}`), ...shown], {
			toolCallId: id,
			toolName: "computer",
			timestamp: index * 2 + 2,
			providerMetadata: {
				type: "computer",
				screenshot: { type: "computer_screenshot", image_url: `data:image/png;base64,${screenshot}` },
				acknowledgedSafetyChecks: [],
			},
		}),
	];
}

/** Factory's hosted routes take a JWT naming the org. */
const FACTORY_API_KEY = `${[{ alg: "none" }, { external_org_id: "org-1" }]
	.map(part => Buffer.from(JSON.stringify(part)).toString("base64url"))
	.join(".")}.sig`;
const sse = (event: unknown, tail = "") =>
	new Response(`data: ${JSON.stringify(event)}\n\n${tail}`, { headers: { "Content-Type": "text/event-stream" } });

/** The request body `context` produces on `model`'s Factory route, as sent. */
async function factoryRequestBody(model: Model<"factory-droid-agent">, context: Context): Promise<string> {
	let body = "";
	const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
		body = typeof init?.body === "string" ? init.body : new TextDecoder().decode(init?.body as Uint8Array);
		return sse({ type: "response.completed", response: { status: "completed", usage: {} } }, "data: [DONE]\n\n");
	};
	await streamFactoryDroid(model, context, {
		apiKey: FACTORY_API_KEY,
		fetch: fetch as typeof globalThis.fetch,
	}).result();
	if (!body) throw new Error("Factory request was not sent");
	return body;
}
const factoryBodyBytes = async (model: Model<"factory-droid-agent">, context: Context) =>
	Buffer.byteLength(await factoryRequestBody(model, context));

const FRESH = "C".repeat(3_400_000);
/** Asserts the clamp drops `context`'s fresh image, which kept would push the Factory body past the route limit. */
async function expectFreshDropped(model: Model<"factory-droid-agent">, context: Context): Promise<void> {
	expect(imageData(clampProviderContextImageBytes(context, model))).toEqual([]);
	expect(await factoryBodyBytes(model, context)).toBeGreaterThan(FACTORY_LIMIT);
}
/** Asserts the clamp leaves `context` alone and the Factory route sends its fresh image under the limit. */
async function expectFreshSent(model: Model<"factory-droid-agent">, context: Context, fresh = FRESH) {
	expect(clampProviderContextImageBytes(context, model)).toBe(context);
	const body = await factoryRequestBody(model, context);
	expect(body).toContain(fresh);
	expect(Buffer.byteLength(body)).toBeLessThan(FACTORY_LIMIT);
	return body;
}

/** The Anthropic request body `context` produces on `model`, captured before it is sent. */
async function anthropicRequestBody(model: Model<"anthropic-messages">, context: Context): Promise<string> {
	const { promise, resolve } = Promise.withResolvers<unknown>();
	const controller = new AbortController();
	controller.abort();
	streamAnthropic(model, context, {
		apiKey: "sk-ant-api-test",
		signal: controller.signal,
		onPayload: payload => resolve(payload),
	});
	return JSON.stringify(await promise);
}

describe("provider context image budgets", () => {
	it("drops the oldest images above the provider count cap, noting them beside preserved text", () => {
		const context = ctx(seq(31, i => user([text(`text-${i}`), image(`image-${i}`)], i)));
		const clamped = clampProviderContextImages(context, UMANS_MODEL);
		// 21 over a cap of 10 rounds up to the next 2-image step (a quarter of the cap): 22 dropped.
		expect(imageData(clamped)).toEqual(seq(9, i => `image-${i + 22}`));
		expect(textData(clamped)).toEqual(seq(31, i => (i < 22 ? [`text-${i}`, omitted()] : [`text-${i}`])).flat());
		expect(imageData(context)).toEqual(seq(31, i => `image-${i}`));

		const underCap = ctx([user([text("ok"), ...seq(10, i => image(`image-${i}`))])]);
		expect(clampProviderContextImages(underCap, UMANS_MODEL)).toBe(underCap);
	});

	it.each([
		["the official Anthropic API", ANTHROPIC_MODEL, 600],
		["an Anthropic proxy", ANTHROPIC_PROXY_MODEL, 90],
		["the official Codex backend", CODEX_MODEL, 2000],
		["a Codex proxy", rebase(CODEX_MODEL, "https://codex-proxy.example/backend-api"), 200],
		["the official Google AI Ultra endpoint", GOOGLE_AI_ULTRA_MODEL, 200],
		["a Google AI Ultra proxy", rebase(GOOGLE_AI_ULTRA_MODEL, "https://ultra-proxy.example/v1beta"), 5],
		["Google AI Ultra on another wire", { ...GOOGLE_AI_ULTRA_MODEL, api: "google-generative-ai" }, 5],
		["xAI", XAI_MODEL, 60],
		["xAI OAuth", XAI_OAUTH_MODEL, 60],
		["Claude on Cursor", CURSOR_CLAUDE_MODEL, 20],
		["GPT on Cursor", CURSOR_GPT_MODEL, 60],
		["Cursor's default route", getBundledModel("cursor", "default"), 20],
		["the official DeepSeek API", DEEPSEEK_MODEL, 600],
		["a DeepSeek proxy", rebase(DEEPSEEK_MODEL, "https://deepseek-proxy.example/v1"), 5],
		["the official MiniMax API", MINIMAX_M4_MODEL, 200],
		["MiniMax China via api.minimax.cn", rebase(MINIMAX_CN_M4_MODEL, "https://api.minimax.cn/anthropic"), 200],
		["a MiniMax proxy", rebase(MINIMAX_M4_MODEL, "https://minimax-proxy.example/anthropic"), 5],
		["Gemini on Devin", DEVIN_GEMINI_MODEL, 80],
		["Gemini through a Devin gateway", DEVIN_GATEWAY_GEMINI_MODEL, 40],
		["Claude on Devin", devinModel("claude-haiku-5-5"), 20],
		["Gemini Flash on Devin", devinModel("gemini-3-8-flash"), 60],
		["GPT on Devin", devinModel("gpt-5-5"), 60],
	] as const)(
		"keeps the newest images within the count %s allows, dropping in quarter-cap steps",
		(_label, model, budget) => {
			const images = (count: number) => ctx(seq(count, i => user([image(`image-${i}`)], i)));
			const atCap = images(budget);
			expect(clampProviderContextImages(atCap, model)).toBe(atCap);
			// One over drops a whole step of the oldest; images arriving within that step drop nothing more.
			const step = Math.max(1, Math.floor(budget / 4));
			expect(imageData(clampProviderContextImages(images(budget + 1), model))).toEqual(
				seq(budget + 1 - step, i => `image-${i + step}`),
			);
			expect(imageData(clampProviderContextImages(images(budget + step), model))).toEqual(
				seq(budget, i => `image-${i + step}`),
			);
		},
	);

	it.each([
		[0, 1],
		[50, 10],
	] as const)("drops in steps of the configured %i%% of the cap", (percent, step) => {
		const model = devinModel("claude-haiku-5-5");
		const budget = 20;
		const images = (count: number) => ctx(seq(count, i => user([image(`image-${i}`)], i)));
		expect(imageData(clampProviderContextImages(images(budget + 1), model, percent))).toEqual(
			seq(budget + 1 - step, i => `image-${i + step}`),
		);
	});

	it("drops the oldest images over DeepSeek's 40 MiB inline-image budget", () => {
		const fourteenMegabytes = "A".repeat(14_000_000);
		const context = ctx(seq(3, i => user([text(`image-${i}`), image(fourteenMegabytes)], i)));
		const clamped = clampProviderContextImageBytes(context, DEEPSEEK_MODEL);
		expect(imageData(clamped)).toEqual([fourteenMegabytes, fourteenMegabytes]);
		expect(textData(clamped)).toEqual(["image-0", omitted(), "image-1", "image-2"]);
	});
	it("drops the oldest images over Google AI Ultra's 120 MB inline-image budget on its official endpoint only", () => {
		const fiftyMegabytes = "A".repeat(50_000_000);
		const context = ctx(seq(3, i => user([text(`image-${i}`), image(fiftyMegabytes)], i)));
		const clamped = clampProviderContextImageBytes(context, GOOGLE_AI_ULTRA_MODEL);
		expect(imageData(clamped)).toEqual([fiftyMegabytes, fiftyMegabytes]);
		expect(textData(clamped)).toEqual(["image-0", omitted(), "image-1", "image-2"]);
		const proxy = rebase(GOOGLE_AI_ULTRA_MODEL, "https://ultra-proxy.example/v1beta");
		expect(clampProviderContextImageBytes(context, proxy)).toBe(context);
		const otherWire = { ...GOOGLE_AI_ULTRA_MODEL, api: "google-generative-ai" } as const;
		expect(clampProviderContextImageBytes(context, otherWire)).toBe(context);
	});
	it("drops the oldest images over MiniMax's 120 MB inline-image / 128 MB body budget on official endpoints only", () => {
		const fiftyMegabytes = "A".repeat(50_000_000);
		const context = ctx(seq(3, i => user([text(`image-${i}`), image(fiftyMegabytes)], i)));
		const clamped = clampProviderContextImageBytes(context, MINIMAX_M4_MODEL);
		expect(imageData(clamped)).toEqual([fiftyMegabytes, fiftyMegabytes]);
		expect(textData(clamped)).toEqual(["image-0", omitted(), "image-1", "image-2"]);

		const cnAlias = rebase(MINIMAX_CN_M4_MODEL, "https://api.minimax.cn/anthropic");
		expect(imageData(clampProviderContextImageBytes(context, cnAlias))).toEqual([fiftyMegabytes, fiftyMegabytes]);

		const proxied = rebase(MINIMAX_M4_MODEL, "https://minimax-proxy.example/anthropic");
		expect(clampProviderContextImageBytes(context, proxied)).toBe(context);
	});

	it.each([
		// api.x.ai rejects a body over 50 MiB.
		["xAI", XAI_MODEL, 52_428_800],
		["xAI OAuth", XAI_OAUTH_MODEL, 52_428_800],
		// Cursor took a 64 MB body for both upstreams.
		["Claude on Cursor", CURSOR_CLAUDE_MODEL, 64_000_000],
		["GPT on Cursor", CURSOR_GPT_MODEL, 64_000_000],
		// Devin refuses a request over 32 MiB; a gateway gets no byte budget.
		["Gemini through a Devin gateway", DEVIN_GATEWAY_GEMINI_MODEL, 33_554_432],
	] as const)("keeps %s under its measured body limit at omp's 500 KiB image resize target", (_l, model, limit) => {
		// No byte budget applies on these hosts, so the count alone bounds the inline bytes of resized screenshots.
		const context = ctx(seq(1_000, i => user([image(RESIZED)], i)));
		const kept = imageData(clampProviderContextImages(context, model));
		expect(clampProviderContextImageBytes(context, model)).toBe(context);
		expect(kept.length).toBeGreaterThan(5);
		expect(kept.reduce((bytes, data) => bytes + data.length, 0)).toBeLessThan(limit);
	});

	it("keeps image-only tool results meaningful when every image block is dropped", () => {
		const context = ctx(seq(11, i => toolResult(i, [image(`image-${i}`)], { toolName: "read" })));
		const clamped = clampProviderContextImages(context, UMANS_MODEL);
		expect(imageData(clamped)).toEqual(seq(9, i => `image-${i + 2}`));
		expect(clamped.messages[0]?.content).toEqual([text(IMAGE_OMITTED)]);
		expect(clamped.messages[1]?.content).toEqual([text(IMAGE_OMITTED)]);
	});

	it.each([
		["tool result", (data: string) => toolResult(1, [image(data)])],
		["prompt", (data: string) => user([image(data)])],
	] as const)("leaves a notice in place of an oversized image-only %s", (_label, build) => {
		const context = ctx([build("A".repeat(FACTORY_LIMIT + 1))]);
		const clamped = clampProviderContextImageBytes(context, FACTORY_CLAUDE);
		expect(clamped.messages[0]?.content).toEqual([text(IMAGE_OMITTED)]);
		expect(imageData(context)).toHaveLength(1);
	});

	it("invalidates native replay payloads when user or developer images are clamped", () => {
		const [userPayload, developerPayload] = ["user", "developer"].map(role => ({
			type: "openaiResponsesHistory" as const,
			items: [{ type: "message", role, content: [{ type: "input_image", image_url: role }] }],
		}));
		const context = ctx([
			{ role: "user", content: [image("user-image")], providerPayload: userPayload, timestamp: 0 },
			{ role: "developer", content: [image("developer-image")], providerPayload: developerPayload, timestamp: 1 },
			...seq(10, i => user([image(`kept-image-${i}`)], i + 2)),
		]);
		const payloads = (c: Context) =>
			c.messages.slice(0, 2).map(m => (m.role === "user" || m.role === "developer" ? m.providerPayload : null));

		const clamped = clampProviderContextImages(context, UMANS_MODEL);
		expect(payloads(clamped)).toEqual([undefined, undefined]);
		expect(payloads(context)).toEqual([userPayload, developerPayload]);
		expect(imageData(clamped)).toEqual(seq(10, i => `kept-image-${i}`));
	});

	it("charges only input images against the count cap, not assistant outputs", () => {
		// OpenAI budgets 200 input images; generated images are never re-read as input on the next turn.
		const generated = seq(202, i => image(`generated-${i}`));
		const context = ctx([
			user([text("draw 202 of them"), image("user-image")]),
			assistant([text("here they are"), ...generated], OPENAI_TURN),
			toolResult(2, [image("tool-image")]),
		]);
		const clamped = clampProviderContextImages(context, OPENAI_RESPONSES_MODEL);
		expect(imageData(clamped)).toEqual(["user-image", ...generated.map(part => part.data), "tool-image"]);
		expect(clamped.messages[0]).toBe(context.messages[0]);
		expect(clamped.messages[2]).toBe(context.messages[2]);

		const inputs = ctx([user([text("all of these"), ...seq(202, i => image(`input-${i}`))])]);
		const clampedInputs = clampProviderContextImages(inputs, OPENAI_RESPONSES_MODEL);
		// 2 over OpenAI's 200 drops one 50-image step.
		expect(imageData(clampedInputs)).toEqual(seq(152, i => `input-${i + 50}`));
	});

	it("retains exactly the configured inline byte budget, then drops oldest images without mutating the context", () => {
		const context = ctx([
			{
				...user([text("old"), image(HALF_ANTHROPIC_IMAGE_BUDGET)]),
				providerPayload: {
					type: "openaiResponsesHistory",
					items: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: "native" }] }],
				},
			},
			{ role: "developer", content: [text("middle"), image(HALF_ANTHROPIC_IMAGE_BUDGET)], timestamp: 1 },
		]);
		expect(clampProviderContextImageBytes(context, ANTHROPIC_MODEL)).toBe(context);

		const overBudget = ctx([...context.messages, user([text("new"), image("AAAA")], 2)]);
		const clamped = clampProviderContextImageBytes(overBudget, ANTHROPIC_MODEL);
		expect(clamped.messages[0]).toEqual({ role: "user", content: [text("old"), text(omitted())], timestamp: 0 });
		expect(clamped.messages[1]).toBe(overBudget.messages[1]);
		expect(clamped.messages[2]).toBe(overBudget.messages[2]);
		expect(imageData(clamped)).toEqual([HALF_ANTHROPIC_IMAGE_BUDGET, "AAAA"]);
		expect(textData(clamped)).toEqual(["old", omitted(), "middle", "new"]);
		expect(overBudget.messages[0]).toBe(context.messages[0]);
		expect(imageData(overBudget)).toHaveLength(3);
	});

	it("removes oldest live screenshots before Anthropic's 128 MB request cap, unless decoration moved them to URLs", () => {
		const context = ctx(shots(240, "A".repeat(534_000)));
		const clamped = clampProviderContextImageBytes(context, ANTHROPIC_MODEL);
		const keptImages = imageData(clamped);
		// 8.16 MB over the 120 MB budget rounds up to one 30 MB step: 57 screenshots go.
		expect(keptImages).toHaveLength(183);
		expect(keptImages.reduce((size, data) => size + data.length, 0)).toBe(97_722_000);
		expect(textData(clamped)).toEqual(seq(240, i => (i < 57 ? [`result-${i}`, omitted()] : [`result-${i}`])).flat());
		expect(imageData(context)).toHaveLength(240);

		// One more screenshot stays within the step: the same oldest 57 are dropped, nothing newer.
		const grown = clampProviderContextImageBytes(ctx(shots(241, "A".repeat(534_000))), ANTHROPIC_MODEL);
		expect(imageData(grown)).toHaveLength(184);
		expect(textData(grown)).toEqual(seq(241, i => (i < 57 ? [`result-${i}`, omitted()] : [`result-${i}`])).flat());

		const decorated = decorateContextImages(context, () => "https://images.example/frame.png");
		expect(clampProviderContextImageBytes(decorated, ANTHROPIC_MODEL)).toBe(decorated);
	});

	it("keeps the newest Anthropic user message's images past the image budget while they fit the body limit", () => {
		// The first-party API takes images of up to 10 MB of base64 each.
		const pasted = "A".repeat(9_500_000);
		const context = ctx([
			user([text("old"), image("O".repeat(1_000_000))]),
			user([text("new"), ...seq(13, () => image(pasted))], 1),
		]);
		// 123.5 MB of newest images: over the 120 MB image budget, under the body limit; the older image goes instead.
		const clamped = clampProviderContextImageBytes(context, ANTHROPIC_MODEL);
		expect(imageData(clamped)).toEqual(seq(13, () => pasted));
		expect(textData(clamped)).toEqual(["old", omitted(), "new"]);
	});

	it("drops Anthropic images under the image budget when long text leaves them no room under the body limit", async () => {
		const screenshot = "A".repeat(9_500_000);
		const context = ctx([
			// Whitespace runs are cheap in tokens and full price in bytes.
			user([text(`start${" ".repeat(20_000_000)}end`)]),
			...seq(12, i => user([text(`shot-${i}`), image(screenshot)], i + 1)),
			user([text("next")], 13),
		]);
		// 114 MB of images fit the 120 MB image budget, but not beside 20 MB of text: the ~108 MB left
		// for images is exceeded by ~6 MB, which rounds up to one quarter-room (~27 MB) step.
		const clamped = clampProviderContextImageBytes(context, ANTHROPIC_MODEL);
		expect(imageData(clamped)).toHaveLength(9);
		for (const index of [1, 2, 3]) {
			expect(clamped.messages[index]?.content).toEqual([text(`shot-${index - 1}`), text(omitted())]);
		}
		const body = await anthropicRequestBody(ANTHROPIC_MODEL, clamped);
		expect(Buffer.byteLength(body)).toBeLessThan(ANTHROPIC_BODY_LIMIT);
		expect(body.split(screenshot)).toHaveLength(10);
	});

	const factoryShot = "A".repeat(600_000);
	const factoryEu = factoryDroidModel(factoryDroidWireBaseUrl("openai-responses", "eu"));
	it.each([
		// Devin refuses a request over 32 MiB.
		["Devin's 60 resized screenshots", DEVIN_GEMINI_MODEL, 60, RESIZED, 33_554_432, 5],
		["Factory Claude's screenshots", FACTORY_CLAUDE, 10, factoryShot, FACTORY_LIMIT, 0],
		["Factory Responses' screenshots", factoryEu, 10, factoryShot, FACTORY_LIMIT, 0],
		// OpenRouter routes Muse Spark to Vertex, which refuses a request over 30 MB.
		["OpenRouter Muse's 50 resized screenshots", OPENROUTER_MUSE_MODEL, 50, RESIZED, 30_000_000, 30],
	] as const)("keeps %s under the hosted route's body limit", (_l, model, count, data, limit, minKept) => {
		const context = ctx(shots(count, data));
		expect(JSON.stringify(context).length).toBeGreaterThan(limit);
		const clamped = clampProviderContextImageBytes(context, model);
		const kept = imageData(clamped);
		expect(kept.length).toBeGreaterThan(minKept);
		expect(kept.length).toBeLessThan(count);
		// Oldest screenshots go first, with or without a notice in their place; every result keeps its text.
		expect(clamped.messages.at(-1)?.content).toHaveLength(2);
		expect(clamped.messages[0].content).not.toContainEqual(image(data));
		expect(textData(clamped).filter(part => part !== omitted())).toEqual(seq(count, i => `result-${i}`));
		expect(JSON.stringify(clamped).length).toBeLessThan(limit);
	});

	it("trims five 1 MB Factory screenshots, which the count cap allows, to three", () => {
		const counted = clampProviderContextImages(ctx(shots(5, "A".repeat(1_000_000))), FACTORY_CLAUDE);
		expect(imageData(counted)).toHaveLength(5);
		const clamped = clampProviderContextImageBytes(counted, FACTORY_CLAUDE);
		expect(imageData(clamped)).toHaveLength(3);
		expect(clamped.messages.slice(2).every(message => message.content.length === 2)).toBe(true);
	});

	it("trims Factory screenshots under the image budget when text leaves them less of the route body limit", () => {
		const context = ctx([
			user([text("x".repeat(2_000_000))]),
			...seq(3, i => user([text(`shot-${i}`), image("A".repeat(1_000_000))], i + 1)),
			user([text("next")], 4),
		]);
		// 3 MB of images fit the 3.5 MB budget, but not beside 2 MB of text under 4.5 MB.
		const clamped = clampProviderContextImageBytes(context, FACTORY_CLAUDE);
		expect(imageData(clamped)).toHaveLength(2);
		expect(clamped.messages[1]?.content).toEqual([text("shot-0"), text(omitted())]);
		expect(JSON.stringify(clamped).length).toBeLessThan(FACTORY_LIMIT);
	});

	it("does not charge a Factory GPT turn's Responses history once the session moves to a Factory Claude model", () => {
		// A Factory turn is recorded under its upstream wire's api; the generated image rides in the native history
		// the Claude wire never replays.
		const gptTurn = assistant([text("here it is")], {
			...FACTORY_GPT_TURN,
			providerPayload: history(FACTORY_CLAUDE.provider, {
				type: "image_generation_call",
				result: "B".repeat(3_000_000),
			}),
		});
		const context = ctx([
			user([text("draw a cat")]),
			gptTurn,
			user([text("now look at this"), image("A".repeat(2_000_000))], 2),
		]);
		expect(clampProviderContextImageBytes(context, FACTORY_CLAUDE)).toBe(context);
		// On the model that produced it, the history is replayed and leaves the fresh image no room.
		expect(imageData(clampProviderContextImageBytes(context, FACTORY_GPT))).toEqual([]);
	});

	it("charges tool arguments as the escaped string Factory's Responses and Chat routes send, and as the object on Claude", async () => {
		// A quote costs two bytes in the arguments object and four once sent as a JSON string inside JSON.
		const quotedCall = {
			type: "toolCall" as const,
			id: "call_1",
			name: "write",
			arguments: { content: '"'.repeat(150_000) },
		};
		const quotedArgs = (turn: Partial<AssistantMessage>) =>
			ctx([
				user([text("x".repeat(700_000))]),
				assistant([quotedCall], { stopReason: "toolUse", ...turn }),
				toolResult(2, [text("ok")], { toolCallId: "call_1", toolName: "write" }),
				look(FRESH, 3),
			]);

		const fromClaude = quotedArgs({});
		await expectFreshDropped(FACTORY_GPT, fromClaude);
		const clamped = clampProviderContextImageBytes(fromClaude, FACTORY_GPT);
		expect(await factoryBodyBytes(FACTORY_GPT, clamped)).toBeLessThan(FACTORY_LIMIT);
		// Factory Claude sends the arguments as an object (two bytes a quote), which leaves the image room.
		expect(imageData(clampProviderContextImageBytes(fromClaude, FACTORY_CLAUDE))).toEqual([FRESH]);

		const kimi = factoryModel("kimi-k3");
		await expectFreshDropped(kimi, quotedArgs({ api: kimi.api, provider: kimi.provider, model: kimi.id }));
	});

	it("charges a same-model Factory Responses turn once, as native items or rebuilt content", async () => {
		const answer = "y".repeat(600_000);
		const content = [{ type: "output_text", text: answer, annotations: [] }];
		const gptTurn = assistant([text(answer)], {
			...FACTORY_GPT_TURN,
			providerPayload: history(FACTORY_GPT.provider, {
				type: "message",
				role: "assistant",
				status: "completed",
				content,
			}),
		});
		const body = await expectFreshSent(FACTORY_GPT, ctx([user([text("write it")]), gptTurn, look(FRESH, 2)]));
		expect(body.split(answer)).toHaveLength(2);
	});

	it("charges Factory Gemini tool schemas as the dereferenced definitions the route sends", async () => {
		const gemini = factoryModel("gemini-3.5-flash");
		// One 100 KB definition referenced twelve times: compact in the context, inlined at every use on the wire.
		const properties = Object.fromEntries(seq(12, i => [`field${i}`, { $ref: "#/$defs/shared" }]));
		const parameters = {
			type: "object",
			properties,
			$defs: { shared: { type: "string", description: "d".repeat(100_000) } },
		} as Tool["parameters"];
		const tools = [{ name: "configure", description: "configure", parameters }];
		await expectFreshDropped(gemini, ctx([look(FRESH)], { tools }));
	});

	it("does not charge Factory Gemini for another model's thinking, which its replay drops", async () => {
		const gemini = factoryModel("gemini-3.5-flash");
		const claudeTurn = assistant(
			[{ type: "thinking", thinking: "t".repeat(1_200_000), thinkingSignature: "sig" }, text("done")],
			FACTORY_CLAUDE_TURN,
		);
		const context = ctx([user([text("think")]), claudeTurn, look(FRESH, 2)]);
		await expectFreshSent(gemini, context);
		// Factory Claude replays its own thinking, which leaves the image no room.
		expect(imageData(clampProviderContextImageBytes(context, FACTORY_CLAUDE))).toEqual([]);
	});

	it("sends Factory images when live tools carry large runtime state outside their declarations", async () => {
		const fresh = "C".repeat(100_000);
		const tool = (name: string, state: Record<string, unknown>): Tool =>
			Object.assign({ name, description: name, parameters: { type: "object", properties: {} } } as Tool, state);
		const context = ctx([look(fresh)], {
			tools: [tool("bash", { session: { history: "S".repeat(FACTORY_LIMIT) } })],
			inactiveTools: [tool("withdrawn", { runner: { history: "R".repeat(FACTORY_LIMIT) } })],
		});
		expect(imageData(clampProviderContextImageBytes(context, factoryModel("claude-haiku-5-5")))).toEqual([fresh]);
		await expectFreshSent(FACTORY_GPT, context, fresh);
	});

	it("charges a Factory Gemini turn kept for native replay at the native content it sends", async () => {
		const argon = factoryModel("gemini-4-argon");
		// An unsigned thought: the rebuilt turn drops it, the native content Argon replays keeps it.
		const thought = { role: "model", parts: [{ text: "t".repeat(1_200_000), thought: true }, { text: "done" }] };
		const fetch = async () => sse({ candidates: [{ content: thought, finishReason: "STOP" }] });
		const ask = user([text("think")]);
		const turn = await streamFactoryDroid(argon, ctx([ask]), {
			apiKey: FACTORY_API_KEY,
			fetch: fetch as unknown as typeof globalThis.fetch,
		}).result();
		expect(turn.providerPayload?.type).toBe("geminiNativeContent");
		await expectFreshDropped(argon, ctx([ask, turn, look(FRESH, 2)]));
	});

	it("charges inactive tool definitions only on the Anthropic wire that re-declares them", () => {
		const withdrawn = { name: "mcp_withdrawn", description: "d".repeat(1_200_000) };
		const context = ctx([look(FRESH)], {
			inactiveTools: [{ ...withdrawn, parameters: { type: "object", properties: {} } as Tool["parameters"] }],
		});
		expect(clampProviderContextImageBytes(context, FACTORY_GPT)).toBe(context);
		expect(imageData(clampProviderContextImageBytes(context, FACTORY_CLAUDE))).toEqual([]);
	});

	it("evicts more computer screenshots when the text the evicted ones send crowds the rest", async () => {
		// Each result's 20 KB of text stays unsent while the route sends its metadata screenshot; evicted, the result
		// goes out as a note with up to 16,000 characters of that text.
		const turns = seq(200, i => {
			const [call, result] = computerTurn(i, "A".repeat(20_000), []);
			return [call, { ...result, content: [text(`result-${i}${"z".repeat(20_000)}`)] } as ToolResultMessage];
		}).flat();
		const context = ctx([user([text("x".repeat(1_000_000))]), ...turns]);
		const body = await factoryRequestBody(FACTORY_GPT, clampProviderContextImageBytes(context, FACTORY_GPT));
		expect(Buffer.byteLength(body)).toBeLessThan(FACTORY_LIMIT);
		// The newest screenshots stay.
		expect(body).toContain(`"[Previous computer result; call_id=call_199]`);
		// The oldest went; each note opens with the omission, so cutting its long text keeps it.
		expect(body).toContain(`call_id=call_0]: ${omitted()}`);
	});

	it("keeps five 1 MB computer screenshots on Factory's Responses route under the body limit", async () => {
		// An OpenAI computer-use transcript continued on a Factory GPT model, which has no native computer use: the
		// Responses wire sends each result's metadata screenshot (in an assistant note), not its content image.
		const screenshot = "A".repeat(1_000_000);
		const context = ctx([user("use the computer"), ...seq(5, i => computerTurn(i, screenshot)).flat()]);
		const clamped = clampProviderContextImageBytes(clampProviderContextImages(context, FACTORY_GPT), FACTORY_GPT);
		expect(imageData(clamped)).toHaveLength(3);

		const body = await factoryRequestBody(FACTORY_GPT, clamped);
		expect(Buffer.byteLength(body)).toBeLessThan(FACTORY_LIMIT);
		expect(body.split(screenshot)).toHaveLength(4);
		// The two evicted results still report their text.
		expect(body).toContain("result-0");
		expect(body).toContain("result-1");
		const request: unknown = JSON.parse(body);
		if (!isRecord(request) || !Array.isArray(request.input)) throw new Error("Responses request without input");
		const input = request.input.filter(isRecord);
		const calls = new Set(input.filter(item => item.type === "function_call").map(item => item.call_id));
		// An evicted screenshot's result is not left as an output with no call to pair with.
		expect(input.filter(item => item.type === "function_call_output" && !calls.has(item.call_id))).toEqual([]);

		// Screenshots only the metadata holds inline are evicted the same way.
		const metadataOnly = ctx([user("use the computer"), ...seq(5, i => computerTurn(i, screenshot, [])).flat()]);
		const metadataBody = await factoryRequestBody(
			FACTORY_GPT,
			clampProviderContextImageBytes(metadataOnly, FACTORY_GPT),
		);
		expect(Buffer.byteLength(metadataBody)).toBeLessThan(FACTORY_LIMIT);
		expect(metadataBody.split(screenshot)).toHaveLength(4);
	});

	it.each([
		["once", "A".repeat(1_000_000)],
		["its metadata screenshot when that copy is larger than its content image", "p".repeat(1_000)],
	] as const)("charges a computer screenshot %s when reserving room for a fresh Factory image", async (_l, shown) => {
		const screenshot = "A".repeat(1_000_000);
		const fresh = "C".repeat(3_600_000);
		const clamped = clampProviderContextImageBytes(
			ctx([...computerTurn(0, screenshot, [image(shown)]), look(fresh, 3)]),
			FACTORY_GPT,
		);
		expect(imageData(clamped)).toEqual([fresh]);
		const body = await factoryRequestBody(FACTORY_GPT, clamped);
		expect(Buffer.byteLength(body)).toBeLessThan(FACTORY_LIMIT);
		expect(body).toContain(fresh);
		expect(body).not.toContain(screenshot);
	});

	it("does not charge computer metadata screenshots on a route that sends only content", () => {
		// Factory Claude takes the Messages wire, which sends a tool result's content and never its metadata.
		const thumbnail = "p".repeat(1_000);
		const context = ctx(seq(4, i => computerTurn(i, "A".repeat(1_000_000), [image(thumbnail)])).flat());
		expect(imageData(clampProviderContextImageBytes(context, FACTORY_CLAUDE))).toEqual(Array(4).fill(thumbnail));
	});

	it("keeps a computer screenshot that fits Anthropic's inline budget exactly", () => {
		const screenshot = "A".repeat(1_000_000);
		const fresh = "C".repeat(119_000_000);
		const context = ctx([...computerTurn(0, screenshot), look(fresh, 3)]);
		expect(imageData(clampProviderContextImageBytes(context, ANTHROPIC_MODEL))).toEqual([screenshot, fresh]);
	});

	it("keeps a small computer screenshot on Factory's Responses route beside a large unsent content image", async () => {
		// The Responses wire sends the 1 KB metadata screenshot; the 4 MB content image never travels, so this request
		// carries about 1 MB of images, and the fresh image after it leaves no room to protect a 4 MB charge.
		const screenshot = "A".repeat(1_000);
		const fresh = "C".repeat(1_000_000);
		const context = ctx([
			user("use the computer"),
			...computerTurn(0, screenshot, [image("B".repeat(4_000_000))]),
			look(fresh, 3),
		]);
		const body = await factoryRequestBody(FACTORY_GPT, clampProviderContextImageBytes(context, FACTORY_GPT));
		expect(body).toContain(`data:image/png;base64,${screenshot}`);
		expect(body).toContain(fresh);
		expect(Buffer.byteLength(body)).toBeLessThan(1_100_000);
	});

	it("leaves a computer result's unsent text out of the room reserved on Factory's Responses route", async () => {
		// A result whose content became 1 MB of text: the Responses wire sends only its 2 MB metadata screenshot, so the
		// screenshot and a fresh 2 MB image fit the route together.
		const screenshot = "A".repeat(2_000_000);
		const fresh = "C".repeat(2_000_000);
		const [call, result] = computerTurn(0, screenshot, []);
		const textResult = { ...result, content: [text("x".repeat(1_000_000))] } as ToolResultMessage;
		const context = ctx([call, textResult, look(fresh, 3)]);
		const body = await factoryRequestBody(FACTORY_GPT, clampProviderContextImageBytes(context, FACTORY_GPT));
		expect(body).toContain(screenshot);
		expect(body).toContain(fresh);
		expect(Buffer.byteLength(body)).toBeLessThan(FACTORY_LIMIT);
	});

	it("counts a computer result as its one sent screenshot on Factory's Responses route", async () => {
		// Six content thumbnails exceed Factory's five-image count, but the Responses wire sends only the screenshot.
		const screenshot = "A".repeat(1_000);
		const thumbnails = seq(6, () => image("p".repeat(100)));
		const context = ctx([user("use the computer"), ...computerTurn(0, screenshot, thumbnails)]);
		const body = await factoryRequestBody(FACTORY_GPT, clampProviderContextImages(context, FACTORY_GPT));
		expect(body).toContain(`data:image/png;base64,${screenshot}`);
		expect(body).not.toContain("p".repeat(100));
	});

	it("keeps a fresh Factory image that alone fits the route, evicting older ones instead", () => {
		const older = "B".repeat(500_000);
		const fresh = "C".repeat(3_800_000);
		const context = ctx([
			user([text("first"), image(older)]),
			user([text("second"), image(older)], 1),
			look(fresh, 2),
		]);
		const clamped = clampProviderContextImageBytes(context, FACTORY_CLAUDE);
		expect(imageData(clamped)).toEqual([fresh]);
		expect(clamped.messages[2]).toBe(context.messages[2]);
		expect(textData(clamped)).toEqual(["first", omitted(), "second", omitted(), "look at this"]);
		expect(JSON.stringify(clamped).length).toBeLessThan(FACTORY_LIMIT);
		// An image too large for the route on its own is still dropped.
		const oversized = ctx([user([text("huge"), image("D".repeat(4_600_000))])]);
		expect(imageData(clampProviderContextImageBytes(oversized, FACTORY_CLAUDE))).toEqual([]);
		// The newest tool result's image goes too when it and the fresh image do not fit together.
		const afterTool = ctx([toolResult(0, [text("shot"), image("B".repeat(1_000_000))]), look(fresh)]);
		const clampedAfterTool = clampProviderContextImageBytes(afterTool, FACTORY_CLAUDE);
		expect(imageData(clampedAfterTool)).toEqual([fresh]);
		expect(textData(clampedAfterTool)).toEqual(["shot", omitted(), "look at this"]);
	});

	const nativeImage = "G".repeat(2_000_000);
	it.each<[string, Message]>([
		["assistant images no request replays", assistant([text("generated"), image(nativeImage)], FACTORY_CLAUDE_TURN)],
		[
			"UI-only tool-result details",
			toolResult(0, [text("done")], { toolName: "eval", details: { log: "d".repeat(800_000) } }),
		],
		[
			"another provider's native assistant payload",
			assistant([text("generated")], {
				...OPENAI_TURN,
				providerPayload: history("openai", { type: "image_generation_call", result: nativeImage }),
			}),
		],
		[
			"another provider's payload on a compaction summary",
			{
				...user([text("summary")]),
				providerPayload: history("openai-codex", { type: "input_image", image_url: nativeImage }),
			},
		],
	])("keeps a fresh Factory Claude image beside %s, which the route never sends", (_label, prefix) => {
		const context = ctx([prefix, look("C".repeat(3_800_000))]);
		expect(clampProviderContextImageBytes(context, FACTORY_CLAUDE)).toEqual(context);
	});

	it.each<[string, Message[], number]>([
		["text leaves it no room", [user([text("x".repeat(800_000))])], 3_800_000],
		["text is reserved in UTF-8 bytes, not characters", [user([text("界".repeat(300_000))])], 3_800_000],
		["the request envelope added after the clamp leaves it no room", [], FACTORY_LIMIT - 10_000],
	])("drops a fresh Factory Claude image when %s", (_label, prefix, size) => {
		const clamped = clampProviderContextImageBytes(ctx([...prefix, look("C".repeat(size))]), FACTORY_CLAUDE);
		expect(imageData(clamped)).toEqual([]);
		expect(JSON.stringify(clamped).length).toBeLessThan(FACTORY_LIMIT);
	});

	it("keeps older external references while removing later inline bytes, but still counts references", () => {
		const reference = { ...image(""), url: "https://example.com/old.png" };
		const oversized = image("A".repeat(ANTHROPIC_BODY_LIMIT + 1));
		const context = ctx([user([text("old"), reference]), user([text("new"), oversized], 1)]);
		const clamped = clampProviderContextImageBytes(context, ANTHROPIC_MODEL);
		expect(clamped.messages[0]).toBe(context.messages[0]);
		expect(textData(clamped)).toEqual(["old", "new", omitted()]);
		expect(imageData(clamped)).toEqual([""]);
		expect(imageData(context)).toEqual(["", oversized.data]);

		const references = ctx(
			seq(11, i => user([text(`ref-${i}`), { ...reference, url: `https://x.example/${i}.png` }], i)),
		);
		const countClamped = clampProviderContextImages(references, UMANS_MODEL);
		expect(imageData(countClamped)).toHaveLength(9);
		expect(textData(countClamped)).toEqual(["ref-0", omitted(), "ref-1", omitted(), ...seq(9, i => `ref-${i + 2}`)]);
	});

	const half = image(HALF_ANTHROPIC_IMAGE_BUDGET);
	const overAnthropicBudget = ctx([user([half, half, image("AAAA")])]);
	it.each<[string, Context, Model]>([
		[
			"URL or Anthropic file references",
			ctx([
				user([
					{ ...half, url: "https://example.com/picture.png" },
					{ ...half, providerFile: { provider: "anthropic", id: "file_123" } },
					{ ...half, providerFile: { provider: "anthropic", id: "file_456" } },
				]),
			]),
			ANTHROPIC_MODEL,
		],
		[
			"assistant output images",
			ctx([assistant([half, half]), user([text("look"), image("AAAA")], 1)]),
			ANTHROPIC_MODEL,
		],
		["another provider", overAnthropicBudget, UMANS_MODEL],
		["an Anthropic proxy", overAnthropicBudget, ANTHROPIC_PROXY_MODEL],
		["another API", overAnthropicBudget, { ...ANTHROPIC_MODEL, api: "openai-responses" }],
		["a text-only model", overAnthropicBudget, { ...ANTHROPIC_MODEL, input: ["text"] }],
		["a custom Factory gateway", ctx(shots(10, factoryShot)), factoryDroidModel("https://gw.example/api")],
	])("charges no inline image bytes for %s", (_label, context, model) => {
		expect(clampProviderContextImageBytes(context, model)).toBe(context);
	});

	const frame = (fill: string) => image(fill.repeat(1_600_000));
	it.each([
		["ANTHROPIC_BASE_URL", { ANTHROPIC_BASE_URL: "https://anthropic-proxy.example/v1" }],
		[
			"Foundry's FOUNDRY_BASE_URL",
			{ CLAUDE_CODE_USE_FOUNDRY: "1", FOUNDRY_BASE_URL: "https://foundry-proxy.example" },
		],
	] as const)("does not apply Anthropic's byte policy to an official model rerouted by %s", (_, reroute) => {
		const context = ctx([
			{ ...user([text("summary"), frame("A"), frame("B"), frame("C")]), historyRewriteAt: 1 },
			user([image(HALF_ANTHROPIC_IMAGE_BUDGET), image(HALF_ANTHROPIC_IMAGE_BUDGET)], 1),
		]);
		const keys = ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_FOUNDRY", "FOUNDRY_BASE_URL"] as const;
		const previous = keys.map(key => [key, Bun.env[key]] as const);
		try {
			for (const key of keys) delete Bun.env[key];
			expect(clampProviderContextImageBytes(context, ANTHROPIC_MODEL)).not.toBe(context);
			expect(capArchiveFrameBytes(context, ANTHROPIC_MODEL)).toBe(context);
			Object.assign(Bun.env, reroute);
			expect(clampProviderContextImageBytes(context, ANTHROPIC_MODEL)).toBe(context);
			// The proxy's 3 MB frame budget keeps only the newest frame.
			expect(imageData(capArchiveFrameBytes(context, ANTHROPIC_MODEL))).toEqual([
				"C".repeat(1_600_000),
				HALF_ANTHROPIC_IMAGE_BUDGET,
				HALF_ANTHROPIC_IMAGE_BUDGET,
			]);
		} finally {
			for (const [key, value] of previous) restoreEnvValue(key, value);
		}
	});

	it("caps summary archive frames at the request model's frame budget and leaves other images alone", () => {
		const context = ctx([
			{ ...user([text("summary"), frame("A"), frame("B"), frame("C"), text("tail")], 1), historyRewriteAt: 1 },
			user([text("screenshot"), frame("D")], 2),
		]);
		const capped = capArchiveFrameBytes(context, ANTHROPIC_PROXY_MODEL);
		expect(imageData(capped).map(data => data[0])).toEqual(["C", "D"]);
		const summary = capped.messages[0]?.content;
		expect(Array.isArray(summary) && summary.map(block => block.type)).toEqual(["text", "text", "image", "text"]);
		expect(textData(capped)).toContainEqual(expect.stringContaining("2 archived image frames could not be included"));
		expect(capArchiveFrameBytes(context, ANTHROPIC_MODEL)).toBe(context);
	});

	it("keeps antigravity-cli live conversation resumable when provider image-count clamping drops older screenshots", () => {
		const agyModel = testModel(
			"antigravity-acp",
			"antigravity-cli",
			"gemini-4-neon",
			"https://antigravity.google",
			1_000_000,
		);
		const messages: Message[] = [user([text("debug ui")], 0)];
		for (let i = 0; i < 5; i++) {
			const id = `agy_${i}`;
			messages.push(
				assistant([{ type: "toolCall", id, name: "read", arguments: { path: `shot-${i}.png` } }], {
					stopReason: "toolUse",
				}),
				toolResult(i + 1, [text(`Read shot-${i}.png`), image(`PNG_${i}`)], { toolCallId: id, toolName: "read" }),
			);
		}
		messages.push(
			assistant([{ type: "toolCall", id: "agy_5", name: "read", arguments: { path: "shot-5.png" } }], {
				stopReason: "toolUse",
			}),
		);
		const ledger = { entries: ledgerEntries(messages), pendingToolCallId: "agy_5" };
		const sixth = toolResult(6, [text("Read shot-5.png"), image("PNG_5")], { toolCallId: "agy_5", toolName: "read" });

		const clamped = clampProviderContextImages(ctx([...messages, sixth]), agyModel);
		expect(imageData(clamped)).toEqual(["PNG_1", "PNG_2", "PNG_3", "PNG_4", "PNG_5"]);
		expect(planTurn(clamped.messages, ledger)).toEqual({
			kind: "resume",
			toolResult: sixth,
			input: [],
		});
	});
});
