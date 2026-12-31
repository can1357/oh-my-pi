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
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import { emptyUsage } from "@oh-my-pi/pi-ai/images/shared";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { ledgerEntries, planTurn } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { DEVIN_DEFAULT_BASE_URL } from "@oh-my-pi/pi-catalog/wire/devin";
import { decorateContextImages } from "@oh-my-pi/pi-coding-agent/blob-broker/context-images";
import {
	capArchiveFrameBytes,
	clampProviderContextImageBytes,
	markTextFrames,
	clampProviderContextImages,
} from "@oh-my-pi/pi-coding-agent/session/provider-image-budget";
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
/** `model` behind an extension's own api that sends the requests `model`'s built-in api would. */
const relayed = (model: Model) =>
	buildModel({ ...toModelSpec(model), api: "acme-relay-api", wireApi: model.api } as ModelSpec<Api>);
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
const ANTHROPIC_RELAY_MODEL = relayed(ANTHROPIC_MODEL);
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
const devinModel = (id: string, baseUrl = DEVIN_DEFAULT_BASE_URL) =>
	testModel("devin-agent", "devin", id, baseUrl, 1_000_000);
const DEVIN_GEMINI_MODEL = devinModel("gemini-4-carbon");
const DEVIN_GATEWAY_GEMINI_MODEL = devinModel("gemini-4-carbon", "https://devin-gateway.example.com");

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
const OPENAI_TURN: Partial<AssistantMessage> = { api: "openai-responses", provider: "openai", model: "gpt-5.2" };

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
		["Stencil Cloud", getBundledModel("stencil", "anthropic/claude-opus-5-5"), 90],
		["a DeepSeek proxy", rebase(DEEPSEEK_MODEL, "https://deepseek-proxy.example/v1"), 5],
		["the official MiniMax API", MINIMAX_M4_MODEL, 200],
		["MiniMax China via api.minimax.cn", rebase(MINIMAX_CN_M4_MODEL, "https://api.minimax.cn/anthropic"), 200],
		["a MiniMax proxy", rebase(MINIMAX_M4_MODEL, "https://minimax-proxy.example/anthropic"), 5],
		["Gemini 4 Carbon on Devin", DEVIN_GEMINI_MODEL, 72],
		["Gemini 4 Hydrogen on Devin", devinModel("gemini-4-hydrogen"), 80],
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
	it("drops the oldest images over Google AI Ultra's inline-image budget for a custom api that sends Interactions", () => {
		const fiftyMegabytes = "A".repeat(50_000_000);
		const context = ctx(seq(3, i => user([text(`image-${i}`), image(fiftyMegabytes)], i)));
		const relay = relayed(GOOGLE_AI_ULTRA_MODEL);
		expect(imageData(clampProviderContextImageBytes(context, relay))).toEqual([fiftyMegabytes, fiftyMegabytes]);

		const proxied = rebase(relay, "https://ultra-proxy.example/v1beta");
		expect(clampProviderContextImageBytes(context, proxied)).toBe(context);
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
	it("drops the oldest images over Anthropic's inline-image budget for a custom api that sends Anthropic Messages", () => {
		const fiftyMegabytes = "A".repeat(50_000_000);
		const context = ctx(seq(3, i => user([text(`image-${i}`), image(fiftyMegabytes)], i)));
		expect(imageData(clampProviderContextImageBytes(context, ANTHROPIC_RELAY_MODEL))).toEqual([
			fiftyMegabytes,
			fiftyMegabytes,
		]);

		const proxied = rebase(ANTHROPIC_RELAY_MODEL, "https://anthropic-proxy.example.com");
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

	describe("with eviction memory", () => {
		// 13 images over UMANS's cap of 10 drop the oldest 2-image steps: images 0-3.
		const images = (indices: number[]) => ctx(indices.map(i => user([text(`text-${i}`), image(`image-${i}`)], i)));
		const all = seq(13, i => i);
		const kept = seq(9, i => `image-${i + 4}`);

		it("never brings an evicted image back when a request carries fewer images", () => {
			const evicted = new Set<string>();
			expect(imageData(clampProviderContextImages(images(all), UMANS_MODEL, undefined, evicted))).toEqual(kept);
			// Image 0's result was pruned: the stateless clamp drops two steps of the rest and restores image 3.
			const pruned = images(all.slice(1));
			expect(imageData(clampProviderContextImages(pruned, UMANS_MODEL))).toEqual(seq(10, i => `image-${i + 3}`));
			const clamped = clampProviderContextImages(pruned, UMANS_MODEL, undefined, evicted);
			expect(imageData(clamped)).toEqual(kept);
			expect(textData(clamped)).toEqual(
				seq(12, i => (i < 3 ? [`text-${i + 1}`, omitted()] : [`text-${i + 1}`])).flat(),
			);
		});

		it("keys images by content, so a message rebuilt between the clamps keeps its other images", () => {
			const evicted = new Set<string>();
			// 601 images over DeepSeek's 600: exactly the oldest, image `a` of the first message, goes.
			const context = ctx([
				user([text("first"), image("a"), image("b")], 0),
				...seq(599, i => user([image(`image-${i}`)], i + 1)),
			]);
			const counted = clampProviderContextImages(context, DEEPSEEK_MODEL, 0, evicted);
			expect(counted.messages[0].content).toEqual([text("first"), image("b"), text(omitted())]);
			// A transform between the clamps (resize, decoration) rebuilds messages and their blocks; `b` now sits where
			// `a` did, and the byte clamp must still keep it.
			const rebuilt = ctx(
				counted.messages.map(message =>
					Array.isArray(message.content)
						? { ...message, content: message.content.map(part => ({ ...part })) }
						: message,
				) as Message[],
			);
			const bytes = clampProviderContextImageBytes(rebuilt, DEEPSEEK_MODEL, 0, evicted);
			expect(bytes.messages[0].content).toEqual([text("first"), image("b"), text(omitted())]);
		});

		it("keeps the sent prefix on a text-only turn after a result lost images in several batches", () => {
			const model = { ...ANTHROPIC_MODEL, imageCountBudget: 5 };
			const evicted = new Set<string>();
			const turns: Message[] = [];
			const send = (images: number) => {
				const turn = turns.length;
				turns.push(user([text(`turn ${turn}`), ...seq(images, i => image(`${turn}:${i}`))], turn));
				return clampProviderContextImages(ctx([...turns]), model, undefined, evicted).messages;
			};
			send(3);
			send(3);
			const before = send(2);
			expect(before[0].content).toEqual([text("turn 0"), text(omitted(3))]);
			expect(send(0).slice(0, before.length)).toEqual(before);
		});

		it("drops the conversation's images before frames that replaced text", () => {
			const claude = testModel(
				"anthropic-messages",
				"nanogpt",
				"claude-opus-5-5",
				"https://nano-gpt.com/api/v1",
				200_000,
			);
			const frame = image("f".repeat(1_300_000));
			markTextFrames([frame]);
			const shots = ["a", "b", "c"].map(name => image(name.repeat(1_300_000)));
			// 5.2 MB over the 4.5 MB nano-gpt.com takes, less the envelope: one screenshot goes.
			const context = ctx([user([text("result"), frame], 0), ...shots.map((shot, i) => user([shot], i + 1))]);
			expect(imageData(clampProviderContextImageBytes(context, claude, 0))).toEqual(
				[frame, ...shots.slice(1)].map(part => part.data),
			);
		});

		it("resends the same bytes after both clamps dropped images of one message", () => {
			const model = { ...ANTHROPIC_MODEL, imageCountBudget: 5 };
			const evicted = new Set<string>();
			const large = (name: string) => image(name + "A".repeat(29_000_000));
			const context = ctx([
				user([text("first"), ...["a", "b", "c", "d"].map(large)], 0),
				user([large("e")], 1),
				user([large("f")], 2),
			]);
			const send = () =>
				clampProviderContextImageBytes(clampProviderContextImages(context, model, 0, evicted), model, 0, evicted)
					.messages;
			const first = send();
			expect(first[0].content).toEqual([text("first"), large("c"), large("d"), text(omitted(2))]);
			expect(send()).toEqual(first);
		});

		it("keeps a byte-evicted image evicted when the context shrinks", () => {
			const evicted = new Set<string>();
			const fourteenMegabytes = "A".repeat(14_000_000);
			const context = ctx(seq(3, i => user([text(`image-${i}`), image(fourteenMegabytes)], i)));
			const clamped = clampProviderContextImageBytes(context, DEEPSEEK_MODEL, undefined, evicted);
			expect(textData(clamped)).toEqual(["image-0", omitted(), "image-1", "image-2"]);
			// Without the newest image the rest fit, and the stateless clamp resends image 0.
			const shrunk = ctx(context.messages.slice(0, 2));
			expect(clampProviderContextImageBytes(shrunk, DEEPSEEK_MODEL)).toBe(shrunk);
			const sticky = clampProviderContextImageBytes(shrunk, DEEPSEEK_MODEL, undefined, evicted);
			expect(imageData(sticky)).toEqual([fourteenMegabytes]);
			expect(textData(sticky)).toEqual(["image-0", omitted(), "image-1"]);
		});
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
		const context = ctx([build("A".repeat(ANTHROPIC_BODY_LIMIT + 1))]);
		const clamped = clampProviderContextImageBytes(context, ANTHROPIC_MODEL);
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

	it.each([
		// Devin refuses a request over 32 MiB.
		["Devin's 60 resized screenshots", DEVIN_GEMINI_MODEL, 60, RESIZED, 33_554_432, 5],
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

	it("keeps a computer screenshot that fits Anthropic's inline budget exactly", () => {
		const screenshot = "A".repeat(1_000_000);
		const fresh = "C".repeat(119_000_000);
		const context = ctx([...computerTurn(0, screenshot), look(fresh, 3)]);
		expect(imageData(clampProviderContextImageBytes(context, ANTHROPIC_MODEL))).toEqual([screenshot, fresh]);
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
		[
			"Anthropic file references on a custom api that sends Anthropic Messages",
			ctx([user([{ ...half, providerFile: { provider: "anthropic", id: "file_123" } }])]),
			{ ...DEVIN_GEMINI_MODEL, wireApi: "anthropic-messages" },
		],
		["another provider", overAnthropicBudget, UMANS_MODEL],
		["an Anthropic proxy", overAnthropicBudget, ANTHROPIC_PROXY_MODEL],
		["another API", overAnthropicBudget, { ...ANTHROPIC_MODEL, api: "openai-responses" }],
		["a text-only model", overAnthropicBudget, { ...ANTHROPIC_MODEL, input: ["text"] }],
	])("charges no inline image bytes for %s", (_label, context, model) => {
		expect(clampProviderContextImageBytes(context, model)).toBe(context);
	});

	// Devin's 32 MB body limit beside two images that fit its 24 MB image budget.
	const RELAYED_RESPONSES = { ...DEVIN_GEMINI_MODEL, wireApi: "openai-responses" as const };
	const twoLooks = (...before: Message[]) =>
		ctx([...before, look("A".repeat(10_000_000), 2), look("B".repeat(8_000_000), 3)]);

	it("measures tool-call arguments as the JSON strings a custom api that sends Responses puts on the wire", () => {
		// 8 MB of quotes as an object, 16 MB once the arguments are a JSON string escaped again.
		const call = {
			type: "toolCall" as const,
			id: "call-q",
			name: "read",
			arguments: { quotes: '"'.repeat(4_000_000) },
		};
		const context = twoLooks(user([text("go")]), assistant([call]));
		expect(imageData(clampProviderContextImageBytes(context, DEVIN_GEMINI_MODEL))).toHaveLength(2);
		expect(imageData(clampProviderContextImageBytes(context, RELAYED_RESPONSES))).toEqual(["B".repeat(8_000_000)]);
	});

	it("charges the Responses history of a custom api's own turn, recorded under its own api", () => {
		const history = {
			type: "openaiResponsesHistory" as const,
			items: [
				{ type: "message", role: "assistant", content: [{ type: "output_text", text: "x".repeat(16_000_000) }] },
			],
		};
		const turn = (api: Api) =>
			assistant([text("done")], { api, provider: "devin", model: "gemini-4-carbon", providerPayload: history });
		// Its own turn replays the payload; one recorded under the wire api is another model's and replays none.
		expect(imageData(clampProviderContextImageBytes(twoLooks(turn("devin-agent")), RELAYED_RESPONSES))).toEqual([
			"B".repeat(8_000_000),
		]);
		expect(
			imageData(clampProviderContextImageBytes(twoLooks(turn("openai-responses")), RELAYED_RESPONSES)),
		).toHaveLength(2);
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
			const models = [ANTHROPIC_MODEL, ANTHROPIC_RELAY_MODEL];
			for (const model of models) {
				expect(clampProviderContextImageBytes(context, model)).not.toBe(context);
				expect(capArchiveFrameBytes(context, model)).toBe(context);
			}
			Object.assign(Bun.env, reroute);
			for (const model of models) {
				expect(clampProviderContextImageBytes(context, model)).toBe(context);
				// The proxy's 3 MB frame budget keeps only the newest frame.
				expect(imageData(capArchiveFrameBytes(context, model))).toEqual([
					"C".repeat(1_600_000),
					HALF_ANTHROPIC_IMAGE_BUDGET,
					HALF_ANTHROPIC_IMAGE_BUDGET,
				]);
			}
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
