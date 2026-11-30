/**
 * Contracts: task.batch gating (batch spawning + shared context).
 *
 * 1. The wire schema is shape-swapped by `task.batch`: `{ context, tasks[] }`
 *    when on (per-spawn fields — including `model`, `isolated`, `outputSchema`, and
 *    `schemaMode` — live in the items), the flat form exposes those fields
 *    directly. The stale `schema` field is never accepted.
 * 2. Shape validation rejects stale `schema`, `tasks`/`context` while batch
 *    is disabled, top-level `task` in batch calls, empty/invalid items,
 *    duplicate names, and a missing shared `context`.
 * 3. With `async.enabled=true`, a batch call registers one background job per
 *    item; with `async.enabled=false`, it blocks and returns merged results.
 *    Both modes forward the shared `context`; the flat form stays accepted at
 *    runtime for internal callers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentTool, type AgentToolResult, validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import { cfgTaskDisabledAgents, cfgTaskEnableEffort, cfgTaskStructured } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { SingleResult, TaskParams } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { type AgentDefinition, getTaskSchema } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { isRecord } from "@oh-my-pi/pi-utils";

const taskAgent: AgentDefinition = {
	name: "task",
	description: "General-purpose task agent",
	systemPrompt: "You are a task agent.",
	source: "bundled",
};

interface SessionOptions {
	manager?: AsyncJobManager;
	agentId?: string;
	planMode?: boolean;
}

function createSession(settings: Record<string, unknown> = {}, options: SessionOptions = {}): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated(settings),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getAgentId: () => options.agentId ?? null,
		getPlanModeState: options.planMode ? () => ({ enabled: true }) : undefined,
		asyncJobManager: options.manager,
	} as unknown as ToolSession;
}

const taskTool = (settings: Record<string, unknown> = {}, options?: SessionOptions) =>
	TaskTool.create(createSession(settings, options));

function wireProperties(tool: TaskTool): Record<string, unknown> {
	const properties = toolWireSchema(tool).properties;
	return isRecord(properties) ? properties : {};
}

function itemProperties(tool: TaskTool): Record<string, unknown> {
	const tasks = wireProperties(tool).tasks;
	if (!isRecord(tasks) || !isRecord(tasks.items) || !isRecord(tasks.items.properties)) return {};
	return tasks.items.properties;
}

function firstText(result: { content: Array<{ type: string; text?: string }> }): string {
	const content = result.content.find(part => part.type === "text");
	return content?.type === "text" ? (content.text ?? "") : "";
}

function makeResult(id: string, overrides: Partial<SingleResult> = {}): SingleResult {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		task: "task prompt",
		assignment: "Do the thing.",
		exitCode: 0,
		output: "All done.",
		stderr: "",
		truncated: false,
		durationMs: 5,
		tokens: 0,
		requests: 1,
		...overrides,
	};
}

function mockDiscovery(agent: AgentDefinition | AgentDefinition[] = taskAgent): void {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
		agents: Array.isArray(agent) ? agent : [agent],
		projectAgentsDir: null,
	});
}

/** Stub the executor; every spawn's options land in the returned list. */
function captureSpawns(result: (options: ExecutorOptions) => SingleResult = options => makeResult(options.id ?? "?")) {
	const spawns: ExecutorOptions[] = [];
	const spy = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		spawns.push(options);
		return result(options);
	});
	return Object.assign(spawns, { spy, byId: (id: string) => spawns.find(spawn => spawn.id === id) });
}

