// Regression (#17059): Cursor's server builds its `<rules>` entry from
// `requestContext.rules` only while `rootPromptMessagesJson` has no history. On a
// history-bearing root it keeps the client's history verbatim, so a root without
// its own `<rules>` entry lost omp's system prompt from the second turn on.
import { describe, expect, it } from "bun:test";
import { buildGrpcRequest } from "@oh-my-pi/pi-ai/providers/cursor";
import { NON_AUDIO_PLACEHOLDER, NON_VIDEO_PLACEHOLDER } from "@oh-my-pi/pi-ai/providers/vision-guard";
import type { AssistantMessage, Context, Message, Model } from "@oh-my-pi/pi-ai/types";
import * as proto from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { modelFixture } from "./helpers/uai9";

const model: Model<"cursor-agent"> = modelFixture({
	id: "claude-haiku-5-5",
	name: "Claude Haiku 5.5",
	api: "cursor-agent",
	provider: "cursor",
	baseUrl: "https://api2.cursor.sh",
	reasoning: true,
	maxTokens: 32_000,
});

const systemPrompt = ["omp base prompt", "The project codeword is PERIWINKLE-4821."];

const firstUser: Message = { role: "user", content: "Reply with just: hi", timestamp: 1 };
const firstAnswer: AssistantMessage = {
	role: "assistant",
	api: "cursor-agent",
	provider: "cursor",
	model: model.id,
	content: [{ type: "text", text: "hi" }],
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: 2,
};
const secondUser: Message = { role: "user", content: "What is the project codeword?", timestamp: 3 };

async function rootEntries(context: Context): Promise<{ role: string; content: unknown }[]> {
	const blobStore = new Map<string, Uint8Array>();
	const { conversationState } = await buildGrpcRequest(model, context, undefined, {
		conversationId: `history-${crypto.randomUUID()}`,
		blobStore,
	});
	return conversationState.rootPromptMessagesJson.map(id => {
		const bytes = blobStore.get(Buffer.from(id).toString("hex"));
		const { role, content } = JSON.parse(new TextDecoder().decode(bytes));
		return { role, content };
	});
}

describe("cursor system prompt on history-bearing roots", () => {
	it("carries the system prompt as a <rules> entry after the system entries", async () => {
		const root = await rootEntries({ systemPrompt, messages: [firstUser, firstAnswer, secondUser] });

		expect(root).toEqual([
			{ role: "system", content: "omp base prompt" },
			{ role: "system", content: "The project codeword is PERIWINKLE-4821." },
			{ role: "user", content: "<rules>\nomp base prompt\n\nThe project codeword is PERIWINKLE-4821.\n</rules>" },
			{ role: "user", content: [{ type: "text", text: "Reply with just: hi" }] },
			{ role: "assistant", content: [{ type: "text", text: "hi" }] },
		]);
	});

	it("leaves a history-less root to the server's own <rules> entry", async () => {
		const root = await rootEntries({ systemPrompt, messages: [firstUser] });

		expect(root).toEqual([
			{ role: "system", content: "omp base prompt" },
			{ role: "system", content: "The project codeword is PERIWINKLE-4821." },
		]);
	});

	it("clears stale history-derived fields from cached conversationState when rebuilding from context.messages", async () => {
		const blobStore = new Map<string, Uint8Array>();
		const initial = await buildGrpcRequest(model, { systemPrompt, messages: [firstUser] }, undefined, {
			conversationId: `history-stale-${crypto.randomUUID()}`,
			blobStore,
		});
		const staleState = create(proto.ConversationStateStructureSchema, {
			...initial.conversationState,
			pendingToolCalls: ["call-stale-1"],
			tokenDetails: create(proto.ConversationTokenDetailsSchema, { usedTokens: 240_000 }),
			summary: new Uint8Array([4, 5]),
			summaryArchive: new Uint8Array([6, 7]),
			summaryArchives: [new Uint8Array([8, 9])],
			selfSummaryCount: 3,
		});
		const rebuilt = await buildGrpcRequest(
			model,
			{ systemPrompt, messages: [firstUser, firstAnswer, secondUser] },
			undefined,
			{
				conversationId: `history-stale-${crypto.randomUUID()}`,
				blobStore,
				conversationState: staleState,
			},
		);
		expect(rebuilt.conversationState.pendingToolCalls).toEqual([]);
		expect(rebuilt.conversationState.tokenDetails).toBeUndefined();
		expect(rebuilt.conversationState.summary).toBeUndefined();
		expect(rebuilt.conversationState.summaryArchive).toBeUndefined();
		expect(rebuilt.conversationState.summaryArchives).toEqual([]);
		expect(rebuilt.conversationState.selfSummaryCount).toBe(0);
	});

	it("routes active video-only and text+audio prompts through userMessageAction with omission placeholders", async () => {
		const videoOnly = await buildGrpcRequest(
			model,
			{
				messages: [
					{
						role: "user",
						content: [{ type: "video_data", data: "VklERU8=", mimeType: "video/mp4" }],
						timestamp: 1,
					},
				],
			},
			undefined,
			{ conversationId: `video-${crypto.randomUUID()}`, blobStore: new Map() },
		);
		const videoRun = fromBinary(proto.AgentClientMessageSchema, videoOnly.requestBytes).message;
		expect(videoRun.case).toBe("runRequest");
		if (videoRun.case === "runRequest") {
			expect(videoRun.value.action?.action.case).toBe("userMessageAction");
			if (videoRun.value.action?.action.case === "userMessageAction") {
				expect(videoRun.value.action.action.value.userMessage?.text).toBe(NON_VIDEO_PLACEHOLDER);
			}
		}

		const textPlusAudio = await buildGrpcRequest(
			model,
			{
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "Listen" },
							{ type: "audio", data: "QVVESU8=", mimeType: "audio/mpeg" },
						],
						timestamp: 1,
					},
				],
			},
			undefined,
			{ conversationId: `audio-${crypto.randomUUID()}`, blobStore: new Map() },
		);
		const audioRun = fromBinary(proto.AgentClientMessageSchema, textPlusAudio.requestBytes).message;
		expect(audioRun.case).toBe("runRequest");
		if (audioRun.case === "runRequest") {
			expect(audioRun.value.action?.action.case).toBe("userMessageAction");
			if (audioRun.value.action?.action.case === "userMessageAction") {
				expect(audioRun.value.action.action.value.userMessage?.text).toBe(`Listen\n${NON_AUDIO_PLACEHOLDER}`);
			}
		}
	});
});
