import { describe, expect, it } from "bun:test";
import { type BedrockOptions, streamBedrock } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import type { AssistantMessage, AssistantMessageEvent, Context, Model } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { BEDROCK_TEST_CONTEXT, bedrockEvent, bedrockTestModel } from "./helpers/bedrock-stream";
import { userMessage } from "./helpers/uai7";
import { assistantTurn, capturePayload } from "./helpers/uai8";

type BedrockStreamOptions = BedrockOptions;

type Payload = {
	additionalModelRequestFields?: { reasoning?: { effort?: string; summary?: string } };
	messages?: { role: string; content: Record<string, unknown>[] }[];
};

const MODEL_ID = "global.amazon.ergo-1.0";
const ergoModel = () => bedrockTestModel({ id: MODEL_ID, reasoning: true });

function streamResult(frames: Uint8Array[], model: Model<"bedrock-converse-stream"> = ergoModel()) {
	return streamBedrock(model, BEDROCK_TEST_CONTEXT, {
		bearerToken: "test-token",
		fetch: async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						for (const frame of frames) controller.enqueue(frame);
						controller.close();
					},
				}),
				{ headers: { "content-type": "application/vnd.amazon.eventstream" } },
			),
	}).result();
}

function terminalFrames(contentFrames: Uint8Array[]): Uint8Array[] {
	return [
		bedrockEvent("messageStart", JSON.stringify({ role: "assistant" })),
		...contentFrames,
		bedrockEvent("messageStop", JSON.stringify({ stopReason: "end_turn" })),
	];
}

describe("Bedrock reasoning summaries", () => {
	it("requests an Ergo summary at the selected effort", async () => {
		const payload = await capturePayload<Payload, Model<"bedrock-converse-stream">, BedrockStreamOptions>(
			streamBedrock,
			ergoModel(),
			BEDROCK_TEST_CONTEXT,
			{ bearerToken: "test-token", reasoning: Effort.High },
		);
		expect(payload.additionalModelRequestFields?.reasoning).toEqual({ effort: "high", summary: "auto" });
	});

	it("omits reasoning.summary when the caller hides thinking summaries", async () => {
		const payload = await capturePayload<Payload, Model<"bedrock-converse-stream">, BedrockStreamOptions>(
			streamBedrock,
			ergoModel(),
			BEDROCK_TEST_CONTEXT,
			{
				bearerToken: "test-token",
				reasoning: Effort.Medium,
				reasoningSummary: null,
			},
		);
		expect(payload.additionalModelRequestFields?.reasoning).toEqual({ effort: "medium" });
	});

	it("does not add summary to effort models that do not advertise it", async () => {
		const model = bedrockTestModel({
			id: "global.moonshotai.kimi-k3.1",
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
		});
		const payload = await capturePayload<Payload, Model<"bedrock-converse-stream">, BedrockStreamOptions>(
			streamBedrock,
			model,
			BEDROCK_TEST_CONTEXT,
			{ bearerToken: "test-token", reasoning: Effort.High },
		);
		expect(payload.additionalModelRequestFields?.reasoning).toEqual({ effort: "high" });
	});

	it("streams readable summary text as a thinking block", async () => {
		const result = await streamResult(
			terminalFrames([
				bedrockEvent(
					"contentBlockDelta",
					JSON.stringify({ contentBlockIndex: 0, delta: { reasoningContent: { text: "Check " } } }),
				),
				bedrockEvent(
					"contentBlockDelta",
					JSON.stringify({
						contentBlockIndex: 0,
						delta: { reasoningContent: { text: "the cache", signature: "sig-1" } },
					}),
				),
				bedrockEvent("contentBlockStop", JSON.stringify({ contentBlockIndex: 0 })),
				bedrockEvent("contentBlockDelta", JSON.stringify({ contentBlockIndex: 1, delta: { text: "391" } })),
				bedrockEvent("contentBlockStop", JSON.stringify({ contentBlockIndex: 1 })),
			]),
		);
		expect(result.content).toMatchObject([
			{ type: "thinking", thinking: "Check the cache", thinkingSignature: "sig-1", summary: true },
			{ type: "text", text: "391" },
		]);
	});
});

