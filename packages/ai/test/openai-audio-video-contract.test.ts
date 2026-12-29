import { describe, expect, test } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	buildTransformedCodexRequestBody,
	convertCodexResponsesMessages,
	convertOpenAICodexResponsesTools,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { convertMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { ResponseInput, ResponseStreamEvent } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import { buildResponsesInput, processResponsesStream } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { flattenFallbackMediaBlocks, NON_AUDIO_PLACEHOLDER } from "@oh-my-pi/pi-ai/providers/vision-guard";
import type {
	AssistantMessage,
	AudioContent,
	Context,
	ImageContent,
	Model,
	ModelSpec,
	Tool,
	ToolResultMessage,
	VideoReferenceContent,
} from "@oh-my-pi/pi-ai/types";
import { sanitizeOpenAIResponsesHistoryItemsForReplay } from "@oh-my-pi/pi-ai/utils";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

function buildTestModel<TApi extends "openai-responses" | "openai-codex-responses">(
	api: TApi,
	id: string,
): Model<TApi> {
	return buildModel({
		id,
		name: id,
		api,
		provider: api === "openai-responses" ? "openai" : "openai-codex",
		baseUrl: api === "openai-responses" ? "https://api.openai.com/v1" : "https://chatgpt.com/backend-api",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
		contextWindow: 1_050_000,
		maxTokens: 128_000,
	} as ModelSpec<TApi>);
}

const astraResponses = buildTestModel("openai-responses", "gpt-6.3-astra");
const astraCodex = buildTestModel("openai-codex-responses", "gpt-6.3-astra");
const prevResponses = buildTestModel("openai-responses", "gpt-6.2-astra");

const videoReadTool: Tool = {
	name: "video_read",
	description: "Inspect attached videos",
	parameters: type({}),
	native: { type: "video_read", execution: "client" },
};

const readTool: Tool = {
	name: "read",
	description: "Read a file",
	parameters: type({ path: "string" }),
};

const TINY_PNG: ImageContent = {
	type: "image",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	mimeType: "image/png",
};

const SAMPLE_AUDIO: AudioContent = {
	type: "audio",
	data: "UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=",
	mimeType: "audio/wav",
	durationSeconds: 2.5,
	sourcePath: "/tmp/clip.wav",
};

const SAMPLE_PCM: AudioContent = {
	type: "audio",
	data: "AAAAAA==",
	mimeType: "audio/pcm",
	format: { type: "audio/pcm", sampleRate: 16_000 },
};

const SAMPLE_VIDEO: VideoReferenceContent = {
	type: "video",
	videoId: "vid_1",
	sourcePath: "/tmp/demo.mp4",
	mimeType: "video/mp4",
	preview: TINY_PNG,
};

function makeAssistant(content: AssistantMessage["content"], model: Model = astraResponses): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 1,
	};
}

async function* streamEvents(items: unknown[]): AsyncIterable<ResponseStreamEvent> {
	for (const item of items) yield item as ResponseStreamEvent;
}

describe("GPT-6.3 Astra catalog policy", () => {
	test("enables audio on gpt-6.3-astra Responses hosts and video_read on the OpenAI API only", () => {
		expect(astraResponses.input).toEqual(["text", "image", "audio"]);
		expect(astraResponses.compat.supportsVideoRead).toBe(true);
		expect(astraCodex.input).toEqual(["text", "image", "audio"]);
		// The Codex backend rejects the tool: "Unsupported tool type: video_read".
		expect(astraCodex.compat.supportsVideoRead).toBeUndefined();
		expect(prevResponses.input).toEqual(["text", "image"]);
		expect(prevResponses.compat.supportsVideoRead).toBeUndefined();
	});
});

