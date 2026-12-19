import { afterAll, describe, expect, it, vi } from "bun:test";
import * as vm from "node:vm";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	EVAL_TIMEOUT_PAUSE_OP,
	EVAL_TIMEOUT_RESUME_OP,
	isEvalTimeoutControlEvent,
} from "@oh-my-pi/pi-coding-agent/eval/bridge-timeout";
import {
	buildBridgeToolContext,
	callSessionTool,
	type SessionToolDispatchPolicy,
} from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { TodoTool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { JAVASCRIPT_ORCHESTRATION_PRELUDE } from "../../src/eval/js/shared/prelude";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { loadPrelude } from "../helpers/prelude-sandbox";

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

function createTool(name: string, execute: AgentTool["execute"], parameters: unknown = type({})): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters,
		execute,
	} as unknown as AgentTool;
}

function createSession(tools: AgentTool[]): ToolSession {
	const registry = new Map(tools.map(tool => [tool.name, tool]));
	return {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated(),
		getToolByName: name => registry.get(name),
	};
}

/** Session over `tools` whose calls record non-watchdog status events. */
function harness(tools: AgentTool[], extra?: Partial<ToolSession>) {
	const statuses: Array<Record<string, unknown>> = [];
	const session: ToolSession = { ...createSession(tools), ...extra };
	const call = (name: string, args: unknown) =>
		callSessionTool(name, args, {
			session,
			emitStatus: event => {
				if (!isEvalTimeoutControlEvent(event)) statuses.push(event);
			},
		});
	return { session, statuses, call };
}

/** A real TodoTool, optionally exposed under a wire alias, over in-memory phases. */
function todoHarness(phases: TodoPhase[], wireName = "todo") {
	const state = { phases, persisted: [] as TodoPhase[][] };
	const lookup = vi.fn((name: string) => (name === wireName ? (todoTool as unknown as AgentTool) : undefined));
	const h = harness([], {
		getTodoPhases: () => state.phases,
		setTodoPhases: next => {
			state.phases = next;
		},
		commitTodoPhases: next => state.persisted.push(next),
		getToolForEvalBridge: lookup,
	});
	const todoTool = new TodoTool(h.session);
	if (wireName !== "todo") Object.assign(todoTool, { customWireName: wireName });
	return { ...h, state, lookup, call: (args: unknown) => h.call(wireName, args) };
}

