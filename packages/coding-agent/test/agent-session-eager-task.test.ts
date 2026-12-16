import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import type { MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { TodoTool } from "@oh-my-pi/pi-coding-agent/tools";
import { useSessionHarness } from "./helpers/agent-session-8";

const PROMPT = "refactor the parser across modules";

function mockTool(name: string, customWireName?: string): AgentTool {
	return {
		name,
		label: name,
		description: `Mock ${name} tool`,
		parameters: type({}),
		execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
		...(customWireName !== undefined ? { customWireName } : {}),
	};
}

function textOf(message: Message): string {
	if (typeof message.content === "string") return message.content;
	return message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

function toolChoiceName(choice: unknown): string | undefined {
	if (!choice) return undefined;
	if (typeof choice === "string") return choice;
	const named = choice as { name?: string; function?: { name?: string } };
	return named.name ?? named.function?.name;
}

/** Roles, texts and forced tool choice of the `index`th provider request. */
function request(mock: MockModel, index = 0) {
	const { context, options } = mock.calls[index]!;
	return {
		roles: context.messages.map(message => message.role),
		texts: context.messages.map(textOf),
		toolChoice: toolChoiceName(options?.toolChoice),
	};
}

describe("AgentSession eager task prelude", () => {
	const harness = useSessionHarness();

	function create(
		overrides: Record<string, unknown> = {},
		config: { agentId?: string; agentKind?: "main" | "sub"; taskWireName?: string } = {},
	): { session: AgentSession; mock: MockModel } {
		const settings = { "task.eager": "always", "todo.enabled": false, "todo.eager": "default", ...overrides };
		const tools = [mockTool("task", config.taskWireName), mockTool("bash")];
		if (settings["todo.enabled"]) {
			const todo = new TodoTool({
				cwd: harness.cwd,
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: Settings.isolated(settings),
			});
			tools.unshift(todo as unknown as AgentTool);
		}
		const created = harness.create({
			mock: { handler: { content: ["done"] } },
			settings,
			tools,
			agent: { convertToLlm, getToolChoice: () => created.session.nextToolChoiceDirective() },
			config: { agentId: config.agentId, agentKind: config.agentKind },
		});
		return created;
	}

	it.each([
		["a default main session", {}],
		["a main session with a custom agent id", { agentId: "Alice", agentKind: "main" as const }],
	])("prepends a hidden task reminder for %s without forcing task or repeating the prompt", async (_, config) => {
		const { session, mock } = create({}, config);
		await session.prompt(PROMPT);

		const { roles, texts, toolChoice } = request(mock);
		expect(mock.calls).toHaveLength(1);
		expect(toolChoice).toBeUndefined();
		expect(roles).toEqual(["developer", "user"]);
		expect(texts[0]).toContain("`task`");
		expect(texts.filter(text => text.includes(PROMPT))).toEqual([PROMPT]);
	});

	it("does not carry delegation instructions into a question replacing the first task", async () => {
		const { session, mock } = create();
		await session.prompt(PROMPT);
		await session.navigateTree(session.getUserMessagesForBranching()[0]!.entryId);
		await session.prompt("what does the parser do?");
		expect(request(mock, 1).texts).toEqual(["what does the parser do?"]);
	});

	it.each([
		["a prompt ending with ?", "should I refactor the parser?", {}, {}],
		["a prompt ending with !", "refactor the parser now!", {}, {}],
		["task.eager default", PROMPT, { "task.eager": "default" }, {}],
		["task.eager preferred (prompt section only)", PROMPT, { "task.eager": "preferred" }, {}],
		["subagent sessions", PROMPT, {}, { agentId: "SubAgent", agentKind: "sub" as const }],
	])("skips the prelude for %s", async (_, prompt, overrides, config) => {
		const { session, mock } = create(overrides, config);
		await session.prompt(prompt);

		expect(mock.calls).toHaveLength(1);
		expect(request(mock).roles).toEqual(["user"]);
		expect(request(mock).texts).toEqual([prompt]);
	});

	it("skips the prelude for subsequent user messages", async () => {
		const { session, mock } = create();
		await session.prompt(PROMPT);
		await session.prompt("now update the serializer too");

		const { roles, texts, toolChoice } = request(mock, 1);
		expect(toolChoice).toBeUndefined();
		// The turn-1 prelude persists in history; no fresh prelude precedes the new user message.
		expect(roles.slice(-2)).not.toContain("developer");
		expect(texts.at(-1)).toBe("now update the serializer too");
	});

	it("prepends todo then task preludes when both are eager, keeping the forced todo choice", async () => {
		const { session, mock } = create({ "todo.enabled": true, "todo.eager": "always", "todo.reminders": false });
		await session.prompt(PROMPT);

		const { roles, texts, toolChoice } = request(mock);
		expect(toolChoice).toBe("todo");
		expect(roles).toEqual(["developer", "developer", "user"]);
		expect(texts.at(-1)).toBe(PROMPT);
		expect(texts.findIndex(text => text.includes("`task`"))).toBe(1);
	});

	it("renders the task tool's wire name in the reminder", async () => {
		const { session, mock } = create({}, { taskWireName: "delegate" });
		await session.prompt(PROMPT);

		const reminder = request(mock).texts[0];
		expect(reminder).toContain("`delegate`");
		expect(reminder).not.toContain("`task`");
	});
});