describe("Stencil Cloud audio requests", () => {
	const astra = getBundledModel<"openai-responses">("stencil", "openai/gpt-6.3-astra");
	const sol = getBundledModel<"openai-responses">("stencil", "openai/gpt-6.2-sol");
	const mp3: AudioContent = { type: "audio", mimeType: "audio/mpeg", data: "//uQZA==" };
	const asChatModel = (model: Model<"openai-responses">) =>
		buildModel<"openai-completions">({
			...model,
			api: "openai-completions",
			compat: undefined,
			remoteCompaction: undefined,
		});

	function audioHistory(model: Model): Context {
		return {
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: "Compare this with clip.mp3" }, SAMPLE_AUDIO],
					timestamp: 0,
				},
				makeAssistant([{ type: "toolCall", id: "call_mp3", name: "read", arguments: { path: "clip.mp3" } }], model),
				{
					role: "toolResult",
					toolCallId: "call_mp3",
					toolName: "read",
					content: [mp3],
					isError: false,
					timestamp: 2,
				},
			],
			tools: [readTool],
		};
	}

	test("Chat Completions sends WAV in the prompt and MP3 tool audio after the tool message", () => {
		const chat = asChatModel(astra);
		const wire = convertMessages(chat, audioHistory(chat), chat.compat);
		expect(wire.map(message => message.role)).toEqual(["user", "assistant", "tool", "user"]);
		expect(wire[0]).toMatchObject({
			content: expect.arrayContaining([
				{ type: "input_audio", input_audio: { data: SAMPLE_AUDIO.data, format: "wav" } },
			]),
		});
		expect(wire[3]).toMatchObject({
			content: expect.arrayContaining([{ type: "input_audio", input_audio: { data: mp3.data, format: "mp3" } }]),
		});

		const textChat = asChatModel(sol);
		const unsupported = convertMessages(textChat, audioHistory(textChat), textChat.compat);
		expect(unsupported.map(message => message.role)).toEqual(["user", "assistant", "tool"]);
		expect(unsupported[0]).toMatchObject({
			content: expect.arrayContaining([{ type: "text", text: NON_AUDIO_PLACEHOLDER }]),
		});
		expect(unsupported[2]).toMatchObject({ content: NON_AUDIO_PLACEHOLDER });
	});

	test("Responses sends inline audio URLs in user content, not Chat Completions parts", () => {
		const { params } = buildParams(astra, audioHistory(astra), undefined, undefined);
		const input = params.input as ResponseInput;
		expect(input[0]).toMatchObject({
			role: "user",
			content: expect.arrayContaining([
				{ type: "input_audio", audio_url: `data:audio/wav;base64,${SAMPLE_AUDIO.data}` },
			]),
		});
		expect(input.at(-2)).toMatchObject({ type: "function_call_output" });
		expect(input.at(-1)).toMatchObject({
			role: "user",
			content: expect.arrayContaining([{ type: "input_audio", audio_url: `data:audio/mpeg;base64,${mp3.data}` }]),
		});

		const { params: unsupported } = buildParams(sol, audioHistory(sol), undefined, undefined);
		expect(JSON.stringify(unsupported.input)).not.toContain('"type":"input_audio"');
		expect(JSON.stringify(unsupported.input)).toContain(NON_AUDIO_PLACEHOLDER);
	});
});

