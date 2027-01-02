import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { type CursorExecResolvedCarrier, kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { AdvisorToolFactory } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { emptyUsage } from "../helpers/retry-fallback-harness";
import { stubTool, useSessionHarness } from "../helpers/agent-session-8";
import { withEnv } from "../helpers/Ucodingagen4";

const harness = useSessionHarness();
const MAIN_TOOLS = [stubTool("read"), stubTool("grep"), stubTool("bash")];

function readTool(execute: AgentTool["execute"]): AgentTool {
	return {
		name: "read",
		label: "read",
		description: "read fixture",
		parameters: type({ path: "string" }),
		approval: args => (JSON.stringify(args).includes("ssh://") ? "exec" : "read"),
		execute,
	};
}

/** Streams one scripted assistant reply per request, recording each request's context. */
function scripted(replies: Array<Partial<AssistantMessage>>) {
	const contexts: Context[] = [];
	const sideStreamFn: StreamFn = (model, context) => {
		contexts.push(context);
		const reply: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
			...replies[contexts.length - 1],
		};
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			for (const block of reply.content) {
				if (block.type === "text")
					stream.push({ type: "text_delta", contentIndex: 0, delta: block.text, partial: reply });
				if (block.type === "thinking")
					stream.push({ type: "thinking_delta", contentIndex: 0, delta: block.thinking, partial: reply });
			}
			stream.push({ type: "done", reason: reply.stopReason === "toolUse" ? "toolUse" : "stop", message: reply });
		});
		return stream;
	};
	return { contexts, sideStreamFn };
}

const call = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});

function toolResults(context: Context): ToolResultMessage[] {
	return context.messages.filter((message): message is ToolResultMessage => message.role === "toolResult");
}

function sideSlate(execute: AgentTool["execute"]) {
	const release = vi.fn();
	const create = vi.fn((names: ReadonlySet<string>) => ({
		tools: names.has("read") ? [readTool(execute)] : [],
		release,
	}));
	const factory: AdvisorToolFactory = { names: () => ["read"], create };
	return { factory, create, release };
}

