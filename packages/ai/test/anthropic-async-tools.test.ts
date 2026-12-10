import { expect, it } from "bun:test";
import { convertAnthropicMessages, streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { Message, Model, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { withOfficialAnthropicEndpoint } from "./helpers";
import { testModel, userMessage } from "./helpers/uai7";
import { assistantTurn } from "./helpers/uai8";
import { captureFetch, modelFixture, userContext } from "./helpers/uai9";

const api = "anthropic-messages";
const opus = testModel({ id: "claude-opus-5-5", api, provider: "anthropic", baseUrl: "https://api.anthropic.com" });
const sonnet4 = testModel({
	id: "claude-sonnet-4-6",
	api,
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
});
const id = "toolu_async_1";
const bashCall = assistantTurn({
	api,
	provider: opus.provider,
	model: opus.id,
	stopReason: "toolUse",
	content: [{ type: "toolCall", id, name: "bash", arguments: { command: "sleep 9" } }],
});
const waitCall = assistantTurn({
	api,
	provider: opus.provider,
	model: opus.id,
	stopReason: "toolUse",
	content: [{ type: "toolCall", id: "toolu_wait_1", name: "wait", arguments: {} }],
});

function result(text: string, status?: ToolResultMessage["status"], isError = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text }],
		isError,
		timestamp: 0,
		...(status === undefined ? {} : { status }),
	};
}

const waitResult: ToolResultMessage = {
	role: "toolResult",
	toolCallId: "toolu_wait_1",
	toolName: "wait",
	content: [{ type: "text", text: "A result arrived." }],
	isError: false,
	timestamp: 0,
};

// Conversation: user -> Claude calls bash -> bash results (tail) -> encoded for target.
function encode(target: Model<typeof api>, tail: Message[], nativeAsyncTools: boolean) {
	return convertAnthropicMessages([userMessage("run the tool"), bashCall, ...tail], target, false, {
		nativeAsyncTools,
	});
}

function blocksOfType(turns: ReadonlyArray<{ content: unknown }>, type: string): Record<string, unknown>[] {
	const found: Record<string, unknown>[] = [];
	for (const turn of turns) {
		if (!Array.isArray(turn.content)) continue;
		for (const block of turn.content) {
			if (typeof block === "object" && block !== null && "type" in block && block.type === type) {
				found.push({ ...block });
			}
		}
	}
	return found;
}

it("serializes a running first result with status and no is_error", () => {
	const wire = encode(opus, [result("started", "running")], true);
	expect(blocksOfType(wire, "tool_result")).toEqual([
		{ type: "tool_result", tool_use_id: id, content: "started", status: "running" },
	]);
});

it("serializes a failed late result with status failed and no is_error", () => {
	const wire = encode(
		opus,
		[result("started", "running"), waitCall, waitResult, result("boom", "failed", true)],
		true,
	);
	const lateForId = blocksOfType(wire, "tool_result")
		.filter(block => block.tool_use_id === id)
		.at(-1);
	expect(lateForId).toMatchObject({ status: "failed", content: "boom" });
	expect(lateForId).not.toHaveProperty("is_error");
});

it("keeps is_error for results without status", () => {
	const wire = encode(opus, [result("ok")], true);
	const [block] = blocksOfType(wire, "tool_result");
	expect(block).toMatchObject({ is_error: false, content: "ok" });
	expect(block).not.toHaveProperty("status");
});

it("strips status and renders late results as user text when not native", () => {
	const wire = encode(
		sonnet4,
		[result("started", "running"), waitCall, waitResult, result("done", "completed")],
		false,
	);
	const toolResults = blocksOfType(wire, "tool_result");
	expect(toolResults.every(block => !("status" in block))).toBe(true);
	expect(toolResults.every(block => "is_error" in block)).toBe(true);
	const userTexts = wire.flatMap(turn => (typeof turn.content === "string" ? [turn.content] : []));
	expect(userTexts.join("\n")).toContain(`<late-result tool="bash" call="${id}" status="completed">`);
});

it("joins adjacent results for one call into a single block with the newest status", () => {
	const wire = encode(opus, [result("a", "running"), result("b", "completed")], true);
	const blocks = blocksOfType(wire, "tool_result");
	expect(blocks).toHaveLength(1);
	expect(blocks[0]).toMatchObject({ tool_use_id: id, status: "completed" });
});

withOfficialAnthropicEndpoint();

it("replaces the custom wait tool with wait_20261101 when native", async () => {
	const model = modelFixture({
		id: "claude-opus-5-5",
		api,
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		compat: { supportsAsyncTools: true },
	});
	const { fetch, requests } = captureFetch(() =>
		Response.json({ error: { type: "invalid_request_error", message: "x" } }, { status: 400 }),
	);
	const context = {
		...userContext("Hi"),
		tools: [
			{
				name: "wait",
				description: "Wait for a running tool call.",
				parameters: { type: "object", properties: { timeout_seconds: { type: "number" } } },
			},
		],
	};
	await streamAnthropic(model, context, { apiKey: "sk-ant-api-test", fetch }).result();
	expect(requests[0].body).toMatchObject({ tools: [{ type: "wait_20261101", name: "wait" }] });
});