describe("OpenAI Responses native audio inputs", () => {
	test("encodes inline input_audio with optional raw PCM format on gpt-6.3-astra and falls back on earlier models", () => {
		const context: Context = {
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: "What instruments play?" }, SAMPLE_AUDIO, SAMPLE_PCM],
					timestamp: 1,
				},
			],
		};
		const { params } = buildParams(
			astraResponses,
			context,
			{ promptCache: { mode: "explicit", breakpoint: "message-boundaries" } },
			undefined,
		);
		const userItem = (params.input as ResponseInput).find(item => "role" in item && item.role === "user");
		expect(userItem).toMatchObject({
			role: "user",
			content: [
				{ type: "input_text", text: "What instruments play?" },
				{ type: "input_audio", audio_url: `data:audio/wav;base64,${SAMPLE_AUDIO.data}` },
				{
					type: "input_audio",
					audio_url: `data:audio/pcm;base64,${SAMPLE_PCM.data}`,
					format: { type: "audio/pcm", sample_rate: 16_000 },
					prompt_cache_breakpoint: { mode: "explicit" },
				},
			],
		});

		const codexInput = convertCodexResponsesMessages(astraCodex, context);
		expect(codexInput).toContainEqual({
			role: "user",
			content: [
				{ type: "input_text", text: "What instruments play?" },
				{ type: "input_audio", audio_url: `data:audio/wav;base64,${SAMPLE_AUDIO.data}` },
				{
					type: "input_audio",
					audio_url: `data:audio/pcm;base64,${SAMPLE_PCM.data}`,
					format: { type: "audio/pcm", sample_rate: 16_000 },
				},
			],
		});

		const prevInput = buildResponsesInput({
			model: prevResponses,
			context,
			strictResponsesPairing: false,
			supportsImageDetailOriginal: true,
		});
		expect(JSON.stringify(prevInput)).not.toContain("input_audio");
		expect(JSON.stringify(prevInput)).toContain(NON_AUDIO_PLACEHOLDER);
	});

	test("hoists tool-result audio and video references into a user message after contiguous tool outputs", () => {
		const assistant = makeAssistant([
			{ type: "toolCall", id: "call_1|fc_1", name: "read", arguments: { path: "clip.wav" } },
			{ type: "toolCall", id: "call_2|fc_2", name: "read", arguments: { path: "demo.mp4" } },
		]);
		const r1: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call_1|fc_1",
			toolName: "read",
			content: [{ type: "text", text: "Audio: clip.wav" }, SAMPLE_AUDIO],
			isError: false,
			timestamp: 2,
		};
		const r2: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call_2|fc_2",
			toolName: "read",
			content: [{ type: "text", text: "Video: demo.mp4" }, SAMPLE_VIDEO],
			isError: false,
			timestamp: 3,
		};
		const context: Context = {
			messages: [{ role: "user", content: "Inspect both files", timestamp: 0 }, assistant, r1, r2],
			tools: [readTool, videoReadTool],
		};

		const { params } = buildParams(astraResponses, context, undefined, undefined);
		const input = params.input as ResponseInput;
		const types = input.map(item => ("type" in item && item.type ? item.type : "role" in item ? item.role : ""));
		// Both function_call_outputs stay contiguous right after both function_calls; hoisted user media follows them.
		expect(types).toEqual([
			"user",
			"function_call",
			"function_call",
			"function_call_output",
			"function_call_output",
			"user",
		]);
		const hoisted = input.at(-1);
		expect(hoisted).toMatchObject({
			role: "user",
			content: expect.arrayContaining([
				{ type: "input_audio", audio_url: `data:audio/wav;base64,${SAMPLE_AUDIO.data}` },
				{ type: "input_video_reference", execution: "client", video_id: "vid_1" },
			]),
		});
		// Presence of the hoisted input_video_reference automatically includes the native video_read tool.
		expect(params.tools).toContainEqual({ type: "video_read", execution: "client" });
	});
});

