/**
 * Every new prompt (a user turn or peer delivery) resets the stop-time
 * reminder cycle. An agent blocked on something outside its control used to get
 * the same reminder after every turn and restate the same blocker each time.
 * Contract: a reminder already delivered for an open set is not repeated in a
 * later cycle until that set changes.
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

	it("does not repeat a delivered reminder on later prompts until the open set changes", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled test model to exist");
		const mock = createMockModel({ responses: Array.from({ length: 8 }, () => ({ content: [BLOCKED] })) });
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
		session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });
		const reminders: number[] = [];
		session.subscribe(event => {
			if (event.type === "todo_reminder") reminders.push(event.attempt);
		});
		session.setTodoPhases([{ name: "Ship", tasks: [{ content: "Release", status: "pending" }] }]);

		await session.prompt("Ship the release");
		await session.waitForIdle();
		expect(reminders).toEqual([1]);

		// A later prompt with nothing changed: the agent already answered this reminder.
		await session.prompt("unrelated follow-up message");
		await session.waitForIdle();
		expect(reminders).toEqual([1]);

		// The open set changed, so the reminder is new information again.
		session.setTodoPhases([{ name: "Ship", tasks: [{ content: "Release", status: "in_progress" }] }]);
		await session.prompt("another follow-up message");
		await session.waitForIdle();
		expect(reminders).toEqual([1, 1]);
	});
});
