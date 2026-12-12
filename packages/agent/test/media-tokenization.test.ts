import { describe, expect, test } from "bun:test";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	pruneSupersededToolResults,
	pruneToolOutputs,
	type SessionEntry,
	type SessionMessageEntry,
} from "@oh-my-pi/pi-agent-core/compaction";
import { buildOpenAiNativeHistory } from "@oh-my-pi/pi-agent-core/compaction/openai";
import { NON_AUDIO_PLACEHOLDER, NON_VIDEO_PLACEHOLDER } from "@oh-my-pi/pi-ai/providers/vision-guard";
import type {
	AssistantMessage,
	AudioContent,
	ImageContent,
	Model,
	ToolResultMessage,
	UserMessage,
	VideoDataContent,
	VideoReferenceContent,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
function reader(provider: string, id: string, api: Model["api"] = "openai-completions"): Model {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl: "https://example.invalid/v1",
		reasoning: true,
		input: ["text", "image", "audio", "video"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	});
}

function mediaDelta(model: Model | undefined, block: AudioContent | VideoDataContent): number {
	const tokenizer = new Tokenizer(model);
	const base = tokenizer.countMessage({ role: "user", content: [], timestamp: 0 } satisfies UserMessage);
	const withMedia = tokenizer.countMessage({ role: "user", content: [block], timestamp: 0 } satisfies UserMessage);
	return withMedia - base;
}

