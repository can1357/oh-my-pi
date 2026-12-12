import { describe, expect, it } from "bun:test";
import type { AgentToolContext, ToolCallContext } from "@oh-my-pi/pi-agent-core";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { useSessionHarness } from "../helpers/agent-session-8";

function yieldCall(id: string, args: ToolCall["arguments"]): ToolCall {
	return { type: "toolCall", id, name: "yield", arguments: args };
}

describe("workpool yields under the forced last reminder", () => {
	const harness = useSessionHarness();

	it("accepts every keyed yield of one message, then ends the run", async () => {
		const owner: { session?: AgentSession } = {};
		const tools = toolSession(owner, 3);
		const { session } = harness.create({
			tools: [new YieldTool(tools)],
			mock: {
				responses: [
					{ content: [yieldCall("a", { key: 1, data: "one" }), yieldCall("b", { key: 2, data: "two" })] },
					{ content: [yieldCall("c", { key: 3, data: "three" })] },
				],
			},
			agent: { getToolContext: toolContext },
		});
		owner.session = session;
		session.forcedFinalYield = true;
		const ends: Array<[string, boolean | undefined]> = [];
		let requests = 0;
		session.subscribe(event => {
			if (event.type === "tool_execution_end") ends.push([event.toolCallId, event.isError]);
			if (event.type === "message_start" && event.message.role === "assistant") requests++;
		});
		await session.prompt("go");
		expect(ends).toEqual([
			["a", false],
			["b", false],
		]);
		expect(requests).toBe(1);
	});

	it("keeps the run open when the earlier yield of the last message was rejected, so its key is resent", async () => {
		const owner: { session?: AgentSession } = {};
		const tools = toolSession(owner, 2);
		const { session } = harness.create({
			tools: [new YieldTool(tools)],
			mock: {
				responses: [
					// `data` with `error` is rejected, and key 2 alone would end the run.
					{
						content: [
							yieldCall("a", { key: 1, data: "one", error: "boom" }),
							yieldCall("b", { key: 2, data: "two" }),
						],
					},
					{ content: [yieldCall("c", { key: 1, data: "one" })] },
				],
			},
			agent: { getToolContext: toolContext },
		});
		owner.session = session;
		session.forcedFinalYield = true;
		const ends: Array<[string, boolean | undefined]> = [];
		let requests = 0;
		session.subscribe(event => {
			if (event.type === "tool_execution_end") ends.push([event.toolCallId, event.isError]);
			if (event.type === "message_start" && event.message.role === "assistant") requests++;
		});
		await session.prompt("go");
		expect(ends).toEqual([
			["a", true],
			["b", false],
			["c", false],
		]);
		expect(requests).toBe(2);
	});

	function toolContext(toolCall?: ToolCallContext): AgentToolContext {
		return {
			sessionManager: SessionManager.inMemory(harness.cwd),
			modelRegistry: harness.modelRegistry,
			model: undefined,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
			toolCall,
		};
	}

	function toolSession(owner: { session?: AgentSession }, workPoolItems: number): ToolSession {
		return {
			cwd: harness.cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "lsp.enabled": false, "edit.mode": "replace", "edit.enforceSeenLines": false }),
			...(workPoolItems > 0
				? {
						getWorkPoolYieldItems: () =>
							Array.from({ length: workPoolItems }, (_, i) => ({ id: `p#${i + 1}`, index: i + 1 })),
					}
				: {}),
			getAgentSession: () => owner.session,
		};
	}

	it.each([
		[
			"a later call that is not a yield",
			true,
			"w",
			[
				yieldCall("a", { key: 1, data: "one" }),
				{
					type: "toolCall",
					id: "w",
					name: "write",
					arguments: { path: "marker", content: "x" },
				} satisfies ToolCall,
			],
		],
		[
			"a later incremental section outside a workpool",
			false,
			"b",
			[yieldCall("a", { type: ["a"], data: "one" }), yieldCall("b", { type: ["b"], data: "two" })],
		],
	])("ends the run on the first yield with %s", async (_name, workPool, later, content) => {
		const owner: { session?: AgentSession } = {};
		const tools = toolSession(owner, workPool ? 2 : 0);
		const { session } = harness.create({
			tools: [new YieldTool(tools), new WriteTool(tools)],
			mock: { responses: [{ content }] },
			agent: { getToolContext: toolContext },
		});
		owner.session = session;
		session.forcedFinalYield = true;
		const ends: Array<[string, boolean | undefined]> = [];
		session.subscribe(event => {
			if (event.type === "tool_execution_end") ends.push([event.toolCallId, event.isError]);
		});
		await session.prompt("go");
		// The run ends on `a`, so the call after it is cancelled instead of running.
		expect(ends).toEqual([
			["a", false],
			[later, true],
		]);
	});
});
