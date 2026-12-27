/**
 * Every new prompt (a user turn or agent-initiated continuation) resets the
 * stop-time reminder cycle. An agent blocked on something outside its control
 * used to get the same reminder after every prompt and restate the same blocker
 * each time. Contract: an agent-initiated prompt does not re-send a reminder for
 * an open set it already answered, while a user prompt does — new user input can
 * unblock unchanged work. Clearing or settling the list forgets the reminder.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TodoTool } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { emitToolRoundTrip } from "./helpers/t-agent-session-7";

const BLOCKED = "Release is blocked: it needs a signed release artifact from CI.";

describe("AgentSession todo reminder across prompt cycles", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-todo-reminder-cycles-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
			session = undefined;
		}
	});

	it("re-arms on user input, stays quiet for agent prompts, and forgets a cleared list", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled test model to exist");
		const mock = createMockModel({ responses: Array.from({ length: 24 }, () => ({ content: [BLOCKED] })) });
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": true,
			"todo.reminders": true,
			"todo.remindersMax": 3,
			"tools.commands": false,
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		const todo = new TodoTool({
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings,
			getTodoPhases: () => session?.getTodoPhases() ?? [],
			setTodoPhases: phases => session?.setTodoPhases(phases),
		});
		let emitTodoResultOnNextStream = false;
		const agent = new Agent({
			getApiKey: agentModel => `${agentModel.provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [todo], messages: [] },
			streamFn: (streamModel, context, options) => {
				if (emitTodoResultOnNextStream) {
					emitTodoResultOnNextStream = false;
					emitToolRoundTrip(session!, "todo", { details: { phases: session!.getTodoPhases() } });
				}
				return mock.stream(streamModel, context, options);
			},
			convertToLlm,
		});
		session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });
		const reminders: number[] = [];
		session.subscribe(event => {
			if (event.type === "todo_reminder") reminders.push(event.attempt);
		});

		const open = [{ name: "Ship", tasks: [{ content: "Release", status: "pending" as const }] }];
		session.setTodoPhases(open);

		// A user prompt runs the guard.
		await session.prompt("Ship the release");
		await session.waitForIdle();
		expect(reminders).toEqual([1]);

		// An agent-initiated prompt with the open set unchanged: the agent already answered this reminder.
		await session.prompt("continue", { synthetic: true });
		await session.waitForIdle();
		expect(reminders).toEqual([1]);

		// Tool progress inside an agent-initiated prompt does not re-arm the unchanged open set.
		emitTodoResultOnNextStream = true;
		await session.prompt("continue", { synthetic: true });
		await session.waitForIdle();
		expect(reminders).toEqual([1]);

		await session.prompt("continue", { attribution: "agent" });
		await session.waitForIdle();
		expect(reminders).toEqual([1]);

		await session.promptCustomMessage({
			customType: "continuation",
			content: "continue",
			display: false,
			details: undefined,
			attribution: "agent",
		});
		await session.waitForIdle();
		expect(reminders).toEqual([1]);

		// New user input can unblock the task without touching the checklist, so it re-arms the reminder.
		await session.prompt("The artifact is signed now, continue");
		await session.waitForIdle();
		expect(reminders).toEqual([1, 1]);

		// Clearing the list at the write forgets the reminder even if the next list matches it.
		session.setTodoPhases([]);
		session.setTodoPhases(open);
		await session.prompt("continue", { synthetic: true });
		await session.waitForIdle();
		expect(reminders).toEqual([1, 1, 1]);

		// One multiline task cannot serialize like two separate tasks.
		session.setTodoPhases([
			{
				name: "Ship",
				tasks: [
					{ content: "Build", status: "pending" },
					{ content: "Test", status: "pending" },
				],
			},
		]);
		await session.prompt("continue", { synthetic: true });
		await session.waitForIdle();
		expect(reminders).toEqual([1, 1, 1, 1]);
		session.setTodoPhases([{ name: "Ship", tasks: [{ content: "Build\npending:Test", status: "pending" }] }]);
		await session.prompt("continue", { synthetic: true });
		await session.waitForIdle();
		expect(reminders).toEqual([1, 1, 1, 1, 1]);

		await session.followUp("The signed artifact is available now");
		await session.waitForIdle();
		expect(reminders).toEqual([1, 1, 1, 1, 1, 1]);

		// Status is part of the open-set identity: starting a task re-arms an agent prompt.
		session.setTodoPhases([{ name: "Ship", tasks: [{ content: "Build\npending:Test", status: "in_progress" }] }]);
		await session.prompt("continue", { synthetic: true });
		await session.waitForIdle();
		expect(reminders).toEqual([1, 1, 1, 1, 1, 1, 1]);

		// A non-synthetic prompt explicitly marked userInitiated:false does not re-arm.
		await session.prompt("scripted continuation", { userInitiated: false });
		await session.waitForIdle();
		expect(reminders).toEqual([1, 1, 1, 1, 1, 1, 1]);

		// Settling every task to completed forgets the reminder even if recreated identically.
		session.setTodoPhases([{ name: "Ship", tasks: [{ content: "Build\npending:Test", status: "completed" }] }]);
		session.setTodoPhases([{ name: "Ship", tasks: [{ content: "Build\npending:Test", status: "in_progress" }] }]);
		await session.prompt("continue", { synthetic: true });
		await session.waitForIdle();
		expect(reminders).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);

		// A synthetic prompt with attribution:"user" still does not re-arm.
		await session.prompt("attributed continuation", { synthetic: true, attribution: "user" });
		await session.waitForIdle();
		expect(reminders).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
	});

	it("keeps queued user opt-outs and synthetic attribution messages from re-arming", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled test model to exist");
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: (async function* () {
				entered.resolve();
				await gate.promise;
				yield { content: [BLOCKED] };
				yield { content: [BLOCKED] };
				yield { content: [BLOCKED] };
				yield { content: [BLOCKED] };
			})(),
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": true,
			"todo.reminders": true,
			"todo.remindersMax": 3,
			"tools.commands": false,
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		const todo = new TodoTool({
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings,
			getTodoPhases: () => session?.getTodoPhases() ?? [],
			setTodoPhases: phases => session?.setTodoPhases(phases),
		});
		const agent = new Agent({
			getApiKey: agentModel => `${agentModel.provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [todo], messages: [] },
			streamFn: (streamModel, context, options) => mock.stream(streamModel, context, options),
			convertToLlm,
		});
		const active = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });
		session = active;
		const reminders: number[] = [];
		active.subscribe(event => {
			if (event.type === "todo_reminder") reminders.push(event.attempt);
		});
		try {
			active.setTodoPhases([{ name: "Ship", tasks: [{ content: "Release", status: "pending" }] }]);
			const run = active.prompt("Ship the release");
			await entered.promise;
			await active.prompt("scripted follow-up", { streamingBehavior: "followUp", userInitiated: false });
			await active.prompt("synthetic follow-up", {
				streamingBehavior: "followUp",
				synthetic: true,
				attribution: "user",
			});
			gate.resolve();
			await run;
			await active.waitForIdle();
			expect(reminders).toEqual([1]);
		} finally {
			gate.resolve();
			await active.dispose();
			session = undefined;
		}
	});
});
