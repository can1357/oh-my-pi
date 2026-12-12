import { describe, expect, it } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AudioContent, Context, ImageContent, Model } from "@oh-my-pi/pi-ai";
import { reachesBudgetedHost } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveInlineImageByteBudget } from "@oh-my-pi/pi-catalog/compat/request-size";
import { ImageUrlService } from "@oh-my-pi/pi-coding-agent/blob-broker/service";
import {
	isProviderFileError,
	selectGeminiOverflowBlocks,
	uploadedMediaExceedsInline,
} from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { wrapStreamFnWithBlobUrlFallback } from "@oh-my-pi/pi-coding-agent/blob-broker/stream-fallback";
import { inlineMediaBudgetForModel } from "@oh-my-pi/pi-coding-agent/utils/video";

const model: Model = buildModel({
	id: "gpt-4.1",
	name: "GPT 4.1",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
});

function message(
	text: string,
	stopReason: "stop" | "error" = "stop",
	errorOptions?: { errorMessage?: string; errorStatus?: number },
): AssistantMessage {
	return {
		...createAssistantMessage(text),
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason,
		...(stopReason === "error"
			? {
					errorMessage: errorOptions?.errorMessage ?? "image rejected",
					...(errorOptions?.errorStatus !== undefined ? { errorStatus: errorOptions.errorStatus } : {}),
				}
			: {}),
	};
}

function imageContext(channel: "native" | "url" | "inline"): Context {
	return {
		messages: [
			{
				role: "user",
				content: [
					{
						type: "image",
						data: "aW1hZ2U=",
						mimeType: "image/png",
						...(channel !== "inline" ? { url: "https://images.test/blob" } : {}),
						...(channel === "native" ? { providerFile: { provider: "openai" as const, id: "file_bad" } } : {}),
					},
				],
				timestamp: 0,
			},
		],
	};
}

function channelOf(context: Context): "native" | "url" | "inline" {
	const first = context.messages[0];
	if (!first || !Array.isArray(first.content)) throw new Error("missing image message");
	const image = first.content.find(part => part.type === "image");
	if (image?.type !== "image") throw new Error("missing image");
	if (image.providerFile) return "native";
	return image.url ? "url" : "inline";
}

class FakeFallbackService extends ImageUrlService {
	readonly fallbacks: string[] = [];

	constructor() {
		super("/tmp/provider-fallback-test", [], { daemon: false });
	}

	override async fallbackContext(context: Context, _model: Model): Promise<Context> {
		const channel = channelOf(context);
		this.fallbacks.push(channel);
		if (channel === "native") return imageContext("url");
		return imageContext("inline");
	}
}

function scriptedStream(
	kind: "error" | "success" | "content-error",
	errorOptions?: { errorMessage?: string; errorStatus?: number },
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		stream.push({ type: "start", partial: message("") });
		if (kind === "success") {
			stream.push({ type: "done", reason: "stop", message: message("ok") });
			return;
		}
		if (kind === "content-error") {
			stream.push({ type: "text_start", contentIndex: 0, partial: message("") });
			stream.push({ type: "text_delta", contentIndex: 0, delta: "partial", partial: message("partial") });
		}
		stream.push({ type: "error", reason: "error", error: message("", "error", errorOptions) });
	});
	return stream;
}

async function eventTypes(stream: AssistantMessageEventStream): Promise<string[]> {
	const events: string[] = [];
	for await (const event of stream) events.push(event.type);
	return events;
}