/** Have a mock model call `tool` with `args` through the real agent loop; returns the tool result message. */
async function callThroughAgentLoop(tool: TaskTool, args: Record<string, unknown>) {
	const mock = createMockModel({
		responses: [
			{ content: [{ type: "toolCall", id: "tc-loop", name: "task", arguments: args }] },
			{ content: ["done"] },
		],
	});
	const agent = new Agent({
		initialState: { model: mock.model, systemPrompt: ["Test"], tools: [tool as unknown as AgentTool], messages: [] },
		streamFn: mock.stream,
	});
	await agent.prompt("go");
	const message = agent.state.messages.find(candidate => candidate.role === "toolResult");
	if (message?.role !== "toolResult") throw new Error("the agent loop produced no tool result");
	return message;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("task.batch schema gating", () => {
	beforeEach(() => mockDiscovery());

	it("swaps between the flat and batch wire shapes and never exposes the stale schema field", async () => {
		const off = wireProperties(await taskTool({ "task.batch": false, "task.structured": true }));
		expect(off.tasks).toBeUndefined();
		expect(off.context).toBeUndefined();
		expect(off.schema).toBeUndefined();
		for (const key of ["task", "name", "outputSchema", "schemaMode"]) expect(off[key]).toBeDefined();
		expect(typeof off.outputSchema).toBe("object");

		const on = await taskTool({ "task.batch": true, "task.structured": true });
		const onProperties = wireProperties(on);
		expect(onProperties.tasks).toBeDefined();
		expect(onProperties.context).toBeDefined();
		// The batch shape is { context, tasks[] } — the per-spawn fields live only inside the task items.
		for (const key of ["task", "name", "agent", "outputSchema", "schemaMode", "schema"]) {
			expect(onProperties[key]).toBeUndefined();
		}
		const items = itemProperties(on);
		for (const key of ["task", "name", "agent", "outputSchema", "schemaMode"]) expect(items[key]).toBeDefined();
		expect(typeof items.outputSchema).toBe("object");
	});

	it.each([false, true])("hides effort until task.enableEffort is enabled (batch: %p)", async batch => {
		const session = createSession({ "task.batch": batch });
		const tool = await TaskTool.create(session);
		const effort = () => (batch ? itemProperties(tool) : wireProperties(tool)).effort;
		expect(effort()).toBeUndefined();
		expect(tool.description).not.toContain("`effort`");

		cfgTaskEnableEffort.override(session.settings, true);
		expect(effort()).toBeDefined();
		expect(tool.description).toContain("`effort`");
	});

	it("keeps isolation boolean-only in the batch item schema, and hides it in plan mode", async () => {
		const settings = { "task.batch": true, "task.isolation.enabled": true };
		const tool = await taskTool(settings);
		expect(wireProperties(tool).isolated).toBeUndefined();
		expect(itemProperties(tool).isolated).toMatchObject({ type: "boolean" });
		expect(itemProperties(tool).apply).toBeUndefined();

		const planned = await taskTool(settings, { planMode: true });
		expect(itemProperties(planned).isolated).toBeUndefined();
		expect(planned.description).not.toContain("`isolated`");
	});

	it("hides outputSchema and schemaMode from the wire shape and description unless task.structured is on", async () => {
		const flat = await taskTool({ "task.batch": false });
		expect(wireProperties(flat).outputSchema).toBeUndefined();
		expect(wireProperties(flat).schemaMode).toBeUndefined();
		expect(flat.description).not.toContain("outputSchema");

		const batch = await taskTool({ "task.batch": true, "async.enabled": true });
		expect(itemProperties(batch).outputSchema).toBeUndefined();
		expect(itemProperties(batch).schemaMode).toBeUndefined();
		expect(batch.description).not.toContain("outputSchema");
	});

	it("explains structured result navigation with task.structured off only while a visible agent opts in", async () => {
		mockDiscovery([
			taskAgent,
			{ ...taskAgent, name: "reporter", description: "Reports a verdict", structured: true },
		]);
		const session = createSession({ "task.batch": true, "async.enabled": true });
		const tool = await TaskTool.create(session);
		const navigation = "nested /reports/0/data";

		expect(tool.description).toContain(navigation);
		expect(tool.description).toContain("- `reporter` (STRUCTURED; schema result): Reports a verdict");
		expect(tool.description).not.toContain("outputSchema");
		expect(tool.description).not.toContain("schemaMode");

		cfgTaskDisabledAgents.override(session.settings, ["reporter"]);
		expect(tool.description).not.toContain(navigation);

		cfgTaskDisabledAgents.override(session.settings, []);
		cfgTaskStructured.override(session.settings, true);
		expect(tool.description).toContain("`outputSchema` parsed payload, even invalid");
		expect(tool.description).not.toContain("STRUCTURED");
	});
});

describe("task.batch validation", () => {
	beforeEach(() => mockDiscovery());

	const stale = { agent: "task", task: "Work.", schema: "{}" };
	const dupes = [
		{ name: "Anna", task: "A." },
		{ name: "anna", task: "B." },
	];
	it.each([
		[false, stale, "uses `outputSchema`"],
		[true, stale, "uses `outputSchema`"],
		[false, { agent: "task", tasks: [{ task: "Work." }] }, "task.batch is disabled"],
		[false, { agent: "task", task: "Work.", context: "Bg." }, "task.batch is disabled"],
		[true, { task: "Work.", tasks: [{ task: "Other." }] }, "not part of the batch shape"],
		[true, { tasks: [] }, "Missing `tasks`"],
		[true, { tasks: [{ task: "Work." }, { name: "Beta" }] }, "Task 2 (`Beta`) is missing `task`"],
		[true, { context: "S.", tasks: "not a JSON array" }, "not a JSON string"],
		[true, { tasks: [{ task: "Work." }] }, "Missing `context`"],
		[true, { tasks: dupes }, "Duplicate task name"],
	])("with task.batch %p, rejects %j: %s", async (batch, params, message) => {
		const tool = await taskTool({ "task.batch": batch });
		expect(firstText(await tool.execute("tool-call", params))).toContain(message);
	});

	it("reports missing tasks as a failed tool result instead of a successful refusal", async () => {
		const tool = await taskTool({ "task.batch": true });
		const result = await tool.execute("missing-tasks", {
			context: "<tasks><task>Inspect the project</task></tasks>",
		});

		expect(firstText(result)).toContain("Missing `tasks`");
		expect(result.isError).toBe(true);
	});

	it("rejects a misplaced specialist before spawning any agent", async () => {
		const run = vi.spyOn(executorModule, "runSubprocess");
		const tool = await taskTool({ "task.batch": true, "async.enabled": false });
		const result = await tool.execute("misplaced-specialist", {
			context: "Inspect changes without edits",
			agent: "custom-auditor",
			tasks: [{ task: "Inspect the patch" }],
		});
		expect(firstText(result)).toContain("tasks[].agent");
		expect(run).not.toHaveBeenCalled();
	});

	it("accepts a JSON-string tasks payload and repairs double-encoded prose", async () => {
		const spawns = captureSpawns();
		const tool = await taskTool({ "async.enabled": false, "task.batch": true });
		const tasks = JSON.stringify([
			{ name: "Alpha", task: "line one\\nline two\\nline three", solutionSpace: "Open-ended" },
		]);

		const result = await tool.execute("string-tasks", {
			context: "Shared.",
			tasks: tasks as unknown as TaskParams["tasks"],
		});

		expect(firstText(result)).not.toContain("Missing `tasks`");
		expect(spawns.map(spawn => spawn.assignment)).toEqual([
			expect.stringContaining("line one\nline two\nline three"),
		]);
	});

	it("marks lenientArgValidation so execute() surfaces the actionable shape error", async () => {
		// Regression (#6039): the flat wire schema strips a batch payload's keys, which the agent loop then rejects
		// as `task must be a string (was missing)`; the lenient flag forwards the raw args to execute() instead.
		const tool = await taskTool({ "task.batch": false });
		expect(tool.lenientArgValidation).toBe(true);

		const text = firstText(
			await tool.execute("tc", { context: "Background.", tasks: [{ name: "Alpha", task: "Work." }] }),
		);
		expect(text).toContain("task.batch is disabled");
		expect(text).not.toContain("was missing");
	});

	it("advertises solutionSpace as required but still spawns a model call that omits it", async () => {
		const spawns = captureSpawns();
		const tool = await taskTool({ "async.enabled": false, "task.batch": true });
		const items = wireProperties(tool).tasks;
		expect(isRecord(items) && isRecord(items.items) ? items.items.required : undefined).toContain("solutionSpace");

		const toolResult = await callThroughAgentLoop(tool, {
			context: "# Goal\nX",
			tasks: [{ name: "Alpha", task: "Do A." }],
		});

		expect(spawns.map(spawn => spawn.assignment)).toEqual(["Do A."]);
		expect(toolResult.isError).toBe(false);
	});

	it.each([
		{ batch: false, structured: true, isolation: false, model: "" },
		{ batch: true, structured: false, isolation: true, model: [] },
	])("routes empty model placeholders through the agent loop: $batch $structured $isolation", async options => {
		mockDiscovery({ ...taskAgent, model: ["default/route"] });
		const spawns = captureSpawns();
		const tool = await taskTool({
			"async.enabled": false,
			"task.batch": options.batch,
			"task.structured": options.structured,
			"task.isolation.enabled": options.isolation,
			"task.perCallModel": "off",
		});
		const wrap = (item: Record<string, unknown>) => (options.batch ? { context: "ctx", tasks: [item] } : item);

		const placeholder = await callThroughAgentLoop(
			tool,
			wrap({ agent: "task", task: "Do A.", solutionSpace: "bounded", model: options.model }),
		);
		const omitted = await tool.execute(
			"omitted-model",
			wrap({ agent: "task", task: "Do B.", solutionSpace: "bounded" }),
		);

		expect(placeholder.isError).toBe(false);
		expect(omitted.isError).not.toBe(true);
		expect(spawns.map(({ modelOverride, perCallModelGrants }) => ({ modelOverride, perCallModelGrants }))).toEqual([
			{ modelOverride: ["default/route"], perCallModelGrants: undefined },
			{ modelOverride: ["default/route"], perCallModelGrants: undefined },
		]);
	});

	// The agent loop validates arguments against the wire schema, which deletes undeclared keys. With per-call
	// model off, `model` must still be refused by every call form instead of being silently dropped.
	// `task.structured` and `task.isolation.enabled` choose between the prebuilt and generated batch schemas.
	it.each([
		{ batch: true, structured: false, isolation: false },
		{ batch: true, structured: true, isolation: false },
		{ batch: true, structured: false, isolation: true },
		{ batch: true, structured: true, isolation: true },
		{ batch: false, structured: false, isolation: false },
	])(
		"refuses model on an ordinary agent (batch: $batch, structured: $structured, isolation: $isolation)",
		async options => {
			const spawns = captureSpawns();
			const tool = await taskTool({
				"async.enabled": false,
				"task.batch": options.batch,
				"task.structured": options.structured,
				"task.isolation.enabled": options.isolation,
			});
			const item = { name: "Alpha", agent: "task", task: "Do A.", solutionSpace: "c", model: "stub/model-b" };

			const toolResult = await callThroughAgentLoop(
				tool,
				options.batch ? { context: "# Goal\nX", tasks: [item] } : item,
			);

			expect(firstText(toolResult)).toContain("Per-call model is disabled for task calls (task.perCallModel: off).");
			expect(toolResult.isError).toBe(true);
			expect(spawns.spy).not.toHaveBeenCalled();
		},
	);
});

describe("task.batch spawning", () => {
	const managers: AsyncJobManager[] = [];
	const asyncTool = (settings: Record<string, unknown> = {}, agentId?: string) => {
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		managers.push(manager);
		return TaskTool.create(
			createSession({ "async.enabled": true, "task.batch": true, ...settings }, { manager, agentId }),
		).then(tool => ({ tool, manager }));
	};

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(async () => {
		for (const manager of managers.splice(0)) await manager.dispose({ timeoutMs: 1000 });
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("spawns one background job per task item and forwards independent models and schemas with shared context", async () => {
		mockDiscovery({
			...taskAgent,
			output: { type: "object", properties: { staleAgentOutput: { type: "boolean" } } },
		});
		const spawns = captureSpawns();
		const { tool, manager } = await asyncTool({ "task.structured": true }, "ParentA");
		const alphaSchema = { type: "object", properties: { alpha: { type: "string" } } };
		const betaSchema = { type: "object", properties: { beta: { type: "number" } } };

		const result = await tool.execute("tc-batch", {
			context: "# Goal\nShared background.",
			tasks: [
				{ name: "Alpha", task: "Do A.", outputSchema: alphaSchema, schemaMode: "strict" },
				{ name: "Beta", task: "Do B.", outputSchema: betaSchema, schemaMode: "permissive" },
			],
		} as TaskParams);

		const text = firstText(result);
		expect(text).toContain("Spawned 2 background agents");
		expect(text).toContain("- `Alpha`");
		expect(text).toContain("- `Beta`");
		expect(result.details?.progress?.map(progress => progress.id)).toEqual(["Alpha", "Beta"]);
		expect(result.details?.async?.state).toBe("running");
		await Promise.all([manager.getJob("Alpha")?.promise, manager.getJob("Beta")?.promise]);

		expect(spawns).toHaveLength(2);
		const shared = {
			context: "# Goal\nShared background.",
			parentAgentId: "ParentA",
			outputSchemaSource: "caller",
			outputSchemaOverridesAgent: true,
		};
		expect(spawns.byId("Alpha")).toMatchObject({
			...shared,
			assignment: "Do A.",
			outputSchema: alphaSchema,
			outputSchemaMode: "strict",
		});
		expect(spawns.byId("Beta")).toMatchObject({
			...shared,
			assignment: "Do B.",
			outputSchema: betaSchema,
			outputSchemaMode: "permissive",
		});
	});

	it("routes each mixed-agent item through its selected definition while preserving caller overrides", async () => {
		const scoutSchema = { type: "object", properties: { findings: { type: "array" } } };
		const callerSchema = { type: "object", properties: { approved: { type: "boolean" } } };
		const scoutAgent: AgentDefinition = {
			...taskAgent,
			name: "scout",
			tools: ["read"],
			model: ["anthropic/claude-haiku-4-5:low"],
			output: scoutSchema,
		};
		const reviewerAgent: AgentDefinition = {
			...taskAgent,
			name: "reviewer",
			tools: ["read", "bash"],
			model: ["anthropic/claude-sonnet-4-6:medium"],
			output: { type: "object", properties: { verdict: { type: "string" } } },
		};
		mockDiscovery([scoutAgent, reviewerAgent]);
		const spawns = captureSpawns(options => makeResult(options.id ?? "?", { agent: options.agent.name }));
		const { tool, manager } = await asyncTool({ "task.structured": true });

		const result = await tool.execute("tc-mixed-agents", {
			context: "Shared routing context.",
			tasks: [
				{ name: "Scout", agent: "scout", task: "Investigate." },
				{ name: "Review", agent: "reviewer", task: "Review.", outputSchema: callerSchema },
			],
		} as TaskParams);

		expect(firstText(result)).toContain("Spawned 2 background agents");
		await Promise.all([manager.getJob("Scout")?.promise, manager.getJob("Review")?.promise]);
		expect(spawns.byId("Scout")?.agent).toBe(scoutAgent);
		expect(spawns.byId("Scout")).toMatchObject({
			modelOverride: ["anthropic/claude-haiku-4-5:low"],
			outputSchemaSource: "agent",
			outputSchemaOverridesAgent: false,
		});
		expect(spawns.byId("Scout")?.outputSchema).toBe(scoutSchema);
		expect(spawns.byId("Review")?.agent).toBe(reviewerAgent);
		expect(spawns.byId("Review")).toMatchObject({
			modelOverride: ["anthropic/claude-sonnet-4-6:medium"],
			outputSchemaSource: "caller",
			outputSchemaOverridesAgent: true,
		});
		expect(spawns.byId("Review")?.outputSchema).toBe(callerSchema);
	});

	it("treats a one-item batch as a single spawn and forwards context", async () => {
		mockDiscovery();
		const spawns = captureSpawns();
		const { tool, manager } = await asyncTool();

		const result = await tool.execute("tc-single", {
			context: "Shared notes.",
			tasks: [{ name: "Solo", task: "Do the thing." }],
		} as TaskParams);

		expect(firstText(result)).toContain("Spawned agent `Solo`");
		const job = manager.getJob(result.details?.async?.jobId ?? "");
		await job?.promise;
		expect(job?.status).toBe("completed");
		expect(spawns[0]?.context).toBe("Shared notes.");
	});

	it("accepts the flat single-spawn form at runtime under batch mode", async () => {
		// Internal callers (e.g. the commit flow) and stale transcripts use the flat shape directly.
		mockDiscovery({
			...taskAgent,
			model: ["anthropic/claude-sonnet-4"],
			output: { type: "object", properties: { agent: { type: "string" } } },
		});
		const spawns = captureSpawns();
		const { tool, manager } = await asyncTool({
			"task.structured": true,
			"task.agentModelOverrides": { task: "openai/gpt-4.1-mini" },
		});
		const callerSchema = { type: "object", properties: { caller: { type: "number" } } };

		const result = await tool.execute("tc-flat", {
			agent: "task",
			name: "Flat",
			task: "Do the thing.",
			outputSchema: callerSchema,
			schemaMode: "strict",
		} as TaskParams);

		expect(firstText(result)).toContain("Spawned agent `Flat`");
		const job = manager.getJob(result.details?.async?.jobId ?? "");
		await job?.promise;
		expect(job?.status).toBe("completed");
		expect(spawns[0]).toMatchObject({
			modelOverride: ["openai/gpt-4.1-mini"],
			outputSchema: callerSchema,
			outputSchemaMode: "strict",
			outputSchemaSource: "caller",
			outputSchemaOverridesAgent: true,
		});
	});

	it("spawns schema-less, yield-less children by default even with caller and agent schemas", async () => {
		mockDiscovery({ ...taskAgent, output: { type: "object", properties: { agent: { type: "string" } } } });
		const spawns = captureSpawns();
		const { tool, manager } = await asyncTool();

		const result = await tool.execute("tc-prose", {
			agent: "task",
			name: "Prose",
			task: "Do the thing.",
			outputSchema: { type: "object", properties: { caller: { type: "number" } } },
			schemaMode: "strict",
		} as TaskParams);

		await manager.getJob(result.details?.async?.jobId ?? "")?.promise;
		expect(spawns[0]?.outputSchema).toBeUndefined();
		expect(spawns[0]?.outputSchemaSource).toBeUndefined();
	});

	it("blocks batch execution when async.enabled is false even with a job manager", async () => {
		mockDiscovery();
		const spawns = captureSpawns();
		const { tool, manager } = await asyncTool({ "async.enabled": false });

		const result = await tool.execute("tc-sync-batch", {
			context: "# Goal\nShared synchronous context.",
			tasks: [
				{ name: "Alpha", task: "Do A." },
				{ name: "Beta", task: "Do B." },
			],
		} as TaskParams);

		expect(firstText(result)).toContain("All done.");
		expect(result.details?.async).toBeUndefined();
		expect(result.details?.results.map(item => item.id).sort()).toEqual(["Alpha", "Beta"]);
		expect(manager.getJob("Alpha")).toBeUndefined();
		expect(manager.getJob("Beta")).toBeUndefined();
		expect(spawns.map(spawn => spawn.context)).toEqual(Array(2).fill("# Goal\nShared synchronous context."));
	});

	it("ignores a caller-supplied effort unless task.enableEffort is on", async () => {
		mockDiscovery();
		const spawns = captureSpawns();
		const run = async (settings: Record<string, unknown>, params: TaskParams) =>
			(await taskTool({ "async.enabled": false, ...settings })).execute("tc-effort", params);
		const batch = { context: "Shared.", tasks: [{ name: "Solo", task: "Reply OK.", effort: "hi" }] } as TaskParams;

		// Stale or model-invented calls carry the unadvertised field in both shapes.
		await run({ "task.batch": false }, { task: "Reply OK.", solutionSpace: "One exact response.", effort: "hi" });
		await run({ "task.batch": true }, batch);
		await run({ "task.batch": true, "task.enableEffort": true }, batch);

		expect(spawns.map(spawn => spawn.effort)).toEqual([undefined, undefined, "hi"]);
	});

	it("keeps a long result inline when no readable output artifact exists", async () => {
		mockDiscovery();
		const output = `REPORT:${"x".repeat(6_000)}:END`;
		captureSpawns(options =>
			makeResult(options.id ?? "?", { output, outputMeta: { lineCount: 1, charCount: output.length } }),
		);
		const tool = await taskTool({ "async.enabled": false, "task.batch": false });

		const text = firstText(
			await tool.execute("tc", { name: "MissingArtifact", task: "Return a long report." } as TaskParams),
		);

		expect(text).not.toContain("agent://MissingArtifact");
		expect(text).toContain(":END");
	});

	it("settles the batch async aggregate when a queued spawn is cancelled mid-flight", async () => {
		mockDiscovery();
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const started: string[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			started.push(options.id);
			firstStarted.resolve();
			await releaseFirst.promise;
			return makeResult(options.id);
		});
		const { tool, manager } = await asyncTool({ "task.maxConcurrency": 1 });
		const updates: Array<{ state?: string; progress?: Array<{ id: string; status: string }> }> = [];

		const result = await tool.execute(
			"tc-batch-cancel",
			{
				context: "ctx",
				tasks: [
					{ name: "First", task: "Do A." },
					{ name: "Second", task: "Do B." },
				],
			} as TaskParams,
			undefined,
			update => {
				if (!update.details) return;
				const progress = update.details.progress?.map(p => ({ id: p.id, status: p.status }));
				updates.push({ state: update.details.async?.state, progress });
			},
		);
		expect(result.details?.async?.state).toBe("running");
		const firstJob = manager.getJob("First");
		const secondJob = manager.getJob("Second");
		if (!firstJob || !secondJob) throw new Error("batch jobs were not registered");
		await firstStarted.promise;
		expect(started).toEqual(["First"]);
		expect(secondJob.queued).toBe(true);

		expect(manager.cancel(secondJob.id)).toBe(true);
		await secondJob.promise;
		releaseFirst.resolve();
		await firstJob.promise;

		expect(secondJob.status).toBe("cancelled");
		// The acquire-time abort must flow through the same `onSettled` as the post-acquire one,
		// or the aggregate sticks at "running" after the surviving spawn completes.
		const last = updates.at(-1);
		expect(last?.state).toBe("failed");
		expect(last?.progress?.find(p => p.id === "Second")?.status).toBe("aborted");
		expect(last?.progress?.find(p => p.id === "First")?.status).toBe("completed");
	});
});

describe("batch model placement", () => {
	beforeEach(() => mockDiscovery());

	it.each([{ model: "" }, { model: [] as string[] }])(
		"ignores an empty batch-root model without mutating submitted items (%p)",
		async ({ model }) => {
			const spawns = captureSpawns();
			const tool = await taskTool({ "async.enabled": false, "task.batch": true, "task.perCallModel": "off" });
			const item = { task: "work", solutionSpace: "bounded", model: [] as string[] };
			const params = { context: "ctx", model, tasks: [item] };
			const snapshot = structuredClone(params);

			const result = await tool.execute("batch-root-placeholder", params);

			expect(result.isError).not.toBe(true);
			expect(spawns).toHaveLength(1);
			expect(params).toEqual(snapshot);
			expect(params.tasks[0]).toBe(item);
		},
	);

	it("rejects a top-level model before dispatch even when wire validation is bypassed", async () => {
		const spawns = captureSpawns();
		const tool = await taskTool({ "task.batch": true, "async.enabled": false });

		const result = await tool.execute("batch-model", {
			context: "Shared context",
			model: "p/requested",
			tasks: [{ task: "Do work" }],
		});

		expect(firstText(result)).toMatch(/model.*tasks|model.*item/i);
		expect(result.isError).toBe(true);
		expect(spawns).toHaveLength(0);
	});

	// `off` and `eval` refuse task calls through the same gate; one mode per shape covers it.
	it.each([
		["off", true],
		["eval", false],
	] as const)(
		"rejects a task call's model before dispatch while task.perCallModel is %s (batch: %p)",
		async (mode, batch) => {
			const spawns = captureSpawns();
			const tool = await taskTool({ "task.batch": batch, "async.enabled": false, "task.perCallModel": mode });
			// A role alias is not an exact selector, but the disabled gate is what the caller must hear first.
			const work = { task: "Do work", solutionSpace: "c", model: "@smol" };
			// Through shared argument validation, as a model's tool call arrives: `model` must reach preflight in both shapes.
			const args = validateAgentToolArguments(tool as unknown as AgentTool, {
				type: "toolCall",
				id: "task-model",
				name: tool.name,
				arguments: batch ? { context: "Shared context", tasks: [work] } : work,
			});

			const result = await tool.execute("task-model", args as TaskParams);

			expect(firstText(result)).toMatch(/per-call model is disabled/i);
			expect(result.isError).toBe(true);
			expect(spawns).toHaveLength(0);
		},
	);

	// Regression: some OpenAI models fill every declared task-tool property. One such call (seen on the
	// wire, 2026-11-04) was refused by the per-call gate for its `model: ""`, and nothing spawned. Each
	// row also sends `outputSchema`, which `task.structured` declares, filled with nothing.
	it.each([
		["off", { tools: [], model: "", outputSchema: "", isolated: false }],
		["off", { model: "   ", outputSchema: " " }],
		["on", { model: "", outputSchema: "" }],
	] as const)("dispatches a call whose model is only a placeholder (task.perCallModel %s, %j)", async (mode, fill) => {
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Pong"));
		const tool = await taskTool({
			"task.batch": true,
			"async.enabled": false,
			"task.perCallModel": mode,
			"task.structured": true,
		});
		const work = { task: "Reply PONG.", solutionSpace: "one fixed answer", name: "Pong", agent: "task", ...fill };
		const args = validateAgentToolArguments(tool as unknown as AgentTool, {
			type: "toolCall",
			id: "task-placeholder",
			name: tool.name,
			arguments: { context: "Shared context", tasks: [work] },
		});
		const result = await tool.execute("task-placeholder", args as TaskParams);
		expect(result.isError).toBeFalsy();
		expect(run).toHaveBeenCalledTimes(1);
		// The spawn runs on the agent's configured model: no per-call grant was issued.
		expect(run.mock.calls[0]?.[0].perCallModelGrants).toBeUndefined();
	});

	it.each([false, true])("drops per-call placeholders for a custom project agent (batch %s)", async batch => {
		mockDiscovery({ ...taskAgent, name: "custom-worker", source: "project" });
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Custom"));
		const tool = await taskTool({ "task.batch": batch, "async.enabled": false, "task.perCallModel": "off" });
		const work = { agent: "custom-worker", task: "Do work.", solutionSpace: "one way", model: "" };
		const args = validateAgentToolArguments(tool as unknown as AgentTool, {
			type: "toolCall",
			id: "custom-agent-placeholder",
			name: tool.name,
			arguments: batch ? { context: "Shared context", tasks: [work] } : work,
		});
		const result = await tool.execute("custom-agent-placeholder", args as TaskParams);
		expect(result.isError).toBeFalsy();
		expect(run).toHaveBeenCalledTimes(1);
		expect(run.mock.calls[0]?.[0].perCallModelGrants).toBeUndefined();
	});

	// The same placeholder in `outputSchema`, the other field whose empty string can only be filler.
	// It refused the whole call before: `outputSchema: ""` passed its declared type and died parsing
	// at preflight.
	it.each([["outputSchema", { "task.structured": true }, { outputSchema: "" }]] as const)(
		"dispatches a call whose %s is only a placeholder",
		async (_field, extra, fill) => {
			mockDiscovery();
			const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Pong"));
			const tool = await taskTool({
				"task.batch": true,
				"async.enabled": false,
				"task.perCallModel": "off",
				...extra,
			});
			const work = { task: "Reply PONG.", solutionSpace: "one fixed answer", name: "Pong", agent: "task", ...fill };
			const args = validateAgentToolArguments(tool as unknown as AgentTool, {
				type: "toolCall",
				id: "task-blank-field",
				name: tool.name,
				arguments: { context: "Shared context", tasks: [work] },
			});
			const result = await tool.execute("task-blank-field", args as TaskParams);
			expect(result.isError).toBeFalsy();
			expect(run).toHaveBeenCalledTimes(1);
		},
	);

	// A blank `task` names no work at all, so it is not a placeholder to drop: it keeps the specific
	// refusal for `task`, not a message about choosing between fields.
	it("still refuses a blank `task` with its own message", async () => {
		mockDiscovery();
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Unexpected"));
		const tool = await taskTool({ "task.batch": true, "async.enabled": false });
		const result = await tool.execute("task-blank-task-alone", {
			context: "Shared context",
			tasks: [{ task: "", solutionSpace: "one fixed answer", name: "Pong", agent: "task" }],
		} as never);
		expect(result.isError).toBe(true);
		expect(firstText(result)).toMatch(/non-empty|missing `task`/i);
		expect(firstText(result)).not.toMatch(/exactly one of/i);
		expect(run).not.toHaveBeenCalled();
	});

	// Dropping a blank placeholder field beside a blank `task` must not change the refusal: the item
	// still names no work, and still gets the specific `task` refusal.
	it("keeps the `task` refusal when a blank `task` sits beside a placeholder field", async () => {
		mockDiscovery();
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Unexpected"));
		const tool = await taskTool({ "task.batch": true, "async.enabled": false });
		const result = await tool.execute("task-both-blank", {
			context: "Shared context",
			tasks: [{ task: "", outputSchema: "", solutionSpace: "one fixed answer", name: "Pong", agent: "task" }],
		} as never);
		expect(result.isError).toBe(true);
		expect(firstText(result)).toMatch(/non-empty|missing `task`/i);
		expect(firstText(result)).not.toMatch(/exactly one of/i);
		expect(run).not.toHaveBeenCalled();
	});

	// An array that names nothing is filler too, and three work streams outside this one were blocked
	// by it: the gate fires for any value that is not `undefined`, before a selector is looked at, so
	// `model: []` was answered with "Per-call model is disabled… Omit model" for a field the caller
	// filled with nothing.
	//
	// These go through `validateAgentToolArguments`, which the earlier version of them did not — they
	// called `execute` directly while their comment cited validation as the measurement, which is how
	// a narrow schema went unnoticed. With `model` declared as `string` alone, validation rewrote an
	// array to its JSON text and `[]` reached dispatch as `"[]"`. Every row runs in both gate modes:
	// wherever `model` is declared it is `string | string[]` now, so both cells must agree.
	const gateCells = ["off", "on"] as const;

	interface ArrayModelDispatch {
		result: AgentToolResult;
		spawned: number;
		grants: unknown;
	}

	async function dispatchArrayModel(perCallModel: string, model: unknown): Promise<ArrayModelDispatch> {
		mockDiscovery([taskAgent]);
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Pong"));
		const tool = await taskTool({ "task.batch": true, "async.enabled": false, "task.perCallModel": perCallModel });
		const args = validateAgentToolArguments(tool as unknown as AgentTool, {
			type: "toolCall",
			id: "task-array-model",
			name: tool.name,
			arguments: {
				context: "Shared context",
				tasks: [{ task: "Reply PONG.", solutionSpace: "one fixed answer", agent: "task", name: "Pong", model }],
			},
		});
		const result = await tool.execute("task-array-model", args as TaskParams);
		return { result, spawned: run.mock.calls.length, grants: run.mock.calls[0]?.[0].perCallModelGrants };
	}

	for (const gate of gateCells) {
		it.each([
			["an empty array", [] as unknown],
			["an array of blanks", ["", "  "]],
		] as const)(`dispatches a validated call whose model is %s (gate ${gate})`, async (_label, model) => {
			const { result, spawned, grants } = await dispatchArrayModel(gate, model);
			expect(firstText(result)).not.toMatch(/per-call model is disabled/i);
			expect(result.isError).toBeFalsy();
			expect(spawned).toBe(1);
			expect(grants).toBeUndefined();
		});

		// A populated array is a real mistake, not filler, and must reach a message that says what to
		// send instead. With the gate off that is "omit model"; with it on, the exact selector form.
		//
		// A non-string entry belongs here for the refusal, not for the predicate: the declared element
		// type is `string`, so validation rewrites `[123]` to the JSON text `"[123]"` before dispatch
		// sees it, and it never reaches the array branch at all. The predicate's non-string case is
		// pinned on the raw path instead, below.
		it.each([
			["a real selector", ["openai/gpt-5.4"] as unknown, true],
			["two selectors", ["openai/gpt-5.4", "anthropic/claude-opus-5"], true],
			["a non-string entry", [123], false],
		] as const)(
			`refuses a validated call whose model is %s (gate ${gate})`,
			async (_label, model, survivesAsArray) => {
				const { result, spawned } = await dispatchArrayModel(gate, model);
				expect(result.isError).toBe(true);
				expect(spawned).toBe(0);
				if (gate === "off") {
					expect(firstText(result)).toMatch(/Omit model to use the agent's configured model/);
				} else {
					expect(firstText(result)).toMatch(/one exact provider\/model-id selector/);
					// A genuine string array is quoted back as the array the caller sent. A non-string one is
					// quoted as the JSON text validation rewrote it to, which is what the caller will see.
					const quoted = survivesAsArray ? JSON.stringify(model) : JSON.stringify(JSON.stringify(model));
					expect(firstText(result)).toContain(`value ${quoted}.`);
				}
			},
		);
	}

	// Where the predicate's non-string case IS reachable: an internal caller bypassing the wire schema,
	// which is also what the lenient raw path hands dispatch when a sibling item fails validation.
	// `every(isBlankString)` keeps a malformed selector so the gate refuses it; the looser
	// `!some(isRealString)` called it blank and dropped it, and the task then spawned with the gate
	// never consulted.
	// One malformed array is enough: a numeric, object and nested-array entry all take the same
	// non-blank-element branch of `isBlankArray` and assert the same refusal, so the extra rows covered
	// no distinct route. The blank-array and populated-string cases above are the other two branches.
	it("refuses an internal call whose model array holds a non-string entry", async () => {
		const model: unknown = [123];
		mockDiscovery();
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Unexpected"));
		const tool = await taskTool({ "task.batch": true, "async.enabled": false, "task.perCallModel": "off" });
		const result = await tool.execute("task-raw-array-model", {
			context: "Shared context",
			tasks: [{ task: "Reply PONG.", solutionSpace: "one fixed answer", agent: "task", name: "Pong", model }],
		} as never);
		expect(result.isError).toBe(true);
		expect(run).not.toHaveBeenCalled();
	});

	// The other half of the scoping, and the case it actually changes. `outputSchemaInputSchema` admits
	// any object and an array is one, so an array `outputSchema` survives validation and nothing
	// downstream shape-checks it. Before this change arrays were never filler for any key, so an
	// `outputSchema: []` stayed the caller's schema; adding an array arm for every blankable key made
	// it blank and dropped it, handing the agent's own schema to a caller that asked for none.
	// `model` is the only key with an array arm now, which restores that.
	it.each([
		["an empty array", [] as unknown],
		["an array of blanks", ["", "  "]],
		["a populated array", [{ type: "object" }]],
	] as const)("keeps %s as the caller's `outputSchema` rather than treating it as filler", async (_l, schema) => {
		mockDiscovery();
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Pong"));
		const tool = await taskTool({ "task.batch": true, "async.enabled": false, "task.structured": true });
		const result = await tool.execute("task-array-output-schema", {
			context: "Shared context",
			tasks: [{ task: "Do work", solutionSpace: "c", agent: "task", name: "Arr", outputSchema: schema }],
		} as never);
		expect(result.isError).toBeFalsy();
		expect(run).toHaveBeenCalledTimes(1);
		const options = run.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
		expect(options.outputSchemaSource).toBe("caller");
		expect(options.outputSchema).toEqual(schema);
	});

	// An item's `model` must reach the per-call gate, so a call naming a model the settings forbid is
	// refused rather than quietly run on the agent's own. Since upstream gated the field on
	// `task.perCallModel`, the item schema declares no `model` while the gate is off, and
	// `keepItemModelKey` in ./types is what carries an undeclared one through validation. This pins
	// that it does.
	it("keeps an undeclared batch item's real model, so the disabled gate still refuses it", async () => {
		mockDiscovery();
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Unexpected"));
		const tool = await taskTool({ "task.batch": true, "async.enabled": false, "task.perCallModel": "off" });
		const args = validateAgentToolArguments(tool as unknown as AgentTool, {
			type: "toolCall",
			id: "task-undeclared-model",
			name: tool.name,
			arguments: {
				context: "Shared context",
				tasks: [{ task: "Do work", solutionSpace: "c", agent: "task", name: "Worker", model: "openai/gpt-5.4" }],
			},
		});
		expect((args as TaskParams).tasks?.[0]?.model).toBe("openai/gpt-5.4");
		const result = await tool.execute("task-undeclared-model", args as TaskParams);
		expect(firstText(result)).toMatch(/per-call model is disabled/i);
		expect(result.isError).toBe(true);
		expect(run).not.toHaveBeenCalled();
	});

	// Skipped because the guarantee is missing, not because the case stopped mattering. A call whose
	// arguments need repair (`name: 5` here) loses the key before `keepItemModelKey` can carry it:
	// `validateToolArguments` repairs against the advertised schema, `coerceArgsFromIssues` deletes the
	// value at an unrecognized key's path at any depth, and only keys dropped at the ROOT are put back.
	// The child then runs on the agent's own model and preflight never refuses it. A call the repair
	// cannot mend keeps the key, because the lenient fallback hands the tool its raw arguments; only
	// the repairable middle loses it.
	//
	// It is upstream's, not this member's. The same probe at pristine upstream main
	// 7027a619a41c1eccdae6a5f07de91c43e2a487e3, with no fork code present, returns the same arguments
	// without `model`. Tracked, with the probe and both measurements, in dispatch://INFRA-2381.
	// Un-skip this test with the fix; do not re-aim it at the guarantee that happens to hold.
	it.skip("keeps a repaired batch item's real model, so the disabled gate still refuses it", async () => {
		mockDiscovery();
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Unexpected"));
		const tool = await taskTool({ "task.batch": true, "async.enabled": false, "task.perCallModel": "off" });
		const args = validateAgentToolArguments(tool as unknown as AgentTool, {
			type: "toolCall",
			id: "task-repaired-model",
			name: tool.name,
			// `name: 5` is the repair trigger: a number where the schema wants a string.
			arguments: {
				context: "Shared context",
				tasks: [{ task: "Do work", solutionSpace: "c", agent: "task", name: 5, model: "openai/gpt-5.4" }],
			},
		});
		expect((args as TaskParams).tasks?.[0]?.model).toBe("openai/gpt-5.4");
		const result = await tool.execute("task-repaired-model", args as TaskParams);
		expect(firstText(result)).toMatch(/per-call model is disabled/i);
		expect(result.isError).toBe(true);
		expect(run).not.toHaveBeenCalled();
	});

	// The approval prompt is built from the raw arguments. Before the fix a call carrying a placeholder
	// model was refused, so nobody saw it; now it runs, and a prompt that announced a model the run
	// ignores would be approving something other than what happens.
	it("hides a placeholder model in the approval prompt, and keeps a real one", async () => {
		mockDiscovery();
		const tool = await taskTool({ "task.batch": true, "async.enabled": false });
		const lines = tool.formatApprovalDetails({
			context: "Shared context",
			tasks: [
				{ task: "Do work", solutionSpace: "c", agent: "task", name: "Blank", model: "   ", outputSchema: "" },
				{ task: "Do other work", solutionSpace: "c", agent: "task", name: "Real", model: "p/real" },
			],
		});
		expect(lines.some(line => /^Task 1 model:/.test(line))).toBe(false);
		expect(lines).toContain("Task 2 model: p/real");
	});

	it("still rejects a non-object batch item with the shape error instead of throwing", async () => {
		mockDiscovery();
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Unexpected"));
		const tool = await taskTool({ "task.batch": true, "async.enabled": false });
		const result = await tool.execute("task-null-item", { context: "Shared context", tasks: [null] } as never);
		expect(result.isError).toBe(true);
		expect(firstText(result)).not.toContain("TypeError");
		expect(run).not.toHaveBeenCalled();
	});

	// On the lenient raw path nothing has coerced scalars to their declared types, and `name`/`agent`
	// were trimmed without a check — so a numeric one threw a `TypeError` out of the tool. The trigger
	// is a pair: a sibling that fails the wire schema while still dispatching (no `solutionSpace`) is
	// what sends the whole call down that path.
	it.each([
		["name", { name: 123 }],
		["agent", { agent: 7 }],
	] as const)("reports a non-string %s as a shape error on the lenient raw path", async (field, fill) => {
		mockDiscovery();
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Unexpected"));
		const tool = await taskTool({ "task.batch": true, "async.enabled": false });
		const args = validateAgentToolArguments(tool as unknown as AgentTool, {
			type: "toolCall",
			id: "task-raw-scalars",
			name: tool.name,
			arguments: {
				context: "Shared context",
				tasks: [
					{ task: "Do work", solutionSpace: "c", agent: "task", ...fill },
					// No `solutionSpace`: fails the wire schema, still dispatches, so the call falls back to raw.
					{ task: "Do other work", agent: "task", name: "Sibling" },
				],
			},
		});
		const result = await tool.execute("task-raw-scalars", args as TaskParams);
		expect(result.isError).toBe(true);
		expect(firstText(result)).toContain(`invalid \`${field}\``);
		expect(firstText(result)).not.toContain("TypeError");
		expect(run).not.toHaveBeenCalled();
	});

	// The refusals above test the value, not the key. An own key holding `undefined` names nothing,
	// and internal callers do produce them — `repairTaskParams` and `copyTaskFields` both materialize
	// `context`/`tasks` that way — so an `Object.hasOwn` test refused a call that asked for nothing.
	it.each([
		["isolated", { isolated: undefined }],
		["agent", { agent: undefined }],
		["schema", { schema: undefined }],
	] as const)("dispatches a batch call whose top-level %s is an own key holding undefined", async (_f, extra) => {
		mockDiscovery();
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Pong"));
		const tool = await taskTool({ "task.batch": true, "async.enabled": false, "task.isolation.enabled": true });
		const result = await tool.execute("task-own-undefined", {
			context: "Shared context",
			...extra,
			tasks: [{ task: "Reply PONG.", solutionSpace: "one fixed answer", name: "Pong", agent: "task" }],
		} as never);
		expect(result.isError).toBeFalsy();
		expect(run).toHaveBeenCalledTimes(1);
	});

	// A real top-level value still gets its own actionable refusal, on the same three fields.
	it.each([
		["isolated", { isolated: true }, /Top-level `isolated` is not part of the batch shape/],
		["agent", { agent: "task" }, /`agent`/],
		["schema", { schema: { type: "object" } }, /rename the stale `schema` field/],
	] as const)("still refuses a real top-level %s on a batch call", async (_f, extra, expected) => {
		mockDiscovery();
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Unexpected"));
		const tool = await taskTool({ "task.batch": true, "async.enabled": false, "task.isolation.enabled": true });
		const result = await tool.execute("task-real-top-level", {
			context: "Shared context",
			...extra,
			tasks: [{ task: "Reply PONG.", solutionSpace: "one fixed answer", name: "Pong", agent: "task" }],
		} as never);
		expect(result.isError).toBe(true);
		expect(firstText(result)).toMatch(expected);
		expect(run).not.toHaveBeenCalled();
	});

	// The scalar guard covers the flat call shape too, not only batch items: the throw is reachable
	// from either, and guarding the shape that happened to be reported would have left the other.
	it.each([
		["name", { name: 123 }],
		["agent", { agent: 7 }],
	] as const)("reports a non-string %s on a flat call instead of throwing", async (field, fill) => {
		mockDiscovery();
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Unexpected"));
		const tool = await taskTool({ "task.batch": false, "async.enabled": false });
		const result = await tool.execute("task-flat-scalars", {
			task: "Do work",
			solutionSpace: "c",
			...fill,
		} as never);
		expect(result.isError).toBe(true);
		expect(firstText(result)).toContain(`invalid \`${field}\``);
		expect(firstText(result)).not.toContain("TypeError");
		expect(run).not.toHaveBeenCalled();
	});

	// The boundary the four value-tests above are drawn against, pinned from the other side.
	//
	// `guardBatchAgent` refuses inside the wire-schema narrow, and this asserts against the schema
	// rather than the tool because neither route through the tool shows the narrow's decision:
	// `tool.execute` bypasses schema validation altogether, and shared validation repairs the input
	// by dropping an own key holding `undefined` before the narrow's verdict can matter — measured,
	// and it succeeds that way even with `lenientArgValidation` off, so this is not the lenient
	// fallback to raw arguments an earlier version of this comment claimed. A test driven through
	// the tool is therefore green whichever way the narrow tests presence, which is how round 6 found
	// that restoring `Object.hasOwn` here left every committed test passing. The schema is the only
	// place the difference is observable.
	it("admits a batch call whose top-level agent is an own key holding undefined, and refuses a real one", () => {
		const schema = getTaskSchema({ isolationEnabled: false, batchEnabled: true });
		const item = { task: "Do A.", solutionSpace: "one fixed answer", agent: "task" };

		const namedNothing = schema({ context: "ctx", agent: undefined, tasks: [item] });
		expect(isRecord(namedNothing)).toBe(true);
		expect(String(namedNothing)).not.toContain("not at the top level");

		const namedSomething = schema({ context: "ctx", agent: "task", tasks: [item] });
		expect(String(namedSomething)).toContain("`agent` specified in `tasks[].agent`, not at the top level");
	});

	// The other half of that boundary, and the one place presence deliberately still decides.
	// `#resultParams` reads `Object.hasOwn(params, "outputSchema")` on purpose, because
	// `resolveSchema` in ./structured-subagent tests presence the same way and the carrying chain
	// (`resolveSpawnItems`, `spawnParamsFor`) uses `in`. An own key holding `undefined` therefore
	// means "no schema, and ignore the agent's own" — converting this one to a value test would
	// desynchronise it from the resolver and hand the agent's schema back to a caller that said none.
	it("lets an own `outputSchema: undefined` suppress the agent's own declared schema", async () => {
		mockDiscovery({ ...taskAgent, output: { type: "object" } });
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Pong"));
		const tool = await taskTool({ "task.batch": true, "async.enabled": false, "task.structured": true });
		const result = await tool.execute("task-own-undefined-schema", {
			context: "Shared context",
			tasks: [{ task: "Do work", solutionSpace: "c", agent: "task", name: "Suppressed", outputSchema: undefined }],
		} as never);
		expect(result.isError).toBeFalsy();
		expect(run).toHaveBeenCalledTimes(1);
		const options = run.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
		expect(options.outputSchemaSource).toBe("caller");
		expect(options.outputSchemaOverridesAgent).toBe(true);
		expect(options.outputSchema).toBeUndefined();
	});

	// An internal caller bypasses the wire schema and may hold its real `model` anywhere an object can
	// hold a property. Spreading own enumerable properties to drop a blank sibling deletes the rest,
	// so the gate would never see the selector: the task would spawn on the agent's configured model
	// while the approval prompt still named the requested one. Enumerability is a storage choice and
	// says nothing about what the field means, so every one of these must still reach the gate.
	const protoLiteral = (): Record<string, unknown> => Object.create({ model: "openai/gpt-5.4" });
	const classGetter = (): Record<string, unknown> => {
		// A class accessor is non-enumerable and on the prototype — the shape a spread loses twice over.
		class Carrier {
			get model(): string {
				return "openai/gpt-5.4";
			}
		}
		return new Carrier() as unknown as Record<string, unknown>;
	};
	const ownHidden = (): Record<string, unknown> => {
		const item: Record<string, unknown> = {};
		Object.defineProperty(item, "model", { value: "openai/gpt-5.4", enumerable: false });
		return item;
	};
	const ownHiddenGetter = (): Record<string, unknown> => {
		const item: Record<string, unknown> = {};
		Object.defineProperty(item, "model", { get: () => "openai/gpt-5.4", enumerable: false });
		return item;
	};

	it.each([
		["an enumerable prototype property", protoLiteral],
		["a class prototype getter", classGetter],
		["a non-enumerable own property", ownHidden],
		["a non-enumerable own getter", ownHiddenGetter],
	] as const)("keeps a real model held as %s while dropping a blank sibling field", async (_label, make) => {
		mockDiscovery();
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Unexpected"));
		const tool = await taskTool({
			"task.batch": true,
			"async.enabled": false,
			"task.perCallModel": "off",
			"task.structured": true,
		});
		const item = make();
		Object.assign(item, { task: "Do work", solutionSpace: "c", agent: "task", name: "Proto", outputSchema: "" });
		const result = await tool.execute("task-proto-model", { context: "Shared context", tasks: [item] } as never);
		expect(firstText(result)).toMatch(/per-call model is disabled/i);
		expect(result.isError).toBe(true);
		expect(run).not.toHaveBeenCalled();
	});

	// `null` is not a placeholder. Presence, not truthiness, makes the caller's output schema win, so
	// `outputSchema: null` is how a caller says "no schema, and ignore the agent's own". Dropping it
	// would silently hand the agent's declared schema back to a spawn that asked for none.
	it("keeps an explicit `outputSchema: null` as the caller's own schema", async () => {
		mockDiscovery();
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Pong"));
		const tool = await taskTool({ "task.batch": true, "async.enabled": false, "task.structured": true });
		const result = await tool.execute("task-null-schema", {
			context: "Shared context",
			tasks: [{ task: "Do work", solutionSpace: "c", agent: "task", name: "NullSchema", outputSchema: null }],
		} as never);
		expect(result.isError).toBeFalsy();
		expect(run).toHaveBeenCalledTimes(1);
		const options = run.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
		expect(options.outputSchemaSource).toBe("caller");
		expect(options.outputSchemaOverridesAgent).toBe(true);
		expect(options.outputSchema).toBeNull();
	});
});
