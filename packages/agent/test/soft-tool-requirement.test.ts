import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentLoopConfig, AgentMessage, AgentTool, SoftToolRequirement } from "@oh-my-pi/pi-agent-core/types";
import type { Message, Model, ToolChoice } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModelOptions, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createHarmonyMitigationModel, createUserMessage } from "./helpers";

const convertToLlm = (messages: AgentMessage[]): Message[] =>
	messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];

const call = (id: string, name: string, args: Record<string, unknown> = {}): MockResponse => ({
	content: [{ type: "toolCall", id, name, arguments: args }],
});

function tool(
	name: string,
	parameters: AgentTool["parameters"],
	run: (args: Record<string, string>) => void,
): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters,
		async execute(_id, args) {
			run(args as Record<string, string>);
			return { content: [{ type: "text", text: "ok" }], details: {} };
		},
	} as AgentTool;
}

/**
 * A host that gates `resolve` as a soft requirement while a preview is pending, mirroring
 * coding-agent's pending invoker: `getToolChoice` peeks (never consumes) until `resolve` runs.
 */
function softResolveHarness() {
	const runs = { resolve: 0, peek: 0 };
	let pending = true;
	const reminder = createUserMessage("<system-reminder>Resolve the pending preview.</system-reminder>");
	const tools = [
		tool("resolve", type({}), () => {
			runs.resolve++;
			pending = false;
		}),
		tool("peek", type({}), () => {
			runs.peek++;
		}),
	];
	const getToolChoice = (): SoftToolRequirement | undefined =>
		pending ? { soft: true, id: "preview-1", toolName: "resolve", reminder: [reminder] } : undefined;
	return { tools, getToolChoice, reminder, runs };
}

/** A `bash` tool whose `resolve …` commands satisfy a soft requirement that `satisfies` checks. */
function bashResolveHarness(extra: Partial<SoftToolRequirement> = {}) {
	const commands: string[] = [];
	let pending = true;
	const bash = tool("bash", type({ command: "string" }), ({ command }) => {
		commands.push(command);
		if (command.startsWith("resolve")) pending = false;
	});
	const getToolChoice = (): SoftToolRequirement | undefined =>
		pending
			? {
					soft: true,
					id: "preview-1",
					toolName: "bash",
					satisfies: toolCall => {
						const command = toolCall.arguments?.command;
						return toolCall.name === "bash" && typeof command === "string" && command.startsWith("resolve");
					},
					reminder: [
						createUserMessage("<system-reminder>Run `resolve` to finalize the preview.</system-reminder>"),
					],
					...extra,
				}
			: undefined;
	return { bash, getToolChoice, commands };
}

async function runLoop(
	responses: MockResponse[],
	tools: AgentTool[],
	getToolChoice: AgentLoopConfig["getToolChoice"],
	options: { mock?: MockModelOptions; model?: Model } = {},
) {
	const mock = createMockModel({ ...options.mock, responses });
	const stream = agentLoop(
		[createUserMessage("go")],
		{ systemPrompt: ["sys"], messages: [], tools },
		{ model: options.model ?? mock.model, convertToLlm, getToolChoice },
		undefined,
		mock.stream,
	);
	for await (const _ of stream);
	const messages = await stream.result();
	const resultText = (toolCallId: string) => {
		const result = messages.find(m => m.role === "toolResult" && m.toolCallId === toolCallId);
		if (result?.role !== "toolResult") throw new Error(`missing tool result for ${toolCallId}`);
		return result.content.map(block => (block.type === "text" ? block.text : "")).join("");
	};
	return { messages, resultText, toolChoices: mock.calls.map(c => c.options?.toolChoice) };
}

