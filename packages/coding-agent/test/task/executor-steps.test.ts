/**
 * Stepped spawns: the executor sends each step prompt only after the previous
 * one was delivered (a terminal `yield`, or without `yield` the final message),
 * returns the last step's result, reports each earlier step to the spawner, and
 * records progress `omp --restore` reads.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { type ExecutorOptions, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { readStepProgress } from "@oh-my-pi/pi-coding-agent/task/steps";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { runSubagentFollowUpTurn } from "@oh-my-pi/pi-coding-agent/task/executor";
import { refuseFirstPreparation } from "../../../agent/test/helpers";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { recordedUserMessages, requestsCarrying } from "../helpers/queued-message-fixtures";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";
import {
	assistantStop,
	childSessionDefaults,
	executorOptions,
	mockCreateAgentSession,
	sessionEvents,
	toolEnd,
} from "../helpers/Ucodingagen10";

const agent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };
const PROMPTS = ["STEP-ONE", "STEP-TWO", "STEP-THREE"];

interface Child {
	yield(details: { status: "success"; data: unknown } | { status: "aborted"; error: string }): void;
	say(text: string): void;
}

/** A mock child that answers each prompt through `answer`, recording prompts and step entries. */
function stepSession(answer: (prompt: string, child: Child) => void, tools: string[]) {
	const { emit, subscribe } = sessionEvents();
	const messages: AssistantMessage[] = [];
	const prompts: string[] = [];
	const entries: FileEntry[] = [];
	let calls = 0;
	const child: Child = {
		yield: details => {
			calls += 1;
			emit(toolEnd("yield", `yield-${calls}`, "Result submitted.", details));
		},
		say: text => {
			const message = assistantStop(text);
			messages.push(message);
			emit({ type: "message_end", message } as AgentSessionEvent);
		},
	};
	const session = {
		...childSessionDefaults(tools),
		state: { messages },
		sessionManager: {
			appendSessionInit: () => {},
			appendCustomEntry: (customType: string, data: unknown) => {
				entries.push({ type: "custom", customType, data } as FileEntry);
			},
		},
		subscribe,
		prompt: async (text: string) => {
			prompts.push(text);
			answer(text, child);
			return true;
		},
		getLastAssistantMessage: () => messages.at(-1),
		getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
	};
	mockCreateAgentSession(session as unknown as AgentSession);
	return { prompts, entries };
}

/** Records the step reports the spawner `Main` receives. */
function spawnerInbox() {
	const send = vi.spyOn(IrcBus.global(), "send").mockResolvedValue({ to: "Main", outcome: "injected" });
	return () => send.mock.calls.map(([message]) => message);
}

function runSteps(id: string, options: Partial<ExecutorOptions>) {
	return runSubprocess(executorOptions(id, { agent, task: PROMPTS[0], steps: PROMPTS, ...options }));
}