describe("audio and video media tokenization", () => {
	const gemini = reader("google", "gemini-4-neon", "google-generative-ai");
	const qwenOmni = reader("vllm", "Qwen/Qwen3-Omni-30B-A3B", "openai-completions");

	test("charges audio blocks per second from the model's media-tokenization rule", () => {
		const audio: AudioContent = { type: "audio", data: "QVVESU8=", mimeType: "audio/mpeg", durationSeconds: 10 };
		expect(mediaDelta(gemini, audio)).toBe(320);
		expect(mediaDelta(qwenOmni, audio)).toBe(250);
	});

	test("charges video blocks with and without audio, offsets, and byte fallbacks", () => {
		const withAudio: VideoDataContent = {
			type: "video_data",
			data: "VklERU8=",
			mimeType: "video/mp4",
			durationSeconds: 4,
			hasAudio: true,
		};
		const silent: VideoDataContent = { ...withAudio, hasAudio: false };
		const offsetClip: VideoDataContent = {
			type: "video_data",
			data: "VklERU8=",
			mimeType: "video/mp4",
			startOffsetSec: 2,
			endOffsetSec: 5,
			hasAudio: true,
		};

		expect(mediaDelta(gemini, withAudio)).toBe(4 * (263 + 32));
		expect(mediaDelta(gemini, silent)).toBe(4 * 263);
		expect(mediaDelta(gemini, offsetClip)).toBe(3 * (263 + 32));
		expect(mediaDelta(qwenOmni, withAudio)).toBe(4 * (256 + 25));

		const unsizedBytes: VideoDataContent = {
			type: "video_data",
			data: "A".repeat(400_000), // ~300 KB -> ~3s fallback estimate
			mimeType: "video/mp4",
			hasAudio: false,
		};
		expect(mediaDelta(gemini, unsizedBytes)).toBe(Math.ceil(3 * 263));

		const unresolvedBlob: AudioContent = {
			type: "audio",
			data: `blob:sha256:${"b".repeat(64)}`,
			mimeType: "audio/mpeg",
		};
		expect(mediaDelta(gemini, unresolvedBlob)).toBe(0);
	});

	test("charges placeholder tokens for non-media models and emits placeholders in buildOpenAiNativeHistory", () => {
		const imageOnlyModel = buildModel({
			id: "claude-sonnet-4-6",
			name: "claude-sonnet-4-6",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 16_384,
		});
		const longAudio: AudioContent = { type: "audio", data: "QVVESU8=", mimeType: "audio/mpeg", durationSeconds: 120 };
		const longVideo: VideoDataContent = {
			type: "video_data",
			data: "VklERU8=",
			mimeType: "video/mp4",
			durationSeconds: 120,
		};
		const imageTokenizer = new Tokenizer(imageOnlyModel);
		expect(imageTokenizer.countsAlike(gemini)).toBe(false);
		expect(mediaDelta(imageOnlyModel, longAudio)).toBe(imageTokenizer.countTokens(NON_AUDIO_PLACEHOLDER));
		expect(mediaDelta(imageOnlyModel, longVideo)).toBe(imageTokenizer.countTokens(NON_VIDEO_PLACEHOLDER));

		const gpt52ImageOnly: Model = {
			...reader("openai", "gpt-5.2", "openai-responses"),
			input: ["text", "image"],
		};
		const nativeHistory = buildOpenAiNativeHistory(
			[{ role: "user", content: [{ type: "text", text: "check" }, longAudio, longVideo], timestamp: 1 }],
			gpt52ImageOnly,
		);
		expect(nativeHistory).toEqual([
			{
				type: "message",
				role: "user",
				content: [
					{ type: "input_text", text: "check" },
					{ type: "input_text", text: NON_AUDIO_PLACEHOLDER },
					{ type: "input_text", text: NON_VIDEO_PLACEHOLDER },
				],
			},
		]);
	});

	test("prices clip offsets only on offset-aware wires and charges non-zero budget for URI-only media", () => {
		const clippedWithSourceDuration: VideoDataContent = {
			type: "video_data",
			data: "VklERU8=",
			mimeType: "video/mp4",
			durationSeconds: 3600,
			startOffsetSec: 10,
			endOffsetSec: 12,
			hasAudio: false,
		};
		const interactions = reader("google-ai-ultra", "gemini-4-neon", "google-interactions");
		const openrouter = reader("openrouter", "google/gemini-4-neon", "openai-completions");
		expect(mediaDelta(gemini, clippedWithSourceDuration)).toBe(2 * 263);
		expect(mediaDelta(interactions, clippedWithSourceDuration)).toBe(2 * 263);
		expect(mediaDelta(openrouter, clippedWithSourceDuration)).toBe(3600 * 263);
		expect(new Tokenizer(gemini).countsAlike(openrouter)).toBe(false);

		const uriOnlyVideo: VideoDataContent = {
			type: "video_data",
			data: "",
			mimeType: "video/mp4",
			url: "https://example.com/demo.mp4",
			hasAudio: false,
		};
		expect(mediaDelta(gemini, uriOnlyVideo)).toBe(60 * 263);
	});

	test("counts media for a model without resolved compat", () => {
		const { compat: _compat, ...bare } = reader("custom", "omni", "openai-completions");
		expect(
			mediaDelta(bare as Model, { type: "audio", data: "QVVESU8=", mimeType: "audio/mpeg", durationSeconds: 10 }),
		).toBeGreaterThan(100);
	});

	test("compacted Responses history carries no media of a tool result it leaves out", () => {
		const audio: AudioContent = { type: "audio", data: "QVVESU8=", mimeType: "audio/mpeg" };
		// A video call this model cannot make becomes a note, so its result has no call to answer.
		const call: AssistantMessage = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call_video|item_video",
					name: "video_metadata",
					arguments: {},
					providerMetadata: {
						type: "video_metadata",
						providerItemId: "item_video",
						execution: "client",
						videoId: "vid_1",
					},
				},
			],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-6.3-astra",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 0,
		};
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call_video|item_video",
			toolName: "video_metadata",
			content: [{ type: "text", text: "clip" }, audio],
			isError: false,
			timestamp: 1,
		};
		const model = reader("openai", "gpt-6.3-astra", "openai-responses") as Model<"openai-responses">;
		const history = JSON.stringify(buildOpenAiNativeHistory([call, result], model));
		expect(history).toContain("vid_1");
		expect(history).not.toContain("input_audio");
	});

	test("prices audio attachments carried inside fileMention entries", () => {
		const audio: AudioContent = { type: "audio", data: "QVVESU8=", mimeType: "audio/mpeg", durationSeconds: 10 };
		const mention = {
			role: "fileMention",
			files: [{ path: "clip.mp3", content: "", audio }],
			timestamp: 1,
		} as unknown as AgentMessage;
		const geminiTok = new Tokenizer(gemini);
		const claude = new Tokenizer(reader("anthropic", "claude-sonnet-4-6", "anthropic-messages"));
		const baseMention = {
			role: "fileMention",
			files: [{ path: "clip.mp3", content: "" }],
			timestamp: 1,
		} as unknown as AgentMessage;
		expect(geminiTok.countMessage(mention) - geminiTok.countMessage(baseMention)).toBe(320);
		expect(claude.countMessage(mention) - claude.countMessage(baseMention)).toBe(
			claude.countTokens(NON_AUDIO_PLACEHOLDER),
		);
	});

	test("charges video_data on a non-video model as the preview image the wire sends", () => {
		const claude = reader("anthropic", "claude-sonnet-4-6", "anthropic-messages");
		const preview: ImageContent = { type: "image", data: "SU1BR0U=", mimeType: "image/png" };
		const clip: VideoDataContent = { type: "video_data", data: "VklERU8=", mimeType: "video/mp4", preview };
		const tokenizer = new Tokenizer(claude);
		const previewOnly = tokenizer.countMessage({
			role: "user",
			content: [preview],
			timestamp: 0,
		} satisfies UserMessage);
		const base = tokenizer.countMessage({ role: "user", content: [], timestamp: 0 } satisfies UserMessage);
		expect(mediaDelta(claude, clip)).toBe(previewOnly - base);
	});

	test("drops audio and video from pruned and superseded tool results, like images", () => {
		const tok = new Tokenizer(gemini);
		const audio: AudioContent = { type: "audio", data: "QVVESU8=", mimeType: "audio/mpeg", durationSeconds: 10 };
		const video: VideoDataContent = {
			type: "video_data",
			data: "VklERU8=",
			mimeType: "video/mp4",
			durationSeconds: 10,
			hasAudio: false,
		};
		const hugeText = "line of output\n".repeat(400);
		const assistantCall: AssistantMessage = {
			role: "assistant",
			api: "google-generative-ai",
			provider: "google",
			model: "gemini-4-neon",
			content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "clip.mp4" } }],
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
		const oldMediaResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "read",
			content: [{ type: "text", text: hugeText }, audio, video],
			isError: false,
			timestamp: 2,
		};
		const makeEntry = (id: string, message: AgentMessage): SessionMessageEntry => ({
			type: "message",
			id,
			parentId: null,
			timestamp: new Date(1000).toISOString(),
			message,
		});

		const entries: SessionEntry[] = [makeEntry("e1", assistantCall), makeEntry("e2", oldMediaResult)];
		const pruneOut = pruneToolOutputs(entries, tok, {
			protectTokens: 0,
			minimumSavings: 10,
			protectedTools: [],
		});
		expect(pruneOut.prunedCount).toBe(1);
		expect(oldMediaResult.content).toHaveLength(1);
		expect(oldMediaResult.content[0]?.type).toBe("text");
		// The 10 s of audio (320) and video (2630) are reclaimed with the text.
		expect(pruneOut.tokensSaved).toBeGreaterThan(320 + 2630);
		pruneOut.undo();
		expect(oldMediaResult.content).toEqual([{ type: "text", text: hugeText }, audio, video]);

		const supersedeEntries: SessionEntry[] = [
			makeEntry("s1", assistantCall),
			makeEntry("s2", oldMediaResult),
			makeEntry("s3", {
				...assistantCall,
				content: [{ type: "toolCall", id: "call_2", name: "read", arguments: { path: "clip.mp4" } }],
			}),
			makeEntry("s4", {
				role: "toolResult",
				toolCallId: "call_2",
				toolName: "read",
				content: [{ type: "text", text: "newer" }],
				isError: false,
				timestamp: 4,
			}),
		];
		const supOut = pruneSupersededToolResults(supersedeEntries, tok, {
			protectedTools: [],
			supersedeKey: (_name, args) => String(args.path ?? ""),
			now: 10 * 60_000,
			idleFlushMs: 0,
		});
		expect(supOut.prunedCount).toBe(1);
		expect(oldMediaResult.content).toEqual([{ type: "text", text: "[Superseded by a newer read of this file]" }]);

		const image: ImageContent = { type: "image", data: "SU1BR0U=", mimeType: "image/png" };
		const oldImageResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "read",
			content: [{ type: "text", text: "screenshot" }, image],
			isError: false,
			timestamp: 2,
		};
		const imagePruneOut = pruneToolOutputs([makeEntry("i1", assistantCall), makeEntry("i2", oldImageResult)], tok, {
			protectTokens: 0,
			minimumSavings: 10,
			protectedTools: [],
		});
		expect(imagePruneOut.prunedCount).toBe(1);
		expect(oldImageResult.content).toHaveLength(1);
		expect(oldImageResult.content[0]?.type).toBe("text");
		imagePruneOut.undo();

		const imageSupOut = pruneSupersededToolResults(
			[
				makeEntry("si1", assistantCall),
				makeEntry("si2", oldImageResult),
				makeEntry("si3", {
					...assistantCall,
					content: [{ type: "toolCall", id: "call_2", name: "read", arguments: { path: "clip.mp4" } }],
				}),
				makeEntry("si4", {
					role: "toolResult",
					toolCallId: "call_2",
					toolName: "read",
					content: [{ type: "text", text: "newer" }],
					isError: false,
					timestamp: 4,
				}),
			],
			tok,
			{
				protectedTools: [],
				supersedeKey: (_name, args) => String(args.path ?? ""),
				now: 10 * 60_000,
				idleFlushMs: 0,
			},
		);
		expect(imageSupOut.prunedCount).toBe(1);
		expect(oldImageResult.content).toEqual([{ type: "text", text: "[Superseded by a newer read of this file]" }]);
	});

	test("prices VideoReferenceContent by wire mode and avoids double-counting fileMention contact sheets", () => {
		const astra = buildModel({
			id: "gpt-6.3-astra",
			name: "gpt-6.3-astra",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: true,
			input: ["text", "image", "audio"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 65_536,
			compat: { supportsVideoRead: true },
		});
		const claude = reader("anthropic", "claude-sonnet-4-6", "anthropic-messages");
		const preview: ImageContent = { type: "image", data: "cG5n", mimeType: "image/png" };
		const videoRef: VideoReferenceContent = {
			type: "video",
			videoId: "vid_1",
			sourcePath: "/tmp/clip.mp4",
			mimeType: "video/mp4",
			preview,
			metadata: { durationSeconds: 5, hasAudio: true },
		};
		const geminiTok = new Tokenizer(gemini);
		const astraTok = new Tokenizer(astra);
		const claudeTok = new Tokenizer({ ...claude, input: ["text", "image"] });
		expect(geminiTok.countsAlike(astra)).toBe(false);

		const baseMsg: UserMessage = { role: "user", content: [], timestamp: 1 };
		const refMsg: UserMessage = { role: "user", content: [videoRef], timestamp: 1 };
		expect(geminiTok.countMessage(refMsg) - geminiTok.countMessage(baseMsg)).toBe(5 * (263 + 32));
		expect(astraTok.countMessage(refMsg) - astraTok.countMessage(baseMsg)).toBe(0);
		expect(claudeTok.countMessage(refMsg) - claudeTok.countMessage(baseMsg)).toBe(
			claudeTok.imageTokens(undefined, undefined),
		);

		const baseMention = {
			role: "fileMention",
			files: [{ path: "clip.mp4", content: "" }],
			timestamp: 1,
		} as unknown as AgentMessage;
		const dualMention = {
			role: "fileMention",
			files: [{ path: "clip.mp4", content: "", image: preview, video: videoRef }],
			timestamp: 1,
		} as unknown as AgentMessage;
		expect(geminiTok.countMessage(dualMention) - geminiTok.countMessage(baseMention)).toBe(5 * (263 + 32));
		expect(astraTok.countMessage(dualMention) - astraTok.countMessage(baseMention)).toBe(0);
		expect(claudeTok.countMessage(dualMention) - claudeTok.countMessage(baseMention)).toBe(
			claudeTok.imageTokens(undefined, undefined),
		);
	});
});