describe("OpenAI Responses client-side video_read contract", () => {
	test("emits video_read tool and input_video_reference only when video items exist on supporting models", async () => {
		const textOnlyContext: Context = {
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
			tools: [readTool, videoReadTool],
		};
		const { params: textOnlyParams } = buildParams(astraResponses, textOnlyContext, undefined, undefined);
		expect(textOnlyParams.tools?.some(t => t.type === "video_read" || ("name" in t && t.name === "video_read"))).toBe(
			false,
		);

		const videoContext: Context = {
			messages: [{ role: "user", content: [{ type: "text", text: "What happens?" }, SAMPLE_VIDEO], timestamp: 1 }],
			tools: [readTool, videoReadTool],
		};
		const { params: videoParams } = buildParams(astraResponses, videoContext, undefined, undefined);
		expect(videoParams.tools).toContainEqual({ type: "video_read", execution: "client" });
		expect(videoParams.input).toContainEqual({
			role: "user",
			content: [
				{ type: "input_text", text: "What happens?" },
				{ type: "input_video_reference", execution: "client", video_id: "vid_1" },
			],
		});
		// Native video_read turns do not waste tokens on the contact-sheet fallback preview.
		expect(JSON.stringify(videoParams.input)).not.toContain("input_image");

		// Codex never declares video_read (its backend rejects the tool type) and
		// sends the contact-sheet preview instead of a video reference.
		expect(convertOpenAICodexResponsesTools([readTool, videoReadTool], astraCodex, false)).not.toContainEqual({
			type: "video_read",
			execution: "client",
		});
		const codexBody = await buildTransformedCodexRequestBody(astraCodex, videoContext, undefined);
		expect(JSON.stringify(codexBody.tools)).not.toContain("video_read");
		expect(JSON.stringify(codexBody.input)).not.toContain("input_video_reference");
		expect(JSON.stringify(codexBody.input)).toContain("input_image");

		// Earlier models omit video_read and fall back to the contact-sheet preview image.
		const { params: prevParams } = buildParams(prevResponses, videoContext, undefined, undefined);
		expect(prevParams.tools?.some(t => t.type === "video_read" || ("name" in t && t.name === "video_read"))).toBe(
			false,
		);
		expect(JSON.stringify(prevParams.input)).toContain("input_image");
		expect(JSON.stringify(prevParams.input)).not.toContain("input_video_reference");
	});

	test("streams video_metadata_call and video_read_call, replays them with execution + compression, and downgrades on non-supporting models", async () => {
		const output = makeAssistant([]);
		output.stopReason = "stop";
		const pushed: unknown[] = [];
		const mockStream = { push: (e: unknown) => pushed.push(e) } as unknown as Parameters<
			typeof processResponsesStream
		>[2];

		await processResponsesStream(
			streamEvents([
				{ type: "response.created", response: { id: "resp_1" } },
				{
					type: "response.output_item.added",
					output_index: 0,
					item: {
						type: "video_metadata_call",
						id: "vmc_1",
						call_id: "call_meta",
						execution: "client",
						video_id: "vid_1",
					},
				},
				{
					type: "response.output_item.done",
					output_index: 0,
					item: {
						type: "video_metadata_call",
						id: "vmc_1",
						call_id: "call_meta",
						execution: "client",
						video_id: "vid_1",
					},
				},
				{
					type: "response.output_item.added",
					output_index: 1,
					item: {
						type: "video_read_call",
						id: "vrc_1",
						call_id: "call_read",
						// Server responses may omit `execution` on client reads; parser must default it to "client".
						status: "in_progress",
						video_id: "vid_1",
						start_seconds: 1,
						end_seconds: 3,
						modalities: ["frames", "audio"],
						frames: {
							fps: 2,
							size: { width: 768, height: 432 },
							crop: { x: 10, y: 20, width: 640, height: 360 },
						},
						compression: 0.05,
					},
				},
				{
					type: "response.output_item.done",
					output_index: 1,
					item: {
						type: "video_read_call",
						id: "vrc_1",
						call_id: "call_read",
						status: "completed",
						video_id: "vid_1",
						start_seconds: 1,
						end_seconds: 3,
						modalities: ["frames", "audio"],
						frames: {
							fps: 2,
							size: { width: 768, height: 432 },
							crop: { x: 10, y: 20, width: 640, height: 360 },
						},
						compression: 0.05,
					},
				},
				{ type: "response.completed", response: { id: "resp_1", status: "completed", output: [] } },
			]),
			output,
			mockStream,
			astraResponses,
		);

		expect(output).toMatchObject({ stopReason: "toolUse" });
		expect(output.content).toHaveLength(2);
		expect(output.content[0]).toMatchObject({
			type: "toolCall",
			name: "video_read",
			arguments: { action: "metadata", video_id: "vid_1" },
			providerMetadata: { type: "video_metadata", providerItemId: "vmc_1", execution: "client", videoId: "vid_1" },
		});
		expect(output.content[1]).toMatchObject({
			type: "toolCall",
			name: "video_read",
			arguments: {
				action: "read",
				video_id: "vid_1",
				start_seconds: 1,
				end_seconds: 3,
				modalities: ["frames", "audio"],
				compression: 0.05,
			},
			providerMetadata: {
				type: "video_read",
				providerItemId: "vrc_1",
				execution: "client",
				videoId: "vid_1",
				startSeconds: 1,
				endSeconds: 3,
				modalities: ["frames", "audio"],
				compression: 0.05,
			},
		});

		const metaResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call_meta|vmc_1",
			toolName: "video_read",
			content: [{ type: "text", text: "12s · 1920×1080 · 30 fps · audio" }],
			isError: false,
			timestamp: 2,
			providerMetadata: {
				type: "video_metadata",
				execution: "client",
				output: { duration_seconds: 12, width: 1920, height: 1080, source_fps: 30, has_audio: true },
			},
		};
		const readResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call_read|vrc_1",
			toolName: "video_read",
			content: [{ type: "text", text: "2 frames + audio slice" }],
			isError: false,
			timestamp: 3,
			providerMetadata: {
				type: "video_read",
				execution: "client",
				output: {
					frames: [{ timestamp_seconds: 1, image_url: "data:image/jpeg;base64,/9j/" }],
					audio: { start_seconds: 1, audio_url: `data:audio/wav;base64,${SAMPLE_AUDIO.data}` },
				},
			},
		};

		const replayContext: Context = {
			messages: [
				{ role: "user", content: [{ type: "text", text: "Inspect" }, SAMPLE_VIDEO], timestamp: 0 },
				output,
				metaResult,
				readResult,
			],
			tools: [videoReadTool],
		};

		const replayInput = buildResponsesInput({
			model: astraResponses,
			context: replayContext,
			strictResponsesPairing: true,
			supportsImageDetailOriginal: true,
		});
		expect(replayInput).toContainEqual({
			type: "video_metadata_call",
			id: "vmc_1",
			call_id: "call_meta",
			execution: "client",
			video_id: "vid_1",
		});
		expect(replayInput).toContainEqual({
			type: "video_metadata_call_output",
			execution: "client",
			call_id: "call_meta",
			output: { duration_seconds: 12, width: 1920, height: 1080, source_fps: 30, has_audio: true },
		});
		expect(replayInput).toContainEqual({
			type: "video_read_call",
			id: "vrc_1",
			call_id: "call_read",
			execution: "client",
			status: "completed",
			video_id: "vid_1",
			start_seconds: 1,
			end_seconds: 3,
			modalities: ["frames", "audio"],
			frames: { fps: 2, size: { width: 768, height: 432 }, crop: { x: 10, y: 20, width: 640, height: 360 } },
			compression: 0.05,
		});
		expect(replayInput).toContainEqual({
			type: "video_read_call_output",
			execution: "client",
			call_id: "call_read",
			status: "completed",
			output: {
				frames: [{ timestamp_seconds: 1, image_url: "data:image/jpeg;base64,/9j/" }],
				audio: { start_seconds: 1, audio_url: `data:audio/wav;base64,${SAMPLE_AUDIO.data}` },
			},
		});

		// Native history sanitizer preserves `id` and restores missing `execution: "client"` on video_read_call.
		const sanitized = sanitizeOpenAIResponsesHistoryItemsForReplay([
			{
				type: "video_read_call",
				id: "vrc_1",
				call_id: "call_read",
				status: "completed",
				video_id: "vid_1",
				start_seconds: 1,
				end_seconds: 3,
				modalities: ["frames"],
				frames: { fps: 1 },
				compression: 0.05,
			},
		]);
		expect(sanitized[0]).toMatchObject({
			type: "video_read_call",
			id: "vrc_1",
			execution: "client",
			status: "completed",
			compression: 0.05,
		});

		// Switching to a model without supportsVideoRead downgrades video calls/outputs without emitting native items.
		const downgradedInput = buildResponsesInput({
			model: prevResponses,
			context: replayContext,
			strictResponsesPairing: false,
			supportsImageDetailOriginal: true,
		});
		expect(
			downgradedInput.some(
				item =>
					item.type === "video_metadata_call" ||
					item.type === "video_read_call" ||
					item.type === "video_metadata_call_output" ||
					item.type === "video_read_call_output",
			),
		).toBe(false);

		// Interrupted video calls without outputs are repaired with valid call_output items.
		const orphanInput = buildResponsesInput({
			model: astraResponses,
			context: {
				messages: [
					{ role: "user", content: [{ type: "text", text: "Inspect" }, SAMPLE_VIDEO], timestamp: 0 },
					output,
				],
			},
			strictResponsesPairing: true,
			supportsImageDetailOriginal: true,
		});
		expect(orphanInput).toContainEqual(
			expect.objectContaining({ type: "video_metadata_call_output", call_id: "call_meta", execution: "client" }),
		);
		expect(orphanInput).toContainEqual(
			expect.objectContaining({
				type: "video_read_call_output",
				call_id: "call_read",
				execution: "client",
				status: "completed",
			}),
		);
	});

	test("degrades AudioContent and VideoContent safely for non-Responses providers", () => {
		const flattened = flattenFallbackMediaBlocks([{ type: "text", text: "check" }, SAMPLE_AUDIO, SAMPLE_VIDEO]);
		expect(flattened).toEqual([
			{ type: "text", text: "check" },
			{ type: "text", text: NON_AUDIO_PLACEHOLDER },
			TINY_PNG,
		]);
	});
});