const numberIntent = { properties: { [INTENT_FIELD]: { type: "number" } }, required: [INTENT_FIELD] };
const intentOrValue = [
	{ type: "object", ...numberIntent, additionalProperties: false },
	{ type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
];
const presence = { required: ["i"] };
const annotatedPresence = { type: "object", required: ["i"], description: "Reserved name" };

// Each tool echoes `typeof args.i:args.i`; `null` expects validation to reject before execute.
const INTENT_CASES: Array<[string, unknown, Record<string, unknown>, string | null]> = [
	["rejects null for a required field", type({ value: "string" }), { value: null }, null],
	["coerces a declared intent field", type({ [INTENT_FIELD]: "number" }), { [INTENT_FIELD]: "5" }, "number:5"],
	["rejects a disallowed optional intent", type({ [`${INTENT_FIELD}?`]: "'allowed'" }), { i: "disallowed" }, null],
	["leaves a missing optional intent absent", type({ [`${INTENT_FIELD}?`]: "'allowed'" }), {}, "undefined:undefined"],
	[
		"strips harness intent from a closed schema",
		{ type: "object", properties: { value: { type: "string" } }, additionalProperties: false },
		{ value: "x", i: "caller intent" },
		"undefined:undefined",
	],
	[
		"preserves required-only intent",
		{ type: "object", required: ["i"] },
		{ i: "caller intent" },
		"string:caller intent",
	],
	[
		"preserves intent required by a dependent property",
		{ type: "object", properties: { mode: { type: "string" } }, dependentRequired: { mode: ["i"] } },
		{ mode: "active", i: "caller intent" },
		"string:caller intent",
	],
	[
		"rejects a missing field required by supplied intent",
		{ type: "object", dependentRequired: { i: ["value"] } },
		{ i: "caller intent" },
		null,
	],
	[
		"strips intent when propertyNames does not open a closed schema",
		{ type: "object", properties: { value: {} }, propertyNames: { type: "string" }, additionalProperties: false },
		{ value: "x", i: "caller intent" },
		"undefined:undefined",
	],
	[
		"preserves intent in object-valued const",
		{ type: "object", const: { i: "token" } },
		{ i: "token" },
		"string:token",
	],
	[
		"preserves intent in object-valued enum",
		{ type: "object", enum: [{ i: "token" }] },
		{ i: "token" },
		"string:token",
	],
	[
		"preserves intent admitted by propertyNames",
		{ type: "object", propertyNames: { const: "i" }, minProperties: 1 },
		{ i: "caller intent" },
		"string:caller intent",
	],
	[
		"preserves intent admitted by referenced propertyNames",
		{ type: "object", propertyNames: { $ref: "#/$defs/n" }, minProperties: 1, $defs: { n: { const: "i" } } },
		{ i: "caller intent" },
		"string:caller intent",
	],
	[
		"strips intent excluded by propertyNames",
		{ type: "object", propertyNames: { not: { const: "i" } } },
		{ i: "caller intent" },
		"undefined:undefined",
	],
	[
		"rejects invalid intent matched by patternProperties",
		{ type: "object", patternProperties: { "^i$": { type: "number" } } },
		{ i: "invalid" },
		null,
	],
	[
		"coerces intent consumed by additionalProperties",
		{ type: "object", additionalProperties: { type: "number" } },
		{ i: "5" },
		"number:5",
	],
	["validates intent schema-wide across anyOf", { anyOf: intentOrValue }, { value: "x", i: "invalid" }, null],
	[
		"leaves intent absent from the other anyOf branch",
		{ anyOf: intentOrValue },
		{ value: "x" },
		"undefined:undefined",
	],
	["coerces intent declared by an anyOf branch", { anyOf: intentOrValue }, { i: "5" }, "number:5"],
	["coerces intent declared by a oneOf branch", { oneOf: intentOrValue }, { i: "5" }, "number:5"],
	["coerces intent constrained by allOf", { type: "object", allOf: [numberIntent] }, { i: "5" }, "number:5"],
	[
		"coerces intent declared by a selected conditional branch",
		{
			type: "object",
			properties: { mode: { type: "string" } },
			required: ["mode"],
			if: { properties: { mode: { const: "intent" } }, required: ["mode"] },
			// oxlint-disable-next-line unicorn/no-thenable -- JSON Schema if/then/else keyword
			then: numberIntent,
		},
		{ mode: "intent", i: "5" },
		"number:5",
	],
	[
		"coerces intent declared by an activated dependent schema",
		{
			type: "object",
			properties: { enabled: { type: "boolean" } },
			required: ["enabled"],
			dependentSchemas: { enabled: numberIntent },
		},
		{ enabled: true, i: "5" },
		"number:5",
	],
	[
		"keeps intent predicates from bypassing conditional validation",
		{
			type: "object",
			if: { properties: { i: { const: "strict" } }, required: ["i"] },
			// oxlint-disable-next-line unicorn/no-thenable -- JSON Schema if/then/else keyword
			then: { properties: { value: { type: "number" } }, required: ["value"] },
		},
		{ i: "strict", value: "invalid" },
		null,
	],
	["strips intent from a presence prohibition", { type: "object", not: presence }, { i: "x" }, "undefined:undefined"],
	[
		"strips intent from an annotated presence prohibition",
		{ type: "object", not: annotatedPresence },
		{ i: "x" },
		"undefined:undefined",
	],
	[
		"strips intent from a referenced presence prohibition",
		{ type: "object", not: { $ref: "#/$defs/presence" }, $defs: { presence } },
		{ i: "x" },
		"undefined:undefined",
	],
	[
		"strips intent from a false property schema",
		{ type: "object", properties: { i: false } },
		{ i: "x" },
		"undefined:undefined",
	],
	[
		"strips intent prohibited by a false pattern schema",
		{ type: "object", patternProperties: { "^i$": false } },
		{ i: "x" },
		"undefined:undefined",
	],
	[
		"preserves intent constrained by unevaluatedProperties",
		{ type: "object", unevaluatedProperties: { type: "string" }, minProperties: 1 },
		{ i: "x" },
		"string:x",
	],
	[
		"preserves data required by negating a false property schema",
		{ type: "object", not: { properties: { i: false } } },
		{ i: "data" },
		"string:data",
	],
	[
		"preserves false-property predicates as decision inputs",
		// oxlint-disable-next-line unicorn/no-thenable -- JSON Schema if/then/else keyword
		{ type: "object", if: { properties: { i: false } }, then: false, else: true },
		{ i: "data" },
		"string:data",
	],
	[
		"preserves intent required by double negation",
		{ type: "object", not: { not: presence } },
		{ i: "data" },
		"string:data",
	],
	[
		"visits a shared reference under both negation polarities",
		{
			type: "object",
			anyOf: [{ $ref: "#/$defs/absent" }, { not: { $ref: "#/$defs/absent" } }],
			$defs: { absent: { not: presence } },
		},
		{},
		"undefined:undefined",
	],
	[
		"validates intent constraints inside a negated schema",
		{ type: "object", not: { properties: { i: { const: "forbidden" } }, required: ["i"] } },
		{ i: "forbidden" },
		null,
	],
	[
		"coerces intent through an escaped local reference",
		{
			$ref: "#/$defs/intent~1property~0schema",
			$defs: { "intent/property~schema": { type: "object", ...numberIntent, additionalProperties: false } },
		},
		{ i: "5" },
		"number:5",
	],
	[
		"terminates cyclic local references without claiming intent",
		{ $ref: "#/$defs/cycle", $defs: { cycle: { $ref: "#/$defs/cycle" } } },
		{ i: "caller intent" },
		"undefined:undefined",
	],
	[
		"does not treat a nested intent property as a root parameter",
		{
			type: "object",
			properties: { wrapper: { type: "object", properties: { i: { type: "number" } } } },
			additionalProperties: false,
		},
		{ wrapper: {}, i: "caller intent" },
		"undefined:undefined",
	],
];

describe("callSessionTool", () => {
	it.each(INTENT_CASES)("%s", async (_label, parameters, args, expected) => {
		const execute = vi.fn(async (_id: string, received: Record<string, unknown>) =>
			text(`${typeof received[INTENT_FIELD]}:${String(received[INTENT_FIELD])}`),
		);
		const { call } = harness([createTool("schema", execute as AgentTool["execute"], parameters)]);
		if (expected === null) {
			await expect(call("schema", args)).rejects.toThrow("Validation failed");
			expect(execute).not.toHaveBeenCalled();
		} else {
			expect(await call("schema", args)).toBe(expected);
		}
	});

	it("summarizes text results into the bridge value and status event", async () => {
		const { call, statuses } = harness([createTool("read", async () => text("hello"))]);
		expect(await call("read", { path: "/tmp/demo.txt" })).toBe("hello");
		expect(statuses).toEqual([expect.objectContaining({ op: "read", path: "/tmp/demo.txt", chars: 5 })]);
	});

	it("returns a large result whole, without the model's artifact spill or notices", async () => {
		const payload = JSON.stringify({
			items: Array.from({ length: 4000 }, (_, i) => ({ id: i, title: `item ${i}` })),
		});
		const saved: string[] = [];
		const { call } = harness([wrapToolWithMetaNotice(createTool("mcp_list", async () => text(payload)))], {
			getToolContext: () =>
				({
					sessionManager: {
						saveArtifact: async (value: string) => {
							saved.push(value);
							return "1";
						},
					},
				}) as unknown as AgentToolContext,
		});
		expect(await call("mcp_list", {})).toBe(payload);
		expect(saved).toEqual([]);
	});

	it("passes a FREEFORM tool's raw string as its input field", async () => {
		const tool = {
			...createTool("edit", async (_id, args) => text(JSON.stringify(args)), type({ input: "string" })),
			customFormat: { syntax: "lark" as const, definition: "start: /.+/" },
		};
		expect(await harness([tool]).call("edit", "*** patch")).toBe(`{"input":"*** patch"}`);
	});

	it("returns structured tool results when details or images are present", async () => {
		const { call } = harness([
			createTool("custom", async () => ({
				content: [
					{ type: "text", text: "done" },
					{ type: "image", mimeType: "image/png", data: "abc123" },
				],
				details: { ok: true },
			})),
		]);
		expect(await call("custom", {})).toEqual({
			text: "done",
			details: { ok: true },
			images: [{ mimeType: "image/png", data: "abc123" }],
		});
	});

	it.each([
		["details.isError", { ...text("Error: bad input"), details: { server: "demo", isError: true } }],
		["top-level isError", { ...text("preview mismatch"), isError: true }],
	])("marks results and status events with %s as errors", async (_label, toolResult) => {
		const { call, statuses } = harness([createTool("custom", async () => toolResult as AgentToolResult)]);
		const message = toolResult.content[0]!.text;
		expect(await call("custom", {})).toEqual({
			text: message,
			details: "details" in toolResult ? toolResult.details : undefined,
			hasError: true,
		});
		expect(statuses).toEqual([
			expect.objectContaining({ op: "custom", chars: message.length, hasError: true, error: message }),
		]);
	});

	describe("todo", () => {
		it("validates optional nulls before executing", async () => {
			const todo = todoHarness([{ name: "Regression", tasks: [{ content: "Exercise", status: "in_progress" }] }]);
			const result = await todo.call({
				op: "done",
				phase: "Regression",
				list: null,
				task: null,
				items: null,
				reason: null,
			});
			expect(result).not.toEqual(expect.objectContaining({ hasError: true }));
			expect(todo.state.phases[0]?.tasks.map(task => task.status)).toEqual(["completed"]);
		});

		it("recovers a missing operation from raw parse metadata", async () => {
			const todo = todoHarness([]);
			const result = await todo.call({
				list: [{ phase: "Recovered", items: ["From malformed JSON"] }],
				__parseError: "Unexpected token",
				__rawJson: '{"list": [broken}',
			});
			expect(result).not.toEqual(expect.objectContaining({ hasError: true }));
			expect(todo.state.phases).toEqual([
				{ name: "Recovered", tasks: [{ content: "From malformed JSON", status: "in_progress" }] },
			]);
		});

		it.each(["todo", "checklist"])(
			"persists mutations reached as %s to the branch, but not reads or rejected batches",
			async wireName => {
				const todo = todoHarness(
					[{ name: "Ship", tasks: [{ content: "Persist", status: "in_progress" }] }],
					wireName,
				);
				await todo.call({ op: "done", task: "Persist" });
				expect(todo.lookup).toHaveBeenCalledTimes(1);
				expect(todo.state.persisted).toEqual([
					[{ name: "Ship", tasks: [{ content: "Persist", status: "completed" }] }],
				]);
				expect(todo.statuses).toEqual([expect.objectContaining({ op: "todo", committed: true })]);
				await todo.call({ op: "view" });
				await todo.call({ op: "done", task: "No such task" });
				expect(todo.state.persisted).toHaveLength(1);
			},
		);

		it("keeps status events bounded for large checklists", async () => {
			const todo = todoHarness([
				{
					name: "Ship",
					tasks: Array.from({ length: 100 }, (_, index) => ({
						content: `Task ${index}`,
						status: index === 0 ? ("in_progress" as const) : ("pending" as const),
					})),
				},
			]);
			await todo.call({ op: "done", task: "Task 0" });
			await todo.call({ op: "view" });
			expect(todo.state.phases[0]?.tasks[0]?.status).toBe("completed");
			expect(todo.statuses.map(event => event.committed)).toEqual([true, false]);
			expect(JSON.stringify(todo.statuses).length).toBeLessThan(500);
		});
	});

	it.each([
		["wait", "join_jobs"],
		["task", "delegate"],
	])("pauses the watchdog for %s reached through wire alias %s", async (name, alias) => {
		const ops: string[] = [];
		const tool = {
			...createTool(name, async () => {
				expect(ops).toEqual([EVAL_TIMEOUT_PAUSE_OP]);
				return text("done");
			}),
			customWireName: alias,
		};
		const session = {
			...createSession([tool]),
			getToolForEvalBridge: (n: string) => (n === alias ? tool : undefined),
		};
		expect(await callSessionTool(alias, {}, { session, emitStatus: event => ops.push(event.op) })).toBe("done");
		expect(ops).toEqual([EVAL_TIMEOUT_PAUSE_OP, EVAL_TIMEOUT_RESUME_OP, name]);
	});

	it.each([
		["checkpoint", "checkpoint", "cannot run through the eval bridge"],
		["rewind", "rewind", "cannot run through the eval bridge"],
		["yield", "yield", "call the direct `yield` tool"],
		["checkpoint", "savepoint", "`checkpoint` cannot run through the eval bridge"],
		["rewind", "restorepoint", "`rewind` cannot run through the eval bridge"],
		["yield", "submit", "`yield` cannot run through the eval bridge"],
	])("rejects %s (called as %s) that requires a direct tool result", async (name, alias, message) => {
		const execute = vi.fn().mockResolvedValue(text("not committed"));
		const tool = name === alias ? createTool(name, execute) : { ...createTool(name, execute), customWireName: alias };
		const extra =
			name === alias ? undefined : { getToolForEvalBridge: (n: string) => (n === alias ? tool : undefined) };
		await expect(harness([tool], extra).call(alias, {})).rejects.toThrow(message);
		expect(execute).not.toHaveBeenCalled();
	});

	it("resolves tools through the eval-bridge lookup, never the raw registry", async () => {
		await expect(harness([]).call("missing", {})).rejects.toThrow("Unknown tool from js runtime");
		const rawExecute = vi.fn().mockResolvedValue(text("raw"));
		const authorized = createTool("write", async () => text("authorized"));
		const raw = [createTool("write", rawExecute)];
		expect(await harness(raw, { getToolForEvalBridge: () => authorized }).call("write", {})).toBe("authorized");
		await expect(harness(raw, { getToolForEvalBridge: () => undefined }).call("write", {})).rejects.toThrow(
			"registered but not available in this session",
		);
		expect(rawExecute).not.toHaveBeenCalled();
	});
});

const contextAuthStorage = createInMemoryAuthStorage();
const contextModelRegistry = new ModelRegistry(contextAuthStorage);
const contextSessionManager = SessionManager.inMemory();
afterAll(() => contextAuthStorage.close());

/** A base session context: the bridge layers its own fields over it and reads none of the rest. */
function sessionContext(overrides: Partial<AgentToolContext> = {}): AgentToolContext {
	return {
		sessionManager: contextSessionManager,
		modelRegistry: contextModelRegistry,
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
		...overrides,
	};
}

describe("SessionToolDispatchPolicy", () => {
	describe("allowedBridges", () => {
		it("runs a listed bridge and fails closed on any other without running it", async () => {
			const getTurnBudget = vi.fn(() => ({ total: 100, spent: 40, hard: true }));
			const { session } = harness([createTool("read", async () => text("contents"))], { getTurnBudget });
			const call = (name: string, allowed: string[]) =>
				callSessionTool(name, {}, { session }, { allowedBridges: new Set(allowed) });

			expect(await call("__budget__", ["__budget__"])).toEqual({ total: 100, spent: 40, hard: true });
			getTurnBudget.mockClear();
			await expect(call("__budget__", ["__status__"])).rejects.toThrow(
				"Bridge __budget__ is not enabled in this runtime.",
			);
			expect(getTurnBudget).not.toHaveBeenCalled();
			// Only synthetic `__*` bridges are gated; ordinary session tools still run.
			expect(await call("read", [])).toBe("contents");
		});

		it("words the rejection with disallowedBridgeMessage, falling back to the default text", async () => {
			const { session } = harness([]);
			const policy: SessionToolDispatchPolicy = {
				allowedBridges: new Set(),
				disallowedBridgeMessage: name => (name === "__shell__" ? "Use tool.bash(...) instead." : undefined),
			};
			await expect(callSessionTool("__shell__", { command: "true" }, { session }, policy)).rejects.toThrow(
				"Use tool.bash(...) instead.",
			);
			await expect(callSessionTool("__budget__", {}, { session }, policy)).rejects.toThrow(
				"Bridge __budget__ is not enabled in this runtime.",
			);
		});

		it("rejects an unknown __* bridge name even when the runtime lists it", async () => {
			const { session } = harness([]);
			await expect(callSessionTool("__nope__", {}, { session })).rejects.toThrow(
				"Unknown eval bridge operation: __nope__",
			);
			await expect(
				callSessionTool("__nope__", {}, { session }, { allowedBridges: new Set(["__nope__"]) }),
			).rejects.toThrow("Unknown eval bridge operation: __nope__");
		});
	});

	describe("authorizeSubagent", () => {
		const taskArgs = { agent: "explore", task: "look around" };
		const taskTool = (execute: AgentTool["execute"]) =>
			createTool("task", execute, type({ agent: "string", task: "string" }));

		// Each bridge rejects `rewritten` with the message beside it, which tells a launch that was dispatched
		// from one the policy stopped.
		const LAUNCHES: Array<[string, "agent" | "workpool", Record<string, unknown>, Record<string, unknown>, string]> =
			[
				["__agent__", "agent", { prompt: "go" }, {}, "agent() received invalid arguments"],
				[
					"__workpool__",
					"workpool",
					{ op: "create" },
					{ op: "status" },
					"workpool operation requires a non-empty name",
				],
			];

		it.each(LAUNCHES)(
			"authorizes a %s launch and dispatches the args it returns",
			async (name, kind, args, rewritten, message) => {
				const { session } = harness([]);
				const authorizeSubagent = vi.fn(
					async (_kind: "agent" | "workpool", _args: unknown): Promise<unknown> => rewritten,
				);
				await expect(callSessionTool(name, args, { session }, { authorizeSubagent })).rejects.toThrow(message);
				expect(authorizeSubagent).toHaveBeenCalledWith(kind, args);
			},
		);

		it.each(LAUNCHES)("denies a %s launch the policy rejects", async (name, _kind, args) => {
			const { session } = harness([]);
			const authorizeSubagent = vi.fn(async (_kind: "agent" | "workpool", _args: unknown): Promise<unknown> => {
				throw new ToolError("subagents are disabled here");
			});
			await expect(callSessionTool(name, args, { session }, { authorizeSubagent })).rejects.toThrow(
				"subagents are disabled here",
			);
		});

		it("authorizes the session's task tool as an agent launch before it runs, through a wire alias too", async () => {
			const order: string[] = [];
			const tool = {
				...taskTool(async () => {
					order.push("execute");
					return text("spawned");
				}),
				customWireName: "delegate",
			};
			const session = {
				...createSession([tool]),
				getToolForEvalBridge: (name: string) => (name === "task" || name === "delegate" ? tool : undefined),
			};
			const authorizeSubagent = vi.fn(async (kind: "agent" | "workpool", args: unknown): Promise<unknown> => {
				order.push(`authorize ${kind}`);
				return args;
			});
			for (const name of ["task", "delegate"]) {
				expect(await callSessionTool(name, taskArgs, { session }, { authorizeSubagent })).toBe("spawned");
			}
			expect(authorizeSubagent).toHaveBeenCalledWith("agent", taskArgs);
			expect(order).toEqual(["authorize agent", "execute", "authorize agent", "execute"]);
		});

		it("never runs the task tool once the policy denies it, and leaves other tools ungated", async () => {
			const execute = vi.fn(async () => text("spawned"));
			const { session } = harness([taskTool(execute), createTool("read", async () => text("contents"))]);
			const authorizeSubagent = vi.fn(async (_kind: "agent" | "workpool", _args: unknown): Promise<unknown> => {
				throw new ToolError("subagents are disabled here");
			});
			await expect(callSessionTool("task", taskArgs, { session }, { authorizeSubagent })).rejects.toThrow(
				"subagents are disabled here",
			);
			expect(execute).not.toHaveBeenCalled();
			expect(await callSessionTool("read", {}, { session }, { authorizeSubagent })).toBe("contents");
			expect(authorizeSubagent).toHaveBeenCalledTimes(1);
		});

		it.each([
			["__agent__", { prompt: "go" }, {}],
			["__workpool__", { op: "create" }, { op: "status" }],
			["task", taskArgs, taskArgs],
		])("drops a %s launch whose cell aborts while the policy is deciding", async (name, args, dispatched) => {
			const execute = vi.fn(async () => text("spawned"));
			const { session } = harness([taskTool(execute)]);
			const controller = new AbortController();
			const reason = new Error("cell cancelled");
			const authorizeSubagent = vi.fn(async (_kind: "agent" | "workpool", _args: unknown): Promise<unknown> => {
				controller.abort(reason);
				return dispatched;
			});
			await expect(
				callSessionTool(name, args, { session, signal: controller.signal }, { authorizeSubagent }),
			).rejects.toBe(reason);
			expect(execute).not.toHaveBeenCalled();
		});
	});

	describe("sanitizeJudgmentArgs", () => {
		// Each bridge rejects the sanitized args with the message beside them, which shows they replaced the original.
		const JUDGMENTS: Array<
			[string, "judge" | "judge_batch", Record<string, unknown>, Record<string, unknown>, string]
		> = [
			["__judge__", "judge", { state: "ship it", questions: {} }, { state: "" }, "state must not be empty"],
			[
				"__judge_batch__",
				"judge_batch",
				{ op: "status", id: "none" },
				{ op: "sanitized" },
				'unknown op "sanitized"',
			],
		];

		it.each(JUDGMENTS)("hands %s the args its sanitizer returns", async (name, kind, args, sanitized, message) => {
			const { session } = harness([]);
			const sanitizeJudgmentArgs = vi.fn(
				async (_kind: "judge" | "judge_batch", _args: unknown): Promise<unknown> => sanitized,
			);
			await expect(callSessionTool(name, args, { session }, { sanitizeJudgmentArgs })).rejects.toThrow(message);
			expect(sanitizeJudgmentArgs).toHaveBeenCalledWith(kind, args);
		});

		it.each(JUDGMENTS)(
			"drops a %s call whose cell aborts while the sanitizer runs",
			async (name, _kind, args, sanitized) => {
				const { session } = harness([]);
				const controller = new AbortController();
				const reason = new Error("cell cancelled");
				const sanitizeJudgmentArgs = async (): Promise<unknown> => {
					controller.abort(reason);
					return sanitized;
				};
				await expect(
					callSessionTool(name, args, { session, signal: controller.signal }, { sanitizeJudgmentArgs }),
				).rejects.toBe(reason);
			},
		);
	});

	describe("validatePreludeCall", () => {
		it("blocks a prelude call while an async check rejects, and runs it once the check passes", async () => {
			const invoke = vi.fn(async () => text("ran"));
			const prelude: EvalPreludeDefinition = {
				name: "probe",
				documentation: "",
				javascript: "",
				python: "",
				exports: [],
				invoke,
			};
			const { session } = harness([], { getEvalPreludes: () => [prelude] });
			const request = { name: "probe", parameters: { action: "run" } };
			const rejecting = vi.fn(async (name: string, _parameters: unknown): Promise<void> => {
				throw new ToolError(`${name}.run() is not allowed here`);
			});

			await expect(
				callSessionTool("__prelude__", request, { session }, { validatePreludeCall: rejecting }),
			).rejects.toThrow("probe.run() is not allowed here");
			expect(rejecting).toHaveBeenCalledWith("probe", request.parameters);
			expect(invoke).not.toHaveBeenCalled();

			expect(
				await callSessionTool("__prelude__", request, { session }, { validatePreludeCall: async () => {} }),
			).toBe("ran");
			expect(invoke).toHaveBeenCalledTimes(1);
		});
	});
});

describe("buildBridgeToolContext", () => {
	it("layers the program's restrictions over the session context without touching it", async () => {
		const received: Array<AgentToolContext | undefined> = [];
		const base = sessionContext({ hasUI: true });
		const probe = createTool("probe", async (_id, _args, _signal, _onUpdate, context) => {
			received.push(context);
			return text("ok");
		});
		const { session } = harness([probe], { getToolContext: () => base });

		await callSessionTool(
			"probe",
			{},
			{ session, parentToolCallId: "eval-1", maxRawBytes: 1024, singlePathOnly: true },
		);
		await callSessionTool("probe", {}, { session });

		expect(received[0]).toMatchObject({
			hasUI: true,
			programmatic: true,
			parentToolCallId: "eval-1",
			maxRawBytes: 1024,
			singlePathOnly: true,
		});
		expect(received[0]?.sessionManager).toBe(contextSessionManager);
		expect(received[0]?.modelRegistry).toBe(contextModelRegistry);
		expect(received[1]).toMatchObject({ hasUI: true, programmatic: true });
		expect(received[1]).not.toHaveProperty("maxRawBytes");
		expect(received[1]).not.toHaveProperty("singlePathOnly");
		expect(base).not.toHaveProperty("programmatic");
	});

	it("never loosens a tighter session cap: the smaller maxRawBytes wins, and a session singlePathOnly stays", () => {
		const build = (base: Partial<AgentToolContext>, maxRawBytes: number | undefined) =>
			buildBridgeToolContext({
				session: harness([], { getToolContext: () => sessionContext(base) }).session,
				maxRawBytes,
			});

		expect(build({ maxRawBytes: 512 }, 1024)?.maxRawBytes).toBe(512);
		expect(build({ maxRawBytes: 2048 }, 1024)?.maxRawBytes).toBe(1024);
		expect(build({ maxRawBytes: 512 }, undefined)?.maxRawBytes).toBe(512);
		expect(build({}, 1024)?.maxRawBytes).toBe(1024);
		expect(build({ singlePathOnly: true }, 1024)?.singlePathOnly).toBe(true);
	});

	it.each<[string, ToolSession["getToolContext"]]>([
		["omitted", undefined],
		["returning nothing", () => undefined],
	])(
		"fails closed on a restriction when getToolContext is %s, and still runs unrestricted calls",
		async (_shape, getToolContext) => {
			const execute = vi.fn(async () => text("read"));
			const { session } = harness([createTool("read", execute)], getToolContext ? { getToolContext } : undefined);

			for (const restriction of [{ maxRawBytes: 1024 }, { singlePathOnly: true }]) {
				await expect(callSessionTool("read", {}, { session, ...restriction })).rejects.toThrow("no tool context");
				expect(() => buildBridgeToolContext({ session, ...restriction })).toThrow("no tool context");
			}
			expect(execute).not.toHaveBeenCalled();

			expect(await callSessionTool("read", {}, { session })).toBe("read");
			expect(buildBridgeToolContext({ session })).toBeUndefined();
		},
	);
});

describe("orchestration prelude", () => {
	it("returns the write tool's result from AgentHandle.send, receipts and error envelopes alike", async () => {
		const replies: unknown[] = [
			{ text: "Queued for a-1 (not started yet; delivered when it starts).", details: { message: { op: "send" } } },
			{ text: "No such agent.", hasError: true },
		];
		const writes: unknown[] = [];
		const sandbox = loadPrelude(async (name, args) => {
			if (name === "__agent__") return { id: "a-1", agent: "task" };
			if (name !== "write") throw new Error(`unexpected bridge call ${name}`);
			writes.push(args);
			return replies[writes.length - 1];
		});

		const sent = await vm.runInContext(
			'agent("go").then(async handle => [await handle.send("ping"), await handle.send("pong")])',
			sandbox,
		);

		expect(sent).toEqual(replies);
		expect(writes).toEqual([
			{ path: "agent://a-1", content: "ping", i: "Messaging agent" },
			{ path: "agent://a-1", content: "pong", i: "Messaging agent" },
		]);
	});

	it("loads without prelude.txt and parses options by the same rules", async () => {
		const sandbox: Record<string, unknown> = {
			__omp_call_tool__: async (name: string) => {
				if (name === "__judge__") return { answers: { ok: { type: "bool", bool: 1 } } };
				throw new Error(`unexpected bridge call ${name}`);
			},
		};
		vm.createContext(sandbox);
		vm.runInContext(JAVASCRIPT_ORCHESTRATION_PRELUDE, sandbox);
		const questions = { ok: { type: "bool", instructions: "Is it ready?" } };

		expect(await vm.runInContext(`judge("ship it", ${JSON.stringify(questions)})`, sandbox)).toEqual({
			ok: { type: "bool", bool: 1 },
		});
		// The sandbox has its own TypeError constructor, so match on the message.
		await expect(Promise.resolve(vm.runInContext("wait([], { timeout: 1 }, true)", sandbox))).rejects.toThrow(
			/do not mix both forms/,
		);
	});
});
