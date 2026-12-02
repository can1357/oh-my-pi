import { describe, expect, it } from "bun:test";
import type { AgentEvent } from "@oh-my-pi/pi-agent-core";
import { defineRpcClientTool } from "@oh-my-pi/pi-coding-agent/modes";
import { RpcHostToolBridge } from "@oh-my-pi/pi-coding-agent/modes/rpc/host-tools";
import type {
	RpcHostToolCallRequest,
	RpcHostToolCancelRequest,
	RpcHostToolUpdate,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { toolReadsSkillUris } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { startFakeRpcServer } from "./helpers/ucodingagen23";

const emptyParameters = { type: "object", properties: {}, additionalProperties: false } as const;

function hostBridge() {
	const frames: Array<RpcHostToolCallRequest | RpcHostToolCancelRequest> = [];
	const bridge = new RpcHostToolBridge(frame => {
		frames.push(frame);
	});
	const callId = () => {
		const request = frames[0];
		if (request?.type !== "host_tool_call") throw new Error("Expected host_tool_call frame");
		return request.id;
	};
	return { bridge, frames, callId };
}

describe("RpcHostToolBridge", () => {
	it("forwards host tool updates and results to the pending execution", async () => {
		const { bridge, frames, callId } = hostBridge();
		const [tool] = bridge.setTools([
			{
				name: "host_sum",
				label: "Host Sum",
				description: "Adds numbers in the host process",
				parameters: {
					type: "object",
					properties: { left: { type: "number" }, right: { type: "number" } },
					required: ["left", "right"],
					additionalProperties: false,
				},
			},
		]);
		const updates: RpcHostToolUpdate["partialResult"][] = [];
		const execution = tool.execute("toolu_1", { left: 2, right: 3 }, undefined, update => {
			updates.push(update);
		});
		expect(frames).toHaveLength(1);

		bridge.handleUpdate({
			type: "host_tool_update",
			id: callId(),
			partialResult: { content: [{ type: "text", text: "working" }] },
		});
		expect(updates.map(update => update.content[0])).toEqual([{ type: "text", text: "working" }]);
		bridge.handleResult({
			type: "host_tool_result",
			id: callId(),
			result: { content: [{ type: "text", text: "5" }] },
		});
		await expect(execution).resolves.toEqual({ content: [{ type: "text", text: "5" }] });
	});

	it("emits a cancel frame when the host tool execution is aborted", async () => {
		const { bridge, frames, callId } = hostBridge();
		const [tool] = bridge.setTools([
			{ name: "host_wait", description: "Waits in the host process", parameters: emptyParameters },
		]);
		const controller = new AbortController();
		const execution = tool.execute("toolu_2", {}, controller.signal);
		controller.abort();
		expect(frames[1]).toMatchObject({ type: "host_tool_cancel", targetId: callId() });
		await expect(execution).rejects.toThrow('Host tool "host_wait" was aborted');
	});

	it("exposes skill URI readability declared by the host tool", () => {
		const [tool] = hostBridge().bridge.setTools([
			{
				name: "host_read",
				description: "Reads files in the host process",
				parameters: emptyParameters,
				readsSkillUris: true,
			},
		]);
		expect(toolReadsSkillUris(tool)).toBe(true);
	});
});

describe("RpcClient custom tools", () => {
	const ackHostTools = "respond(frame, { toolNames: frame.tools.map(tool => tool.name) });";

	it("registers host custom tools and serves tool calls over the RPC transport", async () => {
		const call = { toolCallId: "toolu_host_1", toolName: "echo_host" };
		const { client, stop } = await startFakeRpcServer(
			() => `
	const call = ${JSON.stringify(call)};
	if (frame.type === "set_host_tools") ${ackHostTools}
	if (frame.type === "prompt") {
		globalThis.promptId = frame.id;
		respond(frame);
		write({ type: "agent_start" });
		write({ type: "host_tool_call", id: "host-call-1", ...call, arguments: { message: "hello" } });
	}
	if (frame.type === "host_tool_update") {
		write({ type: "tool_execution_update", ...call, args: { message: "hello" }, partialResult: frame.partialResult });
	}
	if (frame.type === "host_tool_result") {
		write({ type: "tool_execution_end", ...call, result: frame.result, isError: frame.isError === true });
		write({ type: "agent_end", messages: [] });
		write({ type: "prompt_result", id: globalThis.promptId, agentInvoked: true, status: "completed" });
	}`,
			{
				customTools: [
					defineRpcClientTool<{ message: string }>({
						name: "echo_host",
						description: "Echo a value from the embedding host",
						parameters: {
							type: "object",
							properties: { message: { type: "string" } },
							required: ["message"],
							additionalProperties: false,
						},
						async execute(args, context) {
							context.sendUpdate(`working:${args.message}`);
							return `host:${args.message}`;
						},
					}),
				],
			},
		);
		try {
			const events = await client.promptAndWait("Trigger host tool");
			const toolEnd = events.find(
				(event): event is Extract<AgentEvent, { type: "tool_execution_end" }> =>
					event.type === "tool_execution_end",
			);
			expect(toolEnd?.toolName).toBe("echo_host");
			expect(toolEnd?.result).toEqual({ content: [{ type: "text", text: "host:hello" }] });
			const toolUpdate = events.find(
				(event): event is Extract<AgentEvent, { type: "tool_execution_update" }> =>
					event.type === "tool_execution_update",
			);
			expect(toolUpdate?.partialResult).toEqual({ content: [{ type: "text", text: "working:hello" }] });
		} finally {
			await stop();
		}
	});

	it("preserves skill URI readability across the host tool wire frame", async () => {
		const { dir, stop } = await startFakeRpcServer(
			serverDir => `
	if (frame.type !== "set_host_tools") return;
	require("fs").writeFileSync(${JSON.stringify(serverDir.join("tools.json"))}, JSON.stringify(frame.tools));
	${ackHostTools}`,
			{
				customTools: [
					defineRpcClientTool({
						name: "host_read",
						description: "Reads files in the host process",
						parameters: emptyParameters,
						readsSkillUris: true,
						async execute() {
							return "ok";
						},
					}),
				],
			},
		);
		try {
			expect(await Bun.file(dir.join("tools.json")).json()).toMatchObject([
				{ name: "host_read", readsSkillUris: true },
			]);
		} finally {
			await stop();
		}
	});
});