describe("runSubprocess stepped spawns", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		AsyncJobManager.resetForTests();
		IrcBus.resetGlobalForTests();
	});

	it("sends each step after the previous yield, reports it to the spawner, and returns the last step's result", async () => {
		const harness = stepSession(
			(prompt, child) => child.yield({ status: "success", data: { report: `done ${prompt}` } }),
			["read", "yield"],
		);
		const received = spawnerInbox();

		const result = await runSteps("steps-structured", {
			outputSchema: {},
			parentAgentId: "Main",
		});

		expect(harness.prompts).toEqual(PROMPTS);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("done STEP-THREE");
		expect(result.output).not.toContain("done STEP-ONE");
		// Steps one and two reach the spawner, each with only its own yield; step three is the result.
		const reports = received();
		expect(reports).toMatchObject([
			{ from: "steps-structured", to: "Main", progress: true },
			{ from: "steps-structured", to: "Main", progress: true },
		]);
		expect(reports[0].body).toContain("done STEP-ONE");
		expect(reports[1].body).toContain("done STEP-TWO");
		expect(reports[1].body).not.toContain("done STEP-ONE");
		// Restore reads every prompt as sent: nothing is left to resend.
		expect(readStepProgress(harness.entries)).toEqual({ prompts: PROMPTS, sent: PROMPTS.length });
	});

	it("ends the chain on a failed step yield", async () => {
		const harness = stepSession(
			(_prompt, child) => child.yield({ status: "aborted", error: "blocked: schema file missing" }),
			["read", "yield"],
		);

		const result = await runSteps("steps-failed-yield", {
			outputSchema: {},
		});

		expect(harness.prompts).toEqual([PROMPTS[0]]);
		expect(`${result.output}\n${result.stderr}\n${result.error ?? ""}`).toContain("blocked: schema file missing");
		expect(readStepProgress(harness.entries)?.sent).toBe(1);
	});

	it("without yield, sends the next step after each final message and reports it to the spawner", async () => {
		const harness = stepSession((prompt, child) => child.say(`report ${prompt}`), ["read"]);
		const received = spawnerInbox();

		const result = await runSteps("steps-unstructured", {
			parentAgentId: "Main",
		});

		expect(harness.prompts).toEqual(PROMPTS);
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe("report STEP-THREE");
		expect(received().map(report => report.body)).toEqual([
			expect.stringContaining("report STEP-ONE"),
			expect.stringContaining("report STEP-TWO"),
		]);
	});
});

describe("retained executor assignment authority", () => {
	const workspace = useMockWorkspace("omp-executor-origin-", "test/executor-assignment-origin");

	it("delivers a parent follow-up assignment without releasing the worker's refused cohort", async () => {
		const id = "ExecutorOrigin";
		const retained = "executor retained worker request";
		const assignment = "parent follow-up assignment";
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const mock = createMockModel({ handler: { content: ["worker result"] } });
		const available = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...available(kind)]);
		try {
			const first = await runSubprocess({
				id,
				index: 0,
				agent: { ...agent, tools: [] },
				task: "initial parent assignment",
				cwd: workspace.join("home", "work"),
				artifactsDir: workspace.join("artifacts"),
				modelOverride: "mock/mock-model",
				authStorage,
				modelRegistry,
				settings: quietWorkerSettings({ "todo.enabled": false, modelRoles: { default: "mock/mock-model" } }),
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
			});
			expect(first.exitCode).toBe(0);
			const worker = AgentRegistry.global().get(id)?.session;
			if (!(worker instanceof AgentSession)) throw new Error("retained executor session missing");
			refuseFirstPreparation(worker.agent, new RangeError("worker preparation refused"));
			await worker.followUp(retained);
			await worker.waitForIdle();
			const before = worker.getSessionStatsWithoutAiu().userMessages;

			const result = await runSubagentFollowUpTurn({
				id,
				agent,
				message: assignment,
				artifactsDir: workspace.join("artifacts"),
			});

			expect(recordedUserMessages(worker.messages, retained)).toBe(0);
			expect(result.exitCode).toBe(0);
			expect(
				requestsCarrying(
					mock.calls.map(call => call.context),
					assignment,
					true,
				),
			).toBeGreaterThan(0);
			expect(
				worker.messages.filter(
					message => message.role === "user" && JSON.stringify(message.content).includes(assignment),
				),
			).toMatchObject([{ attribution: "agent" }]);
			expect(worker.getSessionStatsWithoutAiu().userMessages).toBe(before + 1);
			expect(worker.getQueuedMessages()).toMatchObject({ followUp: [retained] });
			await worker.prompt("outside worker request", { origin: "outside" });
			await worker.waitForIdle();
			expect(recordedUserMessages(worker.messages, retained)).toBe(1);
			expect(worker.getSessionStatsWithoutAiu().userMessages).toBe(before + 3);
			await worker.prompt("later outside worker request", { origin: "outside" });
			await worker.waitForIdle();
			expect(recordedUserMessages(worker.messages, retained)).toBe(1);
		} finally {
			authStorage.close();
		}
	}, 30_000);
});
