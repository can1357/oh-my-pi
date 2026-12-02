import { toolResult as replayedToolResult } from "./helpers/tai8";
import { assistant as replayedAssistant } from "./helpers/tai7";
import { describe, expect, test } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { streamBedrock } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import type { Context, FetchImpl, Tool } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { bedrockRequest, simplePayload } from "./helpers/uai4";
import { Type } from "@sinclair/typebox";
import { bedrockEvent, bedrockTestModel, withSkippedBedrockAuth } from "./helpers/bedrock-stream";

const context: Context = {
	systemPrompt: ["be terse"],
	messages: [{ role: "user", content: "hi", timestamp: 0 }],
	tools: [
		{
			name: "echo",
			description: "Echo text",
			parameters: Type.Object({ t: Type.String() }),
		},
	],
};

interface ToolChoicePayload {
	toolConfig?: { toolChoice?: Record<string, unknown> };
	additionalModelRequestFields?: { thinking?: unknown };
}

describe("Bedrock forced tool choice", () => {
	test.each([
		["us.anthropic.claude-opus-5-5", "auto"],
		["global.anthropic.claude-sonnet-5-5", "auto"],
		["us.anthropic.claude-opus-5", "any"],
	] as const)("maps forced tool choice on %s to %s", async (id, wire) => {
		const model = getBundledModel<"bedrock-converse-stream">("amazon-bedrock", id);
		for (const toolChoice of ["any", { type: "tool", name: "echo" }] as const) {
			const payload = await simplePayload<ToolChoicePayload>(model, context, { toolChoice, reasoning: Effort.Low });
			const named = wire === "any" && toolChoice !== "any";
			expect(payload.toolConfig?.toolChoice).toEqual(named ? { tool: { name: "echo" } } : { [wire]: {} });
			if (wire === "auto") expect(payload.additionalModelRequestFields?.thinking).toBeDefined();
			else expect(payload.additionalModelRequestFields?.thinking).toBeUndefined();
		}
	});
});

interface BedrockToolConfigPayload {
	toolConfig?: {
		tools?: Array<{ toolSpec?: { name?: string } }>;
		toolChoice?: { auto?: Record<string, never> };
	};
}

function streamFrom(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
	let index = 0;
	return new ReadableStream({
		pull(controller) {
			if (index < chunks.length) controller.enqueue(chunks[index++]);
			else controller.close();
		},
	});
}

function sentinelToolUseFetch(): FetchImpl {
	const frames = [
		bedrockEvent("messageStart", '{"role":"assistant"}'),
		bedrockEvent(
			"contentBlockStart",
			'{"contentBlockIndex":0,"start":{"toolUse":{"toolUseId":"sentinel_1","name":"__no_tools__"}}}',
		),
		bedrockEvent("contentBlockDelta", '{"contentBlockIndex":0,"delta":{"toolUse":{"input":"{}"}}}'),
		bedrockEvent("contentBlockStop", '{"contentBlockIndex":0}'),
		bedrockEvent("messageStop", '{"stopReason":"tool_use"}'),
		bedrockEvent("metadata", '{"usage":{"inputTokens":1,"outputTokens":1,"totalTokens":2}}'),
	];
	return Object.assign(
		async (_input: string | URL | Request, _init?: RequestInit) =>
			new Response(streamFrom(frames), {
				status: 200,
				headers: { "content-type": "application/vnd.amazon.eventstream" },
			}),
		{ preconnect: fetch.preconnect },
	);
}

function toolHistoryContext(): Context {
	return {
		messages: [
			{ role: "user", content: "Read the file", timestamp: 0 },
			replayedAssistant([{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "README.md" } }], {
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				model: "anthropic.claude-3-5-sonnet-20241022-v2:0",
				stopReason: "toolUse",
			}),
			replayedToolResult("call_1", "contents", {
				toolName: "read",
			}),
			{ role: "user", content: "Side-channel question", timestamp: 1 },
		],
		tools: [],
	};
}

// Bedrock rejects toolUse/toolResult history without a non-empty `toolConfig`, so a
// tool-less turn over such history advertises a `__no_tools__` sentinel instead.
describe("Bedrock tool-less turns over tool history", () => {
	test("keeps toolConfig when a no-tool ephemeral turn replays toolUse/toolResult history", async () => {
		const payload = await bedrockRequest<BedrockToolConfigPayload>(bedrockTestModel(), toolHistoryContext(), {
			toolChoice: "none",
		});

		expect(payload.toolConfig?.tools?.[0]?.toolSpec?.name).toBe("__no_tools__");
		expect(payload.toolConfig?.toolChoice?.auto).toEqual({});
	});

	test("filters sentinel toolUse blocks before they reach normal tool execution", async () => {
		await withSkippedBedrockAuth(async () => {
			const result = await streamBedrock(bedrockTestModel(), toolHistoryContext(), {
				toolChoice: "none",
				fetch: sentinelToolUseFetch(),
			}).result();

			expect(result.stopReason).toBe("stop");
			expect(result.content.some(block => block.type === "toolCall")).toBe(false);
		});
	});

	test("preserves a real caller tool literally named __no_tools__ on normal turns", async () => {
		const userTool: Tool = {
			name: "__no_tools__",
			description: "Caller-registered tool that collides with the sentinel name.",
			parameters: type({ query: type("string") }),
		};
		const context: Context = {
			messages: [{ role: "user", content: "Use my tool", timestamp: 0 }],
			tools: [userTool],
		};

		await withSkippedBedrockAuth(async () => {
			const result = await streamBedrock(bedrockTestModel(), context, {
				toolChoice: "auto",
				fetch: sentinelToolUseFetch(),
			}).result();

			expect(result.stopReason).toBe("toolUse");
			const toolCalls = result.content.filter(
				(block): block is Extract<typeof block, { type: "toolCall" }> => block.type === "toolCall",
			);
			expect(toolCalls).toHaveLength(1);
			expect(toolCalls[0]?.name).toBe("__no_tools__");
		});
	});
});
