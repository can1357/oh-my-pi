import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AgentContext,
	type AgentMessage,
	type AgentTool,
	type AgentToolContext,
	agentLoop,
} from "@oh-my-pi/pi-agent-core";
import { type } from "@oh-my-pi/omptype";
import type { Message, ToolCall } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { earlierCalls, OBSERVED_BY } from "@oh-my-pi/pi-coding-agent/tools/earlier-calls";
import { specialToolCommands } from "@oh-my-pi/pi-coding-agent/tools/resolve";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(directories.splice(0).map(directory => removeWithRetries(directory)));
});

async function createSession(overrides: Partial<ToolSession> = {}): Promise<ToolSession> {
	const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "plan-propose-order-")));
	directories.push(directory);
	return {
		cwd: directory,
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		getSessionId: () => "plan-propose-order",
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "lsp.enabled": false }),
		getArtifactsDir: () => path.join(directory, "artifacts"),
		...overrides,
	} as unknown as ToolSession;
}

async function runBatch(
	tools: AgentContext["tools"],
	calls: ToolCall[],
	onStart?: (toolCallId: string) => void,
): Promise<void> {
	const mock = createMockModel({ responses: [{ content: calls }, { content: ["done"] }] });
	const stream = agentLoop(
		[{ role: "user", content: "Run the calls", timestamp: Date.now() }],
		{ systemPrompt: [], messages: [], tools },
		{
			model: mock.model,
			convertToLlm: (all: AgentMessage[]) =>
				all.filter(
					message => message.role === "user" || message.role === "assistant" || message.role === "toolResult",
				) as Message[],
			getToolContext: toolCall => ({ toolCall }) as AgentToolContext,
		},
		undefined,
		mock.stream,
	);
	for await (const event of stream) {
		if (event.type === "tool_execution_start") onStart?.(event.toolCallId);
	}
}

const call = (id: string, name: string, args: ToolCall["arguments"]): ToolCall => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});

const commandSchema = type({});

describe("a plan written and proposed in one message (#22180)", () => {
	it("orders a later command after a local:// write, which needs no approval", async () => {
		const session = await createSession();
		let waited = false;
		// Stands in for `bash`: a command waits for the batch's earlier writes, and nothing else.
		const command: AgentTool<typeof commandSchema> = {
			name: "command",
			label: "Command",
			description: "Waits like bash",
			parameters: commandSchema,
			approval: "exec",
			async execute(_id, _params, signal, _onUpdate, context) {
				const earlier = earlierCalls(context, signal, OBSERVED_BY.exec);
				waited = earlier !== undefined;
				await earlier;
				return { content: [{ type: "text", text: "ran" }] };
			},
		};
		await runBatch(
			[new WriteTool(session), command],
			[call("write", "write", { path: "local://new-plan.md", content: "# New\n" }), call("cmd", "command", {})],
		);
		expect(waited).toBe(true);
	});

	it("runs propose after every earlier call of its message", async () => {
		const held = Promise.withResolvers<void>();
		const order: string[] = [];
		const session = await createSession({
			peekPlanProposalHandler: () => async title => {
				order.push(`propose ${title}`);
				return { content: [{ type: "text", text: "Plan ready for review." }] };
			},
		} as Partial<ToolSession>);
		const slow: AgentTool<typeof commandSchema> = {
			name: "slow",
			label: "Slow",
			description: "Writes the plan late",
			parameters: commandSchema,
			approval: "read",
			async execute() {
				await held.promise;
				order.push("slow");
				return { content: [{ type: "text", text: "wrote" }] };
			},
		};
		const propose = specialToolCommands(session).find(tool => tool.name === "propose");
		if (!propose) throw new Error("propose tool missing");
		// The earlier call finishes only once propose has started: a propose that skips its wait runs first.
		await runBatch([slow, propose], [call("slow", "slow", {}), call("propose", "propose", { title: "new" })], id => {
			if (id === "propose") setImmediate(held.resolve);
		});
		expect(order).toEqual(["slow", "propose new"]);
	});
});
