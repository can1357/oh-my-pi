import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import { digestToolInput } from "@oh-my-pi/pi-agent-core/tool-input-digest";
import type { AgentTool } from "@oh-my-pi/pi-agent-core/types";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createAssistantMessage, createUserMessage } from "./helpers";
import { llmMessages, speculativeCoordinator, speculativeReadTool } from "./helpers/uagent1";

/** A read tool recording the path each execution lane accessed. */
function recordingRead(name: string) {
	const speculativePaths: string[] = [];
	const ordinaryPaths: string[] = [];
	const tool = speculativeReadTool(
		name,
		path => {
			speculativePaths.push(path);
			return "speculative result";
		},
		path => {
			ordinaryPaths.push(path);
			return "ordinary result";
		},
	);
	return { tool, speculativePaths, ordinaryPaths };
}

describe("speculative transform reuse", () => {
	it("applies a stateful transform exactly once for an admitted direct read", async () => {
		const { tool, speculativePaths, ordinaryPaths } = recordingRead("read_once");
		let transformCalls = 0;
		let hookCalls = 0;
		const mock = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "read-once-1", name: "read_once", arguments: { path: "/tmp/spec-once" } },
					],
				},
				{ content: ["done"] },
			],
		});
		const installKey = new Uint8Array(32).fill(3);

		const messages = await agentLoop(
			[createUserMessage("run")],
			{ systemPrompt: [""], messages: [], tools: [tool] },
			{
				model: mock.model,
				convertToLlm: llmMessages,
				transformToolCallArguments: args => ({ ...args, path: `${String(args.path)}#t${++transformCalls}` }),
				beforeToolCall: async () => {
					hookCalls++;
				},
				inputDigestKey: () => installKey,
				speculativeToolExecution: {
					enabled: true,
					host: { authorize: () => ({ allowed: true, deferBeforeToolCall: true }) },
				},
			},
			undefined,
			mock.stream,
		).result();

		// The beforeToolCall gate still runs: reuse must not bypass hook policy.
		expect(hookCalls).toBe(1);
		// Admission ran the stateful transform once; reconciliation and dispatch reuse it.
		expect(transformCalls).toBe(1);
		expect(speculativePaths).toEqual(["/tmp/spec-once#t1"]);
		expect(ordinaryPaths).toEqual([]);
		// The committed result records the arguments speculation ran with, under the loop's key.
		const result = messages.find(message => message.role === "toolResult") as ToolResultMessage | undefined;
		expect(result?.inputDigest).toBe(digestToolInput({ path: "/tmp/spec-once#t1" }, () => installKey) as string);
	});

	it("revalidates an out-of-order speculative read after earlier shared effects settle", async () => {
		const schema = type({});
		let bytes = "old";
		let speculativeBytes = "";
		const readStarted = Promise.withResolvers<void>();
		const read: AgentTool<typeof schema> = {
			name: "read",
			label: "Read",
			description: "Reads current bytes",
			parameters: schema,
			approval: "read",
			speculation: {
				finalized: {
					assess: () => ({
						eligible: true,
						effect: { kind: "local_read", resources: [{ scheme: "file", path: "/file", access: "read" }] },
					}),
					async execute() {
						speculativeBytes = bytes;
						return { kind: "result", result: { content: [{ type: "text", text: bytes }] }, isError: false };
					},
				},
			},
			async execute() {
				return { content: [{ type: "text", text: bytes }] };
			},
		};
		const write: AgentTool<typeof schema> = {
			name: "bash",
			label: "Bash",
			description: "Changes bytes after the read starts",
			parameters: schema,
			approval: "exec",
			async execute() {
				await readStarted.promise;
				for (let turn = 0; turn < 20; turn++) await Promise.resolve();
				bytes = "new";
				return { content: [] };
			},
		};
		const writeCall = { type: "toolCall", id: "write", name: "bash", arguments: {} } as const;
		const readCall = { type: "toolCall", id: "read", name: "read", arguments: {} } as const;
		const message = createAssistantMessage([writeCall, readCall], "toolUse");
		const mock = createMockModel({ responses: [{ content: ["done"] }] });
		let first = true;
		const streamFn: typeof mock.stream = (model, context, options) => {
			if (!first) return mock.stream(model, context, options);
			first = false;
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: message });
				// Finalization order differs from the assistant's content order.
				stream.push({ type: "toolcall_end", contentIndex: 1, toolCall: readCall, partial: message });
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: writeCall, partial: message });
				stream.push({ type: "done", reason: "toolUse", message });
				stream.end();
			});
			return stream;
		};
		const stream = agentLoop(
			[createUserMessage("run")],
			{ systemPrompt: [""], messages: [], tools: [write, read] },
			{
				model: mock.model,
				convertToLlm: llmMessages,
				speculativeToolExecution: {
					enabled: true,
					host: { authorize: () => ({ allowed: true }), validate: () => speculativeBytes === bytes },
				},
			},
			undefined,
			streamFn,
		);
		let resultText = "";
		for await (const event of stream) {
			if (event.type === "tool_execution_start" && event.toolCallId === "read") readStarted.resolve();
			if (event.type === "tool_execution_end" && event.toolCallId === "read") {
				const content = event.result.content[0];
				if (content?.type === "text") resultText = content.text;
			}
		}
		expect(speculativeBytes).toBe("old");
		expect(resultText).toBe("new");
	});

	it("discards the stale speculative result when beforeToolCall revises admitted args", async () => {
		const { tool, speculativePaths, ordinaryPaths } = recordingRead("read_revise");
		let transformCalls = 0;
		const transformToolCallArguments = (args: Record<string, unknown>): Record<string, unknown> => ({
			...args,
			path: `${String(args.path)}#t${++transformCalls}`,
		});
		const { context, loopConfig, coordinator } = speculativeCoordinator(
			tool,
			{ host: { authorize: () => ({ allowed: true }) } },
			{ transformToolCallArguments },
		);
		const toolCall = {
			type: "toolCall" as const,
			id: "read-revise-1",
			name: "read_revise",
			arguments: { path: "/tmp/spec-original" },
		};

		coordinator.admitFinalized(context, toolCall, loopConfig, undefined);
		await coordinator.settleAdmissions();
		// Admission transformed the original path exactly once and speculated on it.
		expect(transformCalls).toBe(1);
		expect(speculativePaths).toEqual(["/tmp/spec-original#t1"]);

		// `prepareToolCallDispatch()` mutates the aliased finalized block in place when
		// `beforeToolCall` returns replacement arguments; that must force a fresh transform.
		toolCall.arguments = { path: "/tmp/spec-replacement" };
		expect(coordinator.directExecutionArgsFor(toolCall.id, toolCall.arguments)).toBeUndefined();
		const freshArgs = transformToolCallArguments(toolCall.arguments);
		expect(transformCalls).toBe(2);

		// Reconciliation drops the stale candidate, so its result can never commit.
		await coordinator.reconcileFinalCalls(new Map([[toolCall.id, { ...toolCall, arguments: freshArgs }]]));
		expect(coordinator.size).toBe(0);
		await expect(coordinator.claim(tool, toolCall, freshArgs)).resolves.toBeUndefined();

		// Ordinary dispatch executes the hook-approved replacement with fresh args.
		await tool.execute(toolCall.id, { path: "/tmp/spec-replacement#t2" });
		expect(ordinaryPaths).toEqual(["/tmp/spec-replacement#t2"]);
		await coordinator.close("test complete");
	});
});