describe("provider-file stream fallback", () => {
	it.each([
		["inline", ["native", "url", "inline"], ["start", "done"]],
		["url", ["native", "url"], ["start", "done"]],
		["partial output", ["native"], ["start", "text_start", "text_delta", "error"]],
	] as const)("retries only until %s", async (stopAt, expected, events) => {
		const calls: string[] = [];
		const base: StreamFn = (_model, context) => {
			const channel = channelOf(context);
			calls.push(channel);
			return scriptedStream(
				stopAt === "partial output" ? "content-error" : channel === stopAt ? "success" : "error",
			);
		};
		const service = new FakeFallbackService();
		const wrapped = wrapStreamFnWithBlobUrlFallback(base, () => service);
		expect(await eventTypes(await wrapped(model, imageContext("native")))).toEqual([...events]);
		expect(calls).toEqual([...expected]);
		expect(service.fallbacks).toEqual(expected.slice(0, -1));
	});

	it("limits restored inline screenshot bytes before retrying a failed URL request", async () => {
		const anthropicModel = buildModel({
			id: "claude-sonnet-4-5",
			name: "Claude Sonnet",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 4096,
		});
		// Sized from the budget the clamp reads for this model, so a change to the catalog value moves the case with
		// it: the budget holds at most `withinBudget` screenshots, and the context carries 16 more.
		const byteBudget = resolveInlineImageByteBudget(anthropicModel, reachesBudgetedHost(anthropicModel));
		if (byteBudget === undefined) throw new Error(`${anthropicModel.id} has no inline image byte budget`);
		const screenshot = "A".repeat(Math.floor(byteBudget / 224));
		const withinBudget = Math.floor(byteBudget / screenshot.length);
		const ids = Array.from({ length: withinBudget + 16 }, (_, index) => `call-${index}`);
		const context: Context = {
			messages: ids.map((toolCallId, index) => ({
				role: "toolResult",
				toolCallId,
				toolName: "screenshot",
				content: [{ type: "image", data: screenshot, mimeType: "image/png", url: "https://images.test/blob" }],
				isError: false,
				timestamp: index,
			})),
		};
		const attempts: Context[] = [];
		const base: StreamFn = (_model, attempt) => {
			attempts.push(attempt);
			return scriptedStream(attempts.length === 1 ? "error" : "success");
		};
		const service = new ImageUrlService("/tmp/provider-fallback-test", [], { daemon: false });
		const wrapped = wrapStreamFnWithBlobUrlFallback(base, () => service);

		expect(await eventTypes(await wrapped(anthropicModel, context))).toEqual(["start", "done"]);
		expect(attempts).toHaveLength(2);
		const retried = attempts[1];
		// The retry drops the oldest screenshots until the rest fit; the host's body limit may drop a few more.
		const kept =
			retried?.messages.flatMap(message =>
				message.role === "toolResult" && message.content[0]?.type === "image" ? [message.toolCallId] : [],
			) ?? [];
		expect(kept.length).toBeGreaterThan(0);
		expect(kept.length).toBeLessThanOrEqual(withinBudget);
		expect(kept).toEqual(ids.slice(ids.length - kept.length));
	});

	it("surfaces transient provider errors instead of falling back, while rejected file references fall back", async () => {
		const transientCalls: string[] = [];
		const transientService = new FakeFallbackService();
		const transientWrapped = wrapStreamFnWithBlobUrlFallback(
			((_model: Model, context: Context) => {
				transientCalls.push(channelOf(context));
				return scriptedStream("error", { errorStatus: 429, errorMessage: "429 Too Many Requests: rate limit" });
			}) as StreamFn,
			() => transientService,
		);
		expect(await eventTypes(await transientWrapped(model, imageContext("native")))).toEqual(["start", "error"]);
		expect(transientCalls).toEqual(["native"]);
		expect(transientService.fallbacks).toEqual([]);

		const rejectedCalls: string[] = [];
		const rejectedService = new FakeFallbackService();
		const rejectedWrapped = wrapStreamFnWithBlobUrlFallback(
			((_model: Model, context: Context) => {
				const channel = channelOf(context);
				rejectedCalls.push(channel);
				return channel === "native"
					? scriptedStream("error", { errorStatus: 400, errorMessage: "400 Invalid file reference: file_bad" })
					: scriptedStream("success");
			}) as StreamFn,
			() => rejectedService,
		);
		expect(await eventTypes(await rejectedWrapped(model, imageContext("native")))).toEqual(["start", "done"]);
		expect(rejectedCalls).toEqual(["native", "url"]);
		expect(rejectedService.fallbacks).toEqual(["native"]);
	});

	it("retries a rejected provider file once when the fallback uploads it again", async () => {
		const upload = (id: string): Context => {
			const context = imageContext("native");
			const [image] = context.messages[0]!.content as ImageContent[];
			image!.providerFile = { provider: "openai", id };
			return context;
		};
		const sent: (string | undefined)[] = [];
		const base: StreamFn = (_model, attempt) => {
			const [image] = attempt.messages[0]!.content as ImageContent[];
			sent.push(image?.providerFile?.id);
			return scriptedStream("error", { errorStatus: 400, errorMessage: "400 file expired" });
		};
		let uploads = 0;
		const broker = { fallbackContext: async () => upload(`file_${++uploads}`), quarantine: () => {} };
		const wrapped = wrapStreamFnWithBlobUrlFallback(base, () => broker);
		expect(await eventTypes(await wrapped(model, upload("file_old")))).toEqual(["start", "error"]);
		expect(sent).toEqual(["file_old", "file_1"]);
		expect(uploads).toBe(1);
	});

	it("leaves images on the URL and inline path however many there are", () => {
		const gemini = getBundledModel("google", "gemini-4-neon")!;
		const heavy = (block: Partial<ImageContent>): Context => ({
			messages: [
				{
					role: "user",
					content: [{ type: "image", data: "A".repeat(30 * 1024 * 1024), mimeType: "image/png", ...block }],
					timestamp: 0,
				},
			],
		});
		expect(uploadedMediaExceedsInline(heavy({ providerFile: { provider: "google", uri: "x" } }), gemini)).toBe(false);
	});

	it("does not count images when deciding which audio and video to upload", () => {
		const gemini = getBundledModel("google", "gemini-4-neon")!;
		const mib = 1024 * 1024;
		const clip = (chars: number) => ({ type: "audio" as const, data: "A".repeat(chars), mimeType: "audio/wav" });
		const context = (...content: (ImageContent | AudioContent)[]): Context => ({
			messages: [{ role: "user", content, timestamp: 0 }],
		});
		const image: ImageContent = { type: "image", data: "A".repeat(22 * mib), mimeType: "image/png" };
		expect(selectGeminiOverflowBlocks(context(image, clip(1024)), gemini)).toBeUndefined();
		const large = clip(21 * mib);
		expect(selectGeminiOverflowBlocks(context(image, large, clip(1024)), gemini)).toEqual(new Set([large]));
	});

	it("tells a rejected file from any other rejected request", () => {
		const about = [
			"403 You do not have permission to access the File abc123 or it may not exist.",
			"400 The File files/abc123 is not in an ACTIVE state and usage is not allowed.",
		];
		const other = [
			"400 Invalid JSON payload received. Unknown name \"const\" at 'tools[0].function_declarations[0]'",
			"400 * GenerateContentRequest.tools[0].function_declarations[2].parameters.properties[file]: missing field",
		];
		expect([...about, ...other].map(isProviderFileError)).toEqual([true, true, false, false]);
	});

	it("limits restored inline audio and video bytes before retrying, as on the first request", async () => {
		const geminiModel = buildModel({
			id: "gemini-4-neon",
			name: "gemini-4-neon",
			api: "google-generative-ai",
			provider: "google",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			reasoning: true,
			input: ["text", "image", "audio", "video"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 65_536,
		});
		const budget = inlineMediaBudgetForModel(geminiModel).perRequestChars;
		const recording = "A".repeat(Math.ceil(budget * 0.6));
		const audioTurn = (index: number): Context["messages"][number] => ({
			role: "user",
			content: [{ type: "audio", data: recording, mimeType: "audio/wav" }],
			timestamp: index,
		});
		class InlineMediaFallback extends ImageUrlService {
			constructor() {
				super("/tmp/provider-fallback-test", [], { daemon: false });
			}
			override async fallbackContext(): Promise<Context> {
				return { messages: [audioTurn(1), audioTurn(2)] };
			}
		}
		const attempts: Context[] = [];
		const base: StreamFn = (_model, attempt) => {
			attempts.push(attempt);
			return scriptedStream(attempts.length === 1 ? "error" : "success");
		};
		const wrapped = wrapStreamFnWithBlobUrlFallback(base, () => new InlineMediaFallback());

		expect(await eventTypes(await wrapped(geminiModel, imageContext("url")))).toEqual(["start", "done"]);
		const retried = attempts[1]?.messages ?? [];
		const audioByTurn = retried.map(entry =>
			entry.role === "user" && Array.isArray(entry.content)
				? entry.content.some(block => block.type === "audio")
				: false,
		);
		expect(audioByTurn).toEqual([false, true]);
	});
});
