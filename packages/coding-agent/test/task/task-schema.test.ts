import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { TaskTool, taskSchema } from "@oh-my-pi/pi-coding-agent/task";
import { loadBundledAgents } from "@oh-my-pi/pi-coding-agent/task/agents";
import { cfgTaskPerCallModel, cfgTaskPerCallModelAllow } from "@oh-my-pi/pi-coding-agent/task/settings";
import { getTaskSchema } from "@oh-my-pi/pi-coding-agent/task/types";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { isRecord } from "@oh-my-pi/pi-utils";
import { mockDiscovery, taskSession } from "../helpers/Ucodingagen10";

let taskSchemaSessionIndex = 0;

function createSession(settings?: Record<string, unknown>) {
	return taskSession(
		{ "task.isolation.enabled": false, "task.batch": false, ...settings },
		{
			cwd: `/tmp/task-schema-${taskSchemaSessionIndex++}`,
		},
	);
}

function toolFor(settings?: Record<string, unknown>) {
	mockDiscovery([]);
	return TaskTool.create(createSession(settings));
}

// Contract: the single-spawn schema (`task.batch: false`; the exported
// `taskSchema` instance) carries no batch fields while accepting a caller
// `outputSchema` and its validation mode. The batch shape (`tasks[]` + shared
// `context`) is gated by the `task.batch` setting (default on, covered by
// test/task/task-batch.test.ts).

describe("task schema (single-spawn)", () => {
	it.each([false, true])("advertises only the source task.steps selects (batch=%s)", batchEnabled => {
		// Enabled first: the disabled schema must not reuse the enabled one from the cache.
		for (const steps of [true, false]) {
			const schema = getTaskSchema({ batchEnabled, isolationEnabled: false, structured: false, steps });
			const item = steps
				? { steps: ["Add the parser.", "Wire it in."], solutionSpace: "one defined change" }
				: { task: "Add the parser.", solutionSpace: "one defined change" };
			const parsed = schema(batchEnabled ? { context: "shared context", tasks: [item] } : item);
			if (parsed instanceof type.errors) throw new Error(parsed.summary);
			expect(parsed).toMatchObject(batchEnabled ? { tasks: [item] } : item);
			const wire = schema.toJsonSchema();
			const tasks = isRecord(wire.properties) ? wire.properties.tasks : undefined;
			const itemWire = batchEnabled && isRecord(tasks) ? tasks.items : wire;
			if (!isRecord(itemWire)) throw new Error("Expected an object schema for task input");
			expect(itemWire.required).toContain(steps ? "steps" : "task");
			expect(itemWire.properties).not.toHaveProperty(steps ? "task" : "steps");
		}
	});

	it("removes eval tool names from the wire shape when eval.tools.enabled is off", () => {
		const schema = getTaskSchema({
			isolationEnabled: false,
			batchEnabled: false,
			evalToolsEnabled: false,
		});
		const parsed = schema({
			agent: "scout",
			task: "Map the auth module.",
			solutionSpace: "c",
			tools: ["word_count"],
		});
		expect(parsed instanceof type.errors).toBe(false);
		if (parsed && typeof parsed === "object" && !(parsed instanceof type.errors)) {
			expect("tools" in parsed).toBe(false);
		}
	});

	it("retains caller outputSchema, schemaMode, and eval tool names while stripping stale keys", () => {
		const outputSchema = { type: "object", properties: { answer: { type: "string" } } };
		const parsed = taskSchema({
			agent: "scout",
			task: "Map the auth module.",
			solutionSpace: "c",
			outputSchema,
			schemaMode: "strict",
			tools: ["word_count"],
			context: "shared background",
			tasks: [{ name: "A", task: "..." }],
			schema: '{"properties":{}}',
		});
		expect(parsed instanceof type.errors).toBe(false);
		if (!(parsed instanceof type.errors)) {
			expect(parsed.outputSchema).toEqual(outputSchema);
			expect(parsed.schemaMode).toBe("strict");
			expect(parsed.tools).toEqual(["word_count"]);
			expect("tasks" in parsed).toBe(false);
			expect("context" in parsed).toBe(false);
			expect("schema" in parsed).toBe(false);
		}
	});
});

describe("task schema per-call model field", () => {
	it("advertises model only as one string when per-call model is enabled", () => {
		for (const batchEnabled of [false, true]) {
			for (const isolationEnabled of [false, true]) {
				const schema = getTaskSchema({ batchEnabled, isolationEnabled });
				const wireSchema = JSON.stringify(schema.toJsonSchema());
				expect(wireSchema).not.toContain('"model"');
				const perCall = JSON.stringify(
					getTaskSchema({ batchEnabled, isolationEnabled, perCallModel: true }).toJsonSchema(),
				);
				expect(perCall).toContain('"model":{"type":"string"}');
			}
		}
	});

	it.each([
		["off", false],
		["eval", false],
		["on", true],
		[undefined, true],
	] as const)("advertises model only when task.perCallModel allows task calls (%s)", async (mode, advertised) => {
		const tool = await toolFor(mode === undefined ? {} : { "task.perCallModel": mode });
		expect(JSON.stringify(tool.parameters.toJsonSchema()).includes('"model"')).toBe(advertised);
	});

	afterEach(() => vi.restoreAllMocks());
});