describe("Bedrock encrypted reasoning", () => {
	it("preserves redactedContent for same-model replay", async () => {
		const first = Buffer.from("first-half");
		const second = Buffer.from("-second-half");
		const result = await streamResult(
			terminalFrames([
				bedrockEvent(
					"contentBlockDelta",
					JSON.stringify({
						contentBlockIndex: 0,
						delta: { reasoningContent: { redactedContent: first.toString("base64") } },
					}),
				),
				bedrockEvent(
					"contentBlockDelta",
					JSON.stringify({
						contentBlockIndex: 0,
						delta: { reasoningContent: { redactedContent: second.toString("base64") } },
					}),
				),
				bedrockEvent("contentBlockStop", JSON.stringify({ contentBlockIndex: 0 })),
				bedrockEvent("contentBlockDelta", JSON.stringify({ contentBlockIndex: 1, delta: { text: "391" } })),
				bedrockEvent("contentBlockStop", JSON.stringify({ contentBlockIndex: 1 })),
			]),
		);
		const expected = Buffer.concat([first, second]).toString("base64");
		expect(result.content).toMatchObject([
			{ type: "redactedThinking", data: expected },
			{ type: "text", text: "391" },
		]);

		const context: Context = {
			messages: [
				userMessage("Think first"),
				assistantTurn({
					api: "bedrock-converse-stream",
					provider: "amazon-bedrock",
					model: MODEL_ID,
					content: result.content,
				}),
				userMessage("Continue"),
			],
		};
		const payload = await capturePayload<Payload, Model<"bedrock-converse-stream">, BedrockStreamOptions>(
			streamBedrock,
			ergoModel(),
			context,
			{ bearerToken: "test-token", cacheRetention: "none" },
		);
		expect(payload.messages?.[1]?.content).toEqual([
			{ reasoningContent: { redactedContent: expected } },
			{ text: "391" },
		]);
	});

	it("replays only the encrypted form when a turn has both summary and encrypted reasoning", async () => {
		const context: Context = {
			messages: [
				userMessage("Think first"),
				assistantTurn({
					api: "bedrock-converse-stream",
					provider: "amazon-bedrock",
					model: MODEL_ID,
					content: [
						{ type: "thinking", thinking: "Summary of the reasoning", summary: true },
						{ type: "redactedThinking", data: "ZW5jcnlwdGVk" },
						{ type: "text", text: "391" },
					],
				}),
				userMessage("Continue"),
			],
		};
		const payload = await capturePayload<Payload, Model<"bedrock-converse-stream">, BedrockStreamOptions>(
			streamBedrock,
			ergoModel(),
			context,
			{ bearerToken: "test-token", cacheRetention: "none" },
		);
		expect(payload.messages?.[1]?.content).toEqual([
			{ reasoningContent: { redactedContent: "ZW5jcnlwdGVk" } },
			{ text: "391" },
		]);
	});

	it.each(["summary-first", "encrypted-first"] as const)(
		"keeps both reasoning forms from one content index (%s) in order",
		async order => {
			const first = Buffer.from("encrypted-sibling");
			const summary = bedrockEvent(
				"contentBlockDelta",
				JSON.stringify({ contentBlockIndex: 0, delta: { reasoningContent: { text: "summary" } } }),
			);
			const encrypted = bedrockEvent(
				"contentBlockDelta",
				JSON.stringify({
					contentBlockIndex: 0,
					delta: { reasoningContent: { redactedContent: first.toString("base64") } },
				}),
			);
			const result = await streamResult(
				terminalFrames([
					...(order === "summary-first" ? [summary, encrypted] : [encrypted, summary]),
					bedrockEvent("contentBlockStop", JSON.stringify({ contentBlockIndex: 0 })),
					bedrockEvent("contentBlockDelta", JSON.stringify({ contentBlockIndex: 1, delta: { text: "391" } })),
					bedrockEvent("contentBlockStop", JSON.stringify({ contentBlockIndex: 1 })),
				]),
			);
			expect(result.content).toMatchObject(
				order === "summary-first"
					? [
							{ type: "thinking", thinking: "summary", summary: true },
							{ type: "redactedThinking", data: first.toString("base64") },
							{ type: "text", text: "391" },
						]
					: [
							{ type: "redactedThinking", data: first.toString("base64") },
							{ type: "thinking", thinking: "summary", summary: true },
							{ type: "text", text: "391" },
						],
			);
			const events: AssistantMessageEvent[] = [];
			const streamed = streamBedrock(ergoModel(), BEDROCK_TEST_CONTEXT, {
				bearerToken: "test-token",
				fetch: async () =>
					new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								for (const frame of terminalFrames([
									...(order === "summary-first" ? [summary, encrypted] : [encrypted, summary]),
									bedrockEvent("contentBlockStop", JSON.stringify({ contentBlockIndex: 0 })),
									bedrockEvent(
										"contentBlockDelta",
										JSON.stringify({ contentBlockIndex: 1, delta: { text: "391" } }),
									),
									bedrockEvent("contentBlockStop", JSON.stringify({ contentBlockIndex: 1 })),
								])) {
									controller.enqueue(frame);
								}
								controller.close();
							},
						}),
						{ headers: { "content-type": "application/vnd.amazon.eventstream" } },
					),
			});
			for await (const event of streamed) events.push(event);
			const summaryStart = events.find(
				event => event.type === "thinking_start" && event.contentIndex === (order === "summary-first" ? 0 : 1),
			);
			expect(summaryStart).toBeDefined();
			expect(
				events.some(event => event.type === "thinking_end" && event.contentIndex === summaryStart?.contentIndex),
			).toBe(true);
			expect(
				events.every(event => event.type !== "thinking_delta" || event.contentIndex === summaryStart?.contentIndex),
			).toBe(true);
		},
	);

	it("replays only the encrypted form when the summary is signed too", async () => {
		const context: Context = {
			messages: [
				userMessage("Think first"),
				assistantTurn({
					api: "bedrock-converse-stream",
					provider: "amazon-bedrock",
					model: MODEL_ID,
					content: [
						{
							type: "thinking",
							thinking: "Signed summary",
							thinkingSignature: "sig-1",
							summary: true,
						},
						{ type: "redactedThinking", data: "ZW5jcnlwdGVk" },
						{ type: "text", text: "391" },
					],
				}),
				userMessage("Continue"),
			],
		};
		const payload = await capturePayload<Payload, Model<"bedrock-converse-stream">, BedrockStreamOptions>(
			streamBedrock,
			ergoModel(),
			context,
			{ bearerToken: "test-token", cacheRetention: "none" },
		);
		expect(payload.messages?.[1]?.content).toEqual([
			{ reasoningContent: { redactedContent: "ZW5jcnlwdGVk" } },
			{ text: "391" },
		]);
	});

	it("keeps an interrupted encrypted block out of the replay history", async () => {
		const result: AssistantMessage = await streamBedrock(ergoModel(), BEDROCK_TEST_CONTEXT, {
			bearerToken: "test-token",
			fetch: async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(bedrockEvent("messageStart", JSON.stringify({ role: "assistant" })));
							controller.enqueue(
								bedrockEvent(
									"contentBlockDelta",
									JSON.stringify({
										contentBlockIndex: 0,
										delta: { reasoningContent: { redactedContent: "cGFydGlhbA==" } },
									}),
								),
							);
							controller.close();
						},
					}),
					{ headers: { "content-type": "application/vnd.amazon.eventstream" } },
				),
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.content).toEqual([]);
	});
});
