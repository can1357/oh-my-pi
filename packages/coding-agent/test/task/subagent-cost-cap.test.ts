/**
 * A subagent whose model request the session cost cap refuses must report the refusal to its
 * parent, not a generic missing-result failure (#18362).
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockHandler, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { CostGate, MODEL_CALL_CAP_NOTICE_SOURCE } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { resolveEffectiveSubagentPolicy } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import {
	type AgentDefinition,
	type SubagentEventPayload,
	TASK_SUBAGENT_EVENT_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/types";
import { WorkPool } from "@oh-my-pi/pi-coding-agent/task/workpool";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const MOCK_API_SOURCE = "test/subagent-cost-cap";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
let savedEnv: Record<string, string | undefined> = {};
let root: string;

function restoreEnvValue(key: string, value: string | undefined): void {
	for (const env of [process.env, Bun.env]) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
}

beforeEach(async () => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-subagent-cost-cap-"));
	const home = path.join(root, "home");
	await fs.mkdir(home, { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	registerMockApi(MOCK_API_SOURCE);
});

afterEach(async () => {
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	await removeWithRetries(root);
});

it.each([
	{ label: "its first request", spentBefore: 3, structured: true },
	{ label: "a request after a tool call", spentBefore: 0, structured: true },
	{ label: "a message-result run's request after a tool call", spentBefore: 0, structured: false },
])(
	"reports the cost cap when the gate refuses $label",
	async ({ spentBefore, structured }) => {
		const cwd = path.join(root, "home", "work");
		await fs.mkdir(cwd, { recursive: true });
		await Bun.write(path.join(cwd, "notes.txt"), "notes\n");

		const settings = Settings.isolated({
			"task.agentIdleTtlMs": 0,
			"async.enabled": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			"session.maxCost": 2.5,
			modelRoles: { default: "mock/mock-model" },
		});
		const gate = new CostGate(settings, spentBefore, () => {});
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		let requests = 0;
		const mock = createMockModel({
			handler: () => {
				requests++;
				// The first wave's cost lands while this subagent's tool runs.
				gate.record(3);
				return { content: [{ type: "toolCall", name: "read", arguments: { path: "notes.txt" } }] };
			},
		});
		const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);

		try {
			const result = await runSubprocess({
				cwd,
				agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
				task: "Read notes.txt and report.",
				index: 0,
				id: "Capped",
				modelOverride: "mock/mock-model",
				parentAgentId: MAIN_AGENT_ID,
				authStorage,
				modelRegistry,
				settings,
				costGate: gate,
				outputSchema: structured ? {} : undefined,
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
			});
			expect(requests).toBe(spentBefore > 0 ? 0 : 1);
			expect(result.exitCode).toBe(1);
			expect(result.error).toContain("Cost cap reached");
		} finally {
			authStorage.close();
		}
	},
	30_000,
);

const readNotes: MockResponse = { content: [{ type: "toolCall", name: "read", arguments: { path: "notes.txt" } }] };

async function runModelCallCappedSubagent(
	responses: MockHandler[],
	asyncJobManager?: AsyncJobManager,
	options: {
		settings?: Record<string, unknown>;
		followUp?: () => Promise<SingleResult>;
		eventBus?: EventBus;
		steps?: string[];
	} = {},
) {
	const cwd = path.join(root, "home", "work");
	await fs.mkdir(cwd, { recursive: true });
	await Bun.write(path.join(cwd, "notes.txt"), "notes\n");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const mock = createMockModel({ responses, handler: { content: ["No more work."] } });
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);

	try {
		const first = await runSubprocess({
			cwd,
			agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
			task: options.steps?.[0] ?? "Read notes.txt and report.",
			steps: options.steps,
			eventBus: options.eventBus,
			index: 0,
			id: "Capped",
			parentAgentId: MAIN_AGENT_ID,
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			asyncJobManager,
			settings: Settings.isolated({
				"task.agentIdleTtlMs": 0,
				"async.enabled": true,
				"compaction.enabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
				"advisor.enabled": false,
				"session.maxModelCalls": 1,
				modelRoles: { default: "mock/mock-model" },
				...options.settings,
			}),
			outputSchema: {},
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		const result = options.followUp ? await options.followUp() : first;
		return { result, requests: mock.calls.length, calls: mock.calls };
	} finally {
		authStorage.close();
	}
}

function onModelCallRefusal(eventBus: EventBus, callback: () => void): void {
	eventBus.on(TASK_SUBAGENT_EVENT_CHANNEL, payload => {
		const { event } = payload as SubagentEventPayload;
		if (event.type === "notice" && event.source === MODEL_CALL_CAP_NOTICE_SOURCE) callback();
	});
}

function registerBlockingJob(manager: AsyncJobManager, ownerId: string, id?: string): string {
	return manager.register(
		"bash",
		"background build",
		async ({ signal }) => {
			const { promise, resolve } = Promise.withResolvers<void>();
			signal.addEventListener("abort", () => resolve(), { once: true });
			await promise;
			return "Build stopped";
		},
		{ ownerId, id },
	);
}

it("fails and keeps the yield when a completed job requires a reminder after the cap", async () => {
	const manager = new AsyncJobManager({});
	const eventBus = new EventBus();
	const completed = Promise.withResolvers<string>();
	manager.register("bash", "background build", () => completed.promise, { ownerId: "Capped" });
	onModelCallRefusal(eventBus, () => completed.resolve("Build done"));
	const data = { report: "Build still running" };
	try {
		// The notice's read follow-up is refused. The job result supersedes the yield, and the
		// executor cannot send the reminder that would ask for a new one.
		const { result, requests } = await runModelCallCappedSubagent(
			[{ content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data } }] }, readNotes],
			manager,
			{ eventBus },
		);
		expect(requests).toBe(2);
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("Model call limit reached");
		expect(result.output).toContain(data.report);
		expect(result.structuredOutput?.data).toEqual(data);
	} finally {
		completed.resolve("Build done");
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 30_000);

it("fails without a yield when the model call cap refuses the next tool round", async () => {
	const { result, requests } = await runModelCallCappedSubagent([readNotes]);
	expect(requests).toBe(1);
	expect(result.exitCode).toBe(1);
	expect(result.error).toContain("Model call limit reached");
	expect(result.structuredOutput).toBeUndefined();
}, 30_000);

it("keeps the completed workpool batch when no prompt follows the refusal", async () => {
	const cwd = path.join(root, "home", "work");
	await fs.mkdir(cwd, { recursive: true });
	await Bun.write(path.join(cwd, "notes.txt"), "notes\n");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const manager = new AsyncJobManager({});
	const eventBus = new EventBus();
	const data = { report: "Build still running" };
	let workpool: WorkPool | undefined;
	// The worker submits its only item while a job it owns runs; the pending-job notice then calls `read`.
	const submitItem: MockHandler = () => {
		const ownerId = workpool?.agents[0]?.id;
		if (!ownerId) throw new Error("Workpool has no active worker");
		const jobId = registerBlockingJob(manager, ownerId);
		onModelCallRefusal(eventBus, () => manager.cancel(jobId));
		return { content: [{ type: "toolCall", name: "yield", arguments: { key: 1, data } }] };
	};
	const mock = createMockModel({ responses: [submitItem, readNotes], handler: { content: ["No more work."] } });
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	const agent: AgentDefinition = {
		name: "task",
		description: "test",
		systemPrompt: "test",
		source: "bundled",
		model: ["mock/mock-model"],
	};
	const session = {
		cwd,
		hasUI: false,
		settings: Settings.isolated({
			"task.agentIdleTtlMs": 0,
			"task.maxRuntimeMs": 0,
			"async.enabled": true,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			"launch.enabled": false,
			"session.maxModelCalls": 1,
			modelRoles: { default: "mock/mock-model" },
		}),
		authStorage,
		modelRegistry,
		asyncJobManager: manager,
		eventBus,
		enableLsp: false,
		enableMCP: false,
		enableIrc: false,
		getAgentId: () => MAIN_AGENT_ID,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => null,
		getSessionAgents: () => [agent],
	} satisfies ToolSession;
	try {
		const policy = await resolveEffectiveSubagentPolicy({
			session,
			invocationKind: "eval",
			assignment: "Create workpool capped",
			agent: agent.name,
		});
		workpool = new WorkPool(session, { name: "capped", policy });
		workpool.push(["Read notes.txt and report."]);
		await manager.getJob(workpool.name)?.promise;
		expect(mock.calls).toHaveLength(2);
		// A batch completes only when its turn exits 0 without an error; its output is the accepted payload.
		expect(workpool.batches).toEqual([
			expect.objectContaining({ status: "completed", output: expect.stringContaining(data.report) }),
		]);
		expect(workpool.items.map(item => item.status)).toEqual(["completed"]);
	} finally {
		await manager.dispose({ timeoutMs: 1_000 });
		authStorage.close();
	}
}, 30_000);

it("keeps the stream error when no prompt follows the refused retry", async () => {
	const manager = new AsyncJobManager({});
	const eventBus = new EventBus();
	const jobId = registerBlockingJob(manager, "Capped");
	onModelCallRefusal(eventBus, () => manager.cancel(jobId));
	const data = { report: "Build still running" };
	try {
		// The notice's request ends in a retryable stream error after a complete tool call; recovery keeps that
		// turn, and the cap refuses its retry while the job still runs.
		const { result, requests } = await runModelCallCappedSubagent(
			[
				{ content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data } }] },
				{ ...readNotes, stopReason: "error", errorMessage: "503 service unavailable: overloaded_error" },
			],
			manager,
			{ eventBus, settings: { "retry.enabled": true, "retry.baseDelayMs": 1, "retry.maxRetries": 1 } },
		);
		expect(requests).toBe(2);
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("overloaded_error");
		expect(result.error).not.toContain("Model call limit reached");
		expect(result.structuredOutput?.data).toEqual(data);
	} finally {
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 30_000);

it("does not send a follow-up after an earlier wake hits the model call cap", async () => {
	const followUpMessage = "Read notes.txt again and report.";
	const { result, requests, calls } = await runModelCallCappedSubagent(
		[
			{ content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: { report: "First" } } }] },
			readNotes,
		],
		undefined,
		{
			followUp: async () => {
				const session = AgentRegistry.global().get("Capped")?.session;
				if (!session) throw new Error("Capped has no live session");
				const prompt = session.prompt.bind(session);
				vi.spyOn(session, "prompt").mockImplementationOnce(async () => {
					// An earlier wake wins the first attempt and the cap refuses its read follow-up.
					await prompt("A peer asks you to read notes.txt.");
					throw new AgentBusyError();
				});
				return runSubagentFollowUpTurn({
					id: "Capped",
					agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
					message: followUpMessage,
					outputSchema: {},
				});
			},
		},
	);
	expect(requests).toBe(2);
	expect(JSON.stringify(calls.map(call => call.context.messages))).not.toContain(followUpMessage);
	expect(result.exitCode).toBe(1);
	expect(result.error).toContain("Model call limit reached");
}, 30_000);

it("does not send a yield reminder after the model call cap refuses a request", async () => {
	const { result, requests } = await runModelCallCappedSubagent([
		{ content: ["Checking the result."], stopDetails: { type: "pause_turn" } },
		{ content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: { report: "Done" } } }] },
	]);
	expect(requests).toBe(1);
	expect(result.exitCode).toBe(1);
	expect(result.error).toContain("Model call limit reached");
}, 30_000);

it("does not send the next step after the model call cap refuses a request", async () => {
	const manager = new AsyncJobManager({});
	const steps = ["Collect the first report.", "Produce the final report."];
	const data = { report: "First step report" };
	const jobId = registerBlockingJob(manager, "Capped", "background-build");
	try {
		const { result, requests, calls } = await runModelCallCappedSubagent(
			[
				{ content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data } }] },
				{
					content: [{ type: "toolCall", name: "write", arguments: { path: `proc://${jobId}/kill`, content: "" } }],
				},
			],
			manager,
			{ steps, settings: { "launch.enabled": false } },
		);
		expect(requests).toBe(2);
		const sent = JSON.stringify(calls.map(call => call.context.messages));
		expect(sent).toContain(steps[0]);
		expect(sent).not.toContain(steps[1]);
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("Model call limit reached");
		expect(result.structuredOutput?.data).toEqual(data);
	} finally {
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 30_000);