describe("side turns with read tools", () => {
	it("runs allowed calls from a fresh slate, refuses others, and answers from the results", async () => {
		const sideRead = vi.fn<AgentTool["execute"]>(async () => ({
			content: [{ type: "text", text: "banner = blue" }],
		}));
		const mainRead = vi.fn<AgentTool["execute"]>(async () => ({ content: [{ type: "text", text: "main" }] }));
		const { factory, release } = sideSlate(sideRead);
		const { contexts, sideStreamFn } = scripted([
			{
				content: [
					{ type: "text", text: "Checking." },
					call("c1", "read", { path: "banner.ts" }),
					call("c2", "write", { path: "banner.ts" }),
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "The banner is blue." }] },
		]);
		const { session } = harness.create({
			tools: [{ ...stubTool("read"), execute: mainRead }, stubTool("write")],
			config: { sideStreamFn, sideTools: factory },
		});

		const result = await session.runEphemeralTurn({
			promptText: "What colour is the banner?",
			readTools: { names: ["read"], maxRounds: 2 },
		});

		expect(result.replyText).toBe("Checking.\n\nThe banner is blue.");
		// Main's own read never runs: its tool state stays untouched.
		expect(mainRead).not.toHaveBeenCalled();
		expect(sideRead).toHaveBeenCalledTimes(1);
		expect(sideRead.mock.calls[0]![1]).toEqual({ path: "banner.ts" });
		expect(contexts).toHaveLength(2);
		const [read, write] = toolResults(contexts[1]!);
		expect(read).toMatchObject({ toolCallId: "c1", isError: false, content: [{ text: "banner = blue" }] });
		expect(write).toMatchObject({ toolCallId: "c2", isError: true });
		// Nothing of the side rounds lands in main's transcript.
		expect(session.messages.some(message => message.role === "toolResult")).toBe(false);
		expect(release).toHaveBeenCalledTimes(1);
	});

	it("streams each round's thinking apart from the reply", async () => {
		const sideRead = vi.fn<AgentTool["execute"]>(async () => ({ content: [{ type: "text", text: "x" }] }));
		const { factory } = sideSlate(sideRead);
		const { sideStreamFn } = scripted([
			{
				content: [{ type: "thinking", thinking: "Look first." }, call("c", "read", { path: "a" })],
				stopReason: "toolUse",
			},
			{
				content: [
					{ type: "thinking", thinking: "Now answer." },
					{ type: "text", text: "Done" },
				],
			},
		]);
		const { session } = harness.create({ tools: MAIN_TOOLS, config: { sideStreamFn, sideTools: factory } });
		let thinking = "";
		const result = await session.runEphemeralTurn({
			promptText: "Look around",
			readTools: { names: ["read"] },
			onThinkingDelta: delta => {
				thinking += delta;
			},
		});
		expect(thinking).toBe("Look first.\n\nNow answer.");
		expect(result.replyText).toBe("Done");
	});

	it("refuses calls past the round budget once, then stops", async () => {
		const sideRead = vi.fn<AgentTool["execute"]>(async () => ({ content: [{ type: "text", text: "x" }] }));
		const { factory } = sideSlate(sideRead);
		const again = { content: [call("c", "read", { path: "a" })], stopReason: "toolUse" as const };
		const { contexts, sideStreamFn } = scripted([again, again, again, again]);
		const { session } = harness.create({ tools: MAIN_TOOLS, config: { sideStreamFn, sideTools: factory } });

		await session.runEphemeralTurn({ promptText: "Look around", readTools: { names: ["read"], maxRounds: 1 } });

		expect(sideRead).toHaveBeenCalledTimes(1);
		// Round one runs, round two is refused, round three's calls end the turn.
		expect(contexts).toHaveLength(3);
		const refusal = toolResults(contexts[2]!).at(-1);
		expect(refusal?.isError).toBe(true);
	});

	it("without maxRounds keeps running calls until the model stops, and a cancel stops a running call", async () => {
		const sideRead = vi.fn<AgentTool["execute"]>(async () => ({ content: [{ type: "text", text: "x" }] }));
		const { factory } = sideSlate(sideRead);
		const again = { content: [call("c", "read", { path: "a" })], stopReason: "toolUse" as const };
		const { contexts, sideStreamFn } = scripted([
			again,
			again,
			again,
			again,
			again,
			{ content: [{ type: "text", text: "Done" }] },
		]);
		const { session } = harness.create({ tools: MAIN_TOOLS, config: { sideStreamFn, sideTools: factory } });

		const result = await session.runEphemeralTurn({ promptText: "Look around", readTools: { names: ["read"] } });
		expect(result.replyText).toBe("Done");
		expect(sideRead).toHaveBeenCalledTimes(5);
		expect(contexts).toHaveLength(6);

		const started = Promise.withResolvers<void>();
		let toolSignal: AbortSignal | undefined;
		const hanging = sideSlate(async (_id, _args, signal) => {
			toolSignal = signal;
			started.resolve();
			const aborted = Promise.withResolvers<never>();
			signal?.addEventListener("abort", () => aborted.reject(signal.reason));
			return aborted.promise;
		});
		const second = scripted([again, { content: [{ type: "text", text: "late" }] }]);
		const { session: cancelled } = harness.create({
			tools: MAIN_TOOLS,
			config: { sideStreamFn: second.sideStreamFn, sideTools: hanging.factory },
		});
		const abort = new AbortController();
		const turn = cancelled.runEphemeralTurn({
			promptText: "Q",
			readTools: { names: ["read"] },
			signal: abort.signal,
		});
		await started.promise;
		abort.abort();
		await expect(turn).rejects.toThrow();
		expect(toolSignal?.aborted).toBe(true);
		expect(second.contexts).toHaveLength(1);
	});

	it("starts no round for calls cut off by the token limit or already resolved by Cursor", async () => {
		const sideRead = vi.fn<AgentTool["execute"]>(async () => ({ content: [{ type: "text", text: "x" }] }));
		const { factory } = sideSlate(sideRead);
		const resolved = call("r", "read", { path: "a" });
		(resolved as CursorExecResolvedCarrier)[kCursorExecResolved] = true;
		const cases: Array<Partial<AssistantMessage>> = [
			{ content: [{ type: "text", text: "Cut" }, call("c", "read", { path: "a" })], stopReason: "length" },
			{ content: [{ type: "text", text: "Resolved" }, resolved], stopReason: "toolUse" },
		];
		for (const reply of cases) {
			const { contexts, sideStreamFn } = scripted([reply]);
			const { session } = harness.create({ tools: MAIN_TOOLS, config: { sideStreamFn, sideTools: factory } });
			await session.runEphemeralTurn({ promptText: "Q", readTools: { names: ["read"] } });
			expect(contexts).toHaveLength(1);
		}
		expect(sideRead).not.toHaveBeenCalled();
	});

	it("builds no slate for names the factory cannot build", async () => {
		const sideRead = vi.fn<AgentTool["execute"]>(async () => ({ content: [{ type: "text", text: "x" }] }));
		const { factory, create } = sideSlate(sideRead);
		const { contexts, sideStreamFn } = scripted([
			{ content: [{ type: "text", text: "Answer" }, call("c", "grep", { path: "a" })], stopReason: "toolUse" },
		]);
		const { session } = harness.create({ tools: MAIN_TOOLS, config: { sideStreamFn, sideTools: factory } });

		await session.runEphemeralTurn({ promptText: "Q", readTools: { names: ["grep"] } });
		expect(create).not.toHaveBeenCalled();
		expect(contexts).toHaveLength(1);
	});

	it("hands tools their arguments without the harness intent `i`, unless their schema declares it", async () => {
		const received: Array<[string, unknown]> = [];
		const record =
			(name: string): AgentTool["execute"] =>
			async (_id, args) => {
				received.push([name, args]);
				return { content: [{ type: "text", text: "ok" }] };
			};
		const ownsIntent: AgentTool = {
			name: "grep",
			label: "grep",
			description: "grep fixture whose schema owns `i`",
			parameters: type({ i: "string", path: "string" }),
			approval: "read",
			execute: record("grep"),
		};
		const factory: AdvisorToolFactory = {
			names: () => ["read", "grep"],
			create: () => ({ tools: [readTool(record("read")), ownsIntent] }),
		};
		const { sideStreamFn } = scripted([
			{
				content: [
					call("c1", "read", { i: "Check the banner", path: "banner.ts" }),
					call("c2", "grep", { i: "insensitive", path: "src" }),
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "Done" }] },
		]);
		const { session } = harness.create({ tools: MAIN_TOOLS, config: { sideStreamFn, sideTools: factory } });

		await session.runEphemeralTurn({ promptText: "Q", readTools: { names: ["read", "grep"] } });

		expect(received).toEqual([
			["read", { path: "banner.ts" }],
			["grep", { i: "insensitive", path: "src" }],
		]);
	});

	it("refuses a call of an allowed tool that does more than read", async () => {
		const sideRead = vi.fn<AgentTool["execute"]>(async () => ({ content: [{ type: "text", text: "x" }] }));
		const { factory } = sideSlate(sideRead);
		const { contexts, sideStreamFn } = scripted([
			{ content: [call("c", "read", { path: "ssh://host/file" })], stopReason: "toolUse" },
			{ content: [{ type: "text", text: "Done" }] },
		]);
		const { session } = harness.create({
			tools: MAIN_TOOLS,
			config: { sideStreamFn, sideTools: factory },
		});

		await session.runEphemeralTurn({ promptText: "Q", readTools: { names: ["read"] } });

		expect(sideRead).not.toHaveBeenCalled();
		expect(toolResults(contexts[1]!)[0]).toMatchObject({ toolCallId: "c", isError: true });
	});

	it("runs the Tern tool only for a turn that asks for it, never main's bash", async () => {
		const mainBash = vi.fn<AgentTool["execute"]>(async () => ({ content: [{ type: "text", text: "main" }] }));
		const ternBash = vi.fn<AgentTool["execute"]>(async () => ({ content: [{ type: "text", text: "blocks" }] }));
		const { factory } = sideSlate(async () => ({ content: [] }));
		for (const tern of ["look", undefined] as const) {
			const { contexts, sideStreamFn } = scripted([
				{ content: [call("c", "bash", { command: "tern ls" })], stopReason: "toolUse" },
				{ content: [{ type: "text", text: "Done" }] },
			]);
			const { session } = harness.create({
				tools: [stubTool("read"), { ...stubTool("bash"), execute: mainBash }],
				config: {
					sideStreamFn,
					sideTools: factory,
					sideTernTool: () => ({
						name: "bash",
						label: "Tern",
						description: "tern fixture",
						parameters: type({ command: "string" }),
						approval: "read",
						execute: ternBash,
					}),
				},
			});
			// The reminder names the session's own pane; the tool is only ever offered inside one.
			await withEnv({ TERN_PANE_SOCKET: "/tmp/tern.sock", TERN_PANE: "5" }, () =>
				session.runEphemeralTurn({ promptText: "Q", readTools: { names: ["read"], tern } }),
			);
			expect(toolResults(contexts[1]!)[0]?.isError).toBe(!tern);
		}
		expect(ternBash).toHaveBeenCalledTimes(1);
		expect(mainBash).not.toHaveBeenCalled();
	});

	it("offers no Tern tool to a session without bash", async () => {
		const sideTernTool = vi.fn(() => undefined);
		const { factory } = sideSlate(async () => ({ content: [] }));
		const { sideStreamFn } = scripted([{ content: [{ type: "text", text: "Done" }] }]);
		const { session } = harness.create({
			tools: [stubTool("read")],
			config: { sideStreamFn, sideTools: factory, sideTernTool },
		});
		await session.runEphemeralTurn({ promptText: "Q", readTools: { names: ["read"], tern: "actions" } });
		expect(sideTernTool).not.toHaveBeenCalled();
	});

	it("runs no tool without readTools, as before", async () => {
		const sideRead = vi.fn<AgentTool["execute"]>(async () => ({ content: [{ type: "text", text: "x" }] }));
		const { factory, create } = sideSlate(sideRead);
		const { contexts, sideStreamFn } = scripted([
			{ content: [{ type: "text", text: "Answer" }, call("c", "read", { path: "a" })], stopReason: "toolUse" },
		]);
		const { session } = harness.create({ tools: MAIN_TOOLS, config: { sideStreamFn, sideTools: factory } });

		expect((await session.runEphemeralTurn({ promptText: "Question" })).replyText).toBe("Answer");
		expect(contexts).toHaveLength(1);
		expect(create).not.toHaveBeenCalled();
		expect(sideRead).not.toHaveBeenCalled();
	});
});