describe("agentLoop soft tool requirement", () => {
	it("never forces tool_choice when the model complies with the reminder", async () => {
		const h = softResolveHarness();
		const { messages, toolChoices } = await runLoop(
			[call("c1", "resolve"), { content: ["done"] }],
			h.tools,
			h.getToolChoice,
		);
		expect(h.runs.resolve).toBe(1);
		expect(toolChoices).toEqual([undefined, undefined]);
		// The reminder was injected exactly once (on the new requirement id).
		expect(messages.filter(m => m === h.reminder)).toHaveLength(1);
	});

	it.each<[string, MockResponse, string | undefined]>([
		["a detour tool batch, skipping it", call("p1", "peek"), "p1"],
		["a bare-text turn instead of yielding", { content: ["I'll get to it later."] }, undefined],
	])("force-escalates resolve on the next turn after %s", async (_name, first, skippedCall) => {
		const h = softResolveHarness();
		const { resultText, toolChoices } = await runLoop(
			[first, call("r1", "resolve"), { content: ["done"] }],
			h.tools,
			h.getToolChoice,
		);
		expect(h.runs).toEqual({ peek: 0, resolve: 1 });
		expect(toolChoices.slice(0, 2)).toEqual([undefined, { type: "tool", name: "resolve" }]);
		// A skipped call still gets a paired tool result (API pairing).
		if (skippedCall) expect(resultText(skippedCall)).toBeTruthy();
	});

	it("uses the satisfies predicate over bare name matching for compliance", async () => {
		const h = bashResolveHarness();
		const { resultText, toolChoices } = await runLoop(
			[
				// The requirement's tool name, but a command that resolves nothing.
				call("b1", "bash", { command: "echo hi" }),
				call("b2", "bash", { command: "resolve 'preview ok'" }),
				{ content: ["done"] },
			],
			[h.bash],
			h.getToolChoice,
		);
		// The non-satisfying run was skipped, not executed.
		expect(h.commands).toEqual(["resolve 'preview ok'"]);
		// Escalation still forces the requirement's tool name.
		expect(toolChoices.slice(0, 2)).toEqual([undefined, { type: "tool", name: "bash" }]);
		expect(resultText("b1")).toBeTruthy();
	});

	it("gives a required-tool call that fails satisfies the host's notice, not a request to call that tool again", async () => {
		const h = bashResolveHarness({
			unsatisfiedNotice: toolCall => `\`${String(toolCall.arguments?.command)}\` does not finalize the preview`,
		});
		const { resultText, toolChoices } = await runLoop(
			[
				// The required tool running a command that is not `resolve`, batched with a detour.
				{
					content: [
						{ type: "toolCall", id: "b1", name: "bash", arguments: { command: 'ast_edit resolve "ok"' } },
						{ type: "toolCall", id: "p1", name: "peek", arguments: {} },
					],
				},
				call("b2", "bash", { command: 'resolve "ok"' }),
				{ content: ["done"] },
			],
			[h.bash, softResolveHarness().tools[1]!],
			h.getToolChoice,
		);
		expect(resultText("b1")).toContain('`ast_edit resolve "ok"` does not finalize the preview');
		// The detour never called the required tool, so the host's notice is not about it.
		expect(resultText("p1")).not.toContain("does not finalize the preview");
		expect(toolChoices[1]).toEqual({ type: "tool", name: "bash" });
	});

	it("answers the calls of a turn it aborts, so continuing the run never executes them", async () => {
		const h = softResolveHarness();
		const mock = createMockModel({
			responses: [
				// The reminded turn and all three forced turns call `peek` instead.
				...["p1", "p2", "p3", "p4"].map(id => call(id, "peek")),
				// The continued run resolves.
				call("r1", "resolve"),
				{ content: ["done"] },
			],
		});
		const agent = new Agent({ streamFn: mock.stream, getToolChoice: h.getToolChoice });
		agent.setTools(h.tools);

		await agent.prompt("go");
		expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });

		// What an automatic retry does: drop the failed turn, then continue the agent.
		agent.replaceMessages(agent.state.messages.slice(0, -1));
		await agent.continue();
		expect(h.runs).toEqual({ peek: 0, resolve: 1 });
	});

	it("ends a turn that never meets the requirement with an error the agent loop raised, not a failed request", async () => {
		const h = softResolveHarness();
		let detours = 0;
		const mock = createMockModel({ handler: () => call(`p${++detours}`, "peek") });
		const agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["sys"], tools: h.tools, messages: [] },
			streamFn: mock.stream,
			getToolChoice: h.getToolChoice,
		});

		await agent.prompt("go");

		expect(agent.state.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorFromAgentLoop: true,
		});
		expect(h.runs.peek).toBe(0);
	});

	it("bounds retries without forcing tool choice on a model that rejects it", async () => {
		const h = softResolveHarness();
		const mock = createMockModel({ handler: { content: ["I'll get to it later."] } });
		const model = getBundledModel("anthropic", "claude-opus-5-5")!;
		const agent = new Agent({
			initialState: { model, systemPrompt: ["sys"], tools: h.tools, messages: [] },
			streamFn: mock.stream,
			getToolChoice: h.getToolChoice,
		});

		await agent.prompt("go");

		expect(mock.calls.map(call => call.options?.toolChoice)).toEqual([undefined, undefined, undefined, undefined]);
		expect(agent.state.messages.at(-1)).toMatchObject({
			stopReason: "error",
			errorMessage: expect.stringContaining("was not satisfied after 3 retries"),
		});
	});

	it("leaves tool_choice untouched when no requirement is pending", async () => {
		const { toolChoices } = await runLoop([{ content: ["hi"] }], [], () => undefined);
		expect(toolChoices).toEqual([undefined]);
	});

	it("reuses the fetched hard tool choice across a Harmony retry instead of re-consuming getToolChoice", async () => {
		// Consuming source, like coding-agent's ToolChoiceQueue advancing its generator.
		const queue: ToolChoice[] = [{ type: "tool", name: "resolve" }];
		const { toolChoices } = await runLoop(
			[{ content: ["Some prose. analysis to=functions.edit code 大发官网"] }, { content: ["clean retry"] }],
			[],
			() => queue.shift(),
			{ mock: { provider: "openai-codex" }, model: createHarmonyMitigationModel() },
		);
		// The leaked attempt was retried with the SAME forced choice; the source advanced once.
		expect(toolChoices).toEqual([
			{ type: "tool", name: "resolve" },
			{ type: "tool", name: "resolve" },
		]);
		expect(queue).toHaveLength(0);
	});
});