describe("task schema wake field", () => {
	it.each([false, true])("accepts wake at the top level and per item of a batch (isolation %p)", async isolation => {
		const tool = await toolFor({ "task.batch": true, "task.isolation.enabled": isolation });
		const parsed = (tool.parameters as (input: unknown) => unknown)({
			context: "Shared goal.",
			wake: "all",
			tasks: [{ task: "Map the auth module.", solutionSpace: "c", wake: "each" }],
		});
		expect(parsed instanceof type.errors ? parsed.summary : parsed).toMatchObject({
			wake: "all",
			tasks: [{ wake: "each" }],
		});
	});
});

describe("task spawn validation", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function executeText(
		params: unknown,
		agents: AgentDefinition[] = [],
		settings?: Record<string, unknown>,
	): Promise<string> {
		mockDiscovery(agents);
		const tool = await TaskTool.create(createSession(settings));
		const result = await tool.execute("tool-call", params);
		return result.content.find(part => part.type === "text")?.text ?? "";
	}

	it("defaults a missing agent to `task`", async () => {
		// With no `agent`, execute() normalizes to the `task` default, so the
		// failure is unknown-agent (none discovered), not missing-agent.
		const text = await executeText({ task: "..." });
		expect(text).toContain('Unknown agent "task"');
	});

	it("rejects a missing task", async () => {
		const text = await executeText({ agent: "scout" });
		expect(text).toContain("Missing `task`");
	});

	it.each([
		{
			label: "both task and steps",
			params: { agent: "scout", task: "Map auth.", steps: ["Map auth."] },
			refusal: "takes `task` or `steps`, not both",
		},
		{ label: "empty steps", params: { agent: "scout", steps: [] }, refusal: "invalid `steps`" },
		{ label: "a blank step", params: { agent: "scout", steps: ["Map auth.", "  "] }, refusal: "invalid `steps`" },
	])("refuses $label", async ({ params, refusal }) => {
		expect(await executeText({ ...params, solutionSpace: "c" })).toContain(refusal);
	});
	it("rejects a model override for an ordinary task while task.perCallModel is off", async () => {
		const schema = getTaskSchema({
			isolationEnabled: false,
			batchEnabled: false,
		});
		const params = {
			agent: "scout",
			task: "Map the auth module.",
			solutionSpace: "focused inspection",
			model: "anthropic/claude-sonnet-4-5",
		};
		expect(schema(params) instanceof type.errors).toBe(false);
		const scout = loadBundledAgents().find(agent => agent.name === "scout");
		if (!scout) throw new Error("Expected the bundled scout agent");
		expect(await executeText(params, [scout], { "task.perCallModel": "off" })).toContain("task.perCallModel: off");
	});

	it("documents role presets and list_models while task.perCallModel allows task calls, never a model list", async () => {
		const config = (mode?: string) => ({
			...(mode === undefined ? {} : { "task.perCallModel": mode }),
			modelRoles: { smol: "anthropic/claude-haiku-4-5", slow: "openai/gpt-5.5" },
			"task.perCallModelAllow": ["openai/gpt-5.5"],
		});
		for (const mode of ["off", "eval"]) {
			const text = (await toolFor(config(mode))).description;
			expect(text).not.toContain("`model`: a role preset");
			expect(text).not.toContain("list_models");
		}
		// Default (`on`) and explicit `on` render the same guidance.
		for (const mode of [undefined, "on"]) {
			const text = (await toolFor(config(mode))).description;
			expect(text).toContain("`model`: a role preset (e.g. `smol`)");
			expect(text).toContain("`list_models`");
			expect(text).toContain("NEVER substitute another");
			// Usable models come from list_models, so configured values never reach the description.
			expect(text).not.toContain("anthropic/claude-haiku-4-5");
			expect(text).not.toContain("openai/gpt-5.5");
		}
	});

	it("keeps the description stable across role and allowlist edits and drops model when turned off", async () => {
		mockDiscovery([]);
		const session = createSession({ modelRoles: { smol: "mock/original-role" } });
		const tool = await TaskTool.create(session);
		const before = tool.description;
		session.settings.overrideModelRoles({ smol: "mock/replacement-role" });
		cfgTaskPerCallModelAllow.override(session.settings, ["mock/replacement-role"]);
		expect(tool.description).toBe(before);
		cfgTaskPerCallModel.override(session.settings, "off");
		expect(tool.description).not.toContain("`model`: a role preset");
	});

	it.each([
		["permissive (default)", undefined, "default permissive"],
		["strict", "strict", "default strict"],
	] as const)("tells the model that subagents of a %s session inherit its schemaMode", async (_label, mode, line) => {
		mockDiscovery([]);
		const session = createSession({ "task.structured": true });
		session.outputSchemaMode = mode;
		expect((await TaskTool.create(session)).description).toContain(line);
	});
});
