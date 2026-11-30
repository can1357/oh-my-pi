import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { TaskTool, taskSchema } from "@oh-my-pi/pi-coding-agent/task";
import { getTaskSchema } from "@oh-my-pi/pi-coding-agent/task/types";
import { oneLineLabel } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { mockDiscovery, taskSession } from "../helpers/Ucodingagen10";

// Contract: the task tool's wire shape is flat `{ name?, agent?, task, isolated? }`
// (batch: `{ context, tasks[] }` of the same items). `agent` defaults to the
// schema's spawn-policy default, and unknown keys sent by stale callers (`role`,
// `description`) are stripped by the schema's `+: "delete"` — never rejected. `model`
// is declared only while a caller may send it; an undeclared one on a batch item is
// kept so preflight refuses it instead of the child silently running on its own model.

describe("oneLineLabel", () => {
	it("collapses control and zero-width characters that \\s alone misses", () => {
		// U+0085 (NEL) and U+200B (zero-width space) are NOT matched by \s, so a
		// bare replace(/\s+/) would leak them into a prompt/roster field.
		const out = oneLineLabel("Auth\u0085flow\u200breviewer");
		expect(out).toBe("Auth flow reviewer");
		expect(out).not.toMatch(/[\p{Cc}\p{Cf}]/u);
	});

	it("respects a minimal cap without a negative-slice blowup", () => {
		expect(oneLineLabel("abcdef", 1)).toBe("…");
		expect(oneLineLabel("abcdef", 0)).toBe("…");
	});

	it("truncates on a code-point boundary without splitting a surrogate pair", () => {
		// The cut would land mid-emoji at the default cap; the result must stay
		// well-formed (a lone surrogate makes encodeURIComponent throw).
		const out = oneLineLabel(`${"a".repeat(78)}😀tail`);
		expect(out.endsWith("…")).toBe(true);
		expect(() => encodeURIComponent(out)).not.toThrow();
	});
});

/** Narrow a parsed batch payload to its items; fails the test on any other shape. */
function parsedItems(parsed: unknown): Array<Record<string, unknown>> {
	if (parsed instanceof type.errors) throw new Error(`schema rejected input: ${parsed.summary}`);
	if (parsed && typeof parsed === "object" && "tasks" in parsed && Array.isArray(parsed.tasks)) {
		return parsed.tasks;
	}
	throw new Error("expected a batch parse result with tasks[]");
}

describe("task wire schema", () => {
	it("defaults the flat agent while preserving allowed fields and stripping stale keys", () => {
		const payload = { name: "AuthLoader", task: "map auth", solutionSpace: "c" };
		const stale = { role: "specialist", description: "stale label" };
		expect(taskSchema({ ...payload, ...stale })).toEqual({ ...payload, agent: "task" });
		expect(taskSchema({ ...payload, ...stale, agent: "scout" })).toEqual({ ...payload, agent: "scout" });
	});

	// Wherever `model` is declared it takes both forms. With `model` declared as `string` alone, the
	// schema rewrote an array to its JSON text, so a `model: []` a caller filled with nothing reached
	// dispatch as the string `"[]"` — a selector the caller never wrote — and the speculative
	// launcher, which plans from the raw arguments, saw the array instead. The schema accepts the
	// shape; `invalidModelSelectorReason` is what refuses a populated one, with the exact selector
	// form to send instead.
	it("accepts model arrays for the per-call model field, leaving the refusal to preflight", () => {
		const schema = getTaskSchema({
			isolationEnabled: false,
			batchEnabled: false,
			effortEnabled: true,
			perCallModel: true,
		});
		const populated = schema({ task: "x", solutionSpace: "c", model: ["openai/gpt-5.4"] });
		expect(populated instanceof type.errors).toBe(false);
		expect((populated as { model?: unknown }).model).toEqual(["openai/gpt-5.4"]);
		// The empty form survives as an array too, which is what lets dispatch see it as naming nothing.
		const empty = schema({ task: "x", solutionSpace: "c", model: [] });
		expect(empty instanceof type.errors).toBe(false);
		expect((empty as { model?: unknown }).model).toEqual([]);
	});

	it.each([
		["fast path", { isolationEnabled: false, batchEnabled: true }],
		["isolated fast path", { isolationEnabled: true, batchEnabled: true }],
		["custom default agent", { isolationEnabled: false, batchEnabled: true, defaultAgent: "scout" }],
		["isolated custom default agent", { isolationEnabled: true, batchEnabled: true, defaultAgent: "scout" }],
	] as const)("deletes stale keys from batch items but keeps model (%s)", (_path, options) => {
		const batch = getTaskSchema(options);
		const task = { name: "DbMigrator", task: "x", solutionSpace: "c", model: "p/m" };
		const items = parsedItems(
			batch({
				context: "ctx",
				tasks: [
					{ ...task, role: "stale" },
					{ agent: "reviewer", task: "y", solutionSpace: "c" },
				],
			}),
		);
		expect(items).toEqual([
			{ ...task, agent: "defaultAgent" in options ? options.defaultAgent : "task" },
			{ agent: "reviewer", task: "y", solutionSpace: "c" },
		]);
	});

	it("rejects a batch-level specialist instead of silently spawning the default agent", () => {
		for (const options of [
			{ isolationEnabled: false, batchEnabled: true },
			{ isolationEnabled: true, batchEnabled: true, defaultAgent: "scout", effortEnabled: true },
		]) {
			const schema = getTaskSchema(options);
			const parsed = schema({
				context: "Inspect changes",
				agent: "custom-auditor",
				tasks: [{ task: "Inspect the patch", solutionSpace: "one inspection" }],
			});
			expect(parsed instanceof type.errors).toBe(true);
			if (parsed instanceof type.errors) expect(parsed.summary).toContain("tasks[].agent");
			const corrected = parsedItems(
				schema({
					context: "Inspect changes",
					tasks: [{ agent: "custom-auditor", task: "Inspect the patch", solutionSpace: "one inspection" }],
				}),
			);
			expect(corrected[0]?.agent).toBe("custom-auditor");
		}
	});
});

// Contract: `agent` and `name` shape the spawned subagent's identity and the
// task text is the work being authorized, so an approval-gated session must
// surface them before the user authorizes the spawn.
describe("task approval details surface the dispatch", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function makeTool(spawns = "*") {
		mockDiscovery([]);
		return TaskTool.create(
			taskSession(
				{ "task.isolation.enabled": false, "task.batch": true },
				{
					getSessionSpawns: () => spawns,
				},
			),
		);
	}

	it("surfaces agent, name, task, and per-call model for a flat spawn", async () => {
		const tool = await makeTool();
		const lines = tool.formatApprovalDetails({
			agent: "reviewer",
			name: "ReviewAuth",
			task: "audit the auth module",
			model: "mock/target:high",
		});
		expect(lines).toContain("Agent: reviewer");
		expect(lines).toContain("Name: ReviewAuth");
		expect(lines).toContain("Task:\naudit the auth module");
		expect(lines).toContain("Model: mock/target:high");
	});

	it("shows every per-call model in a batch", async () => {
		const tool = await makeTool();
		const lines = tool.formatApprovalDetails({
			context: "review the patch",
			tasks: [
				{ task: "review auth", model: "mock/target:high" },
				{ task: "map the files" },
				{ task: "review storage", model: "mock/other" },
			],
		});
		expect(lines).toContain("Task 1 model: mock/target:high");
		expect(lines).toContain("Task 3 model: mock/other");
	});

	it("summarizes a homogeneous batch whose agents use the session default", async () => {
		const tool = await makeTool("scout,reviewer");
		const lines = tool.formatApprovalDetails({
			context: "shared background",
			tasks: [
				{
					name: "DbMigrator",
					task: "migrate the schema",
				},
				{ task: "second item" },
			],
		});
		expect(lines).toContain("Context:\nshared background");
		expect(lines).toContain("Batch agents: scout ×2");
		expect(lines).toContain("Name: DbMigrator");
		expect(lines).toContain("Agent: scout");
		expect(lines).toContain("Task:\nmigrate the schema");
		expect(lines).toContain("+1 more task");
	});

	it("summarizes mixed effective agents and safely renders partial batch items", async () => {
		const tool = await makeTool("scout,reviewer");
		const lines = tool.formatApprovalDetails({
			tasks: [
				{ name: "DefaultScout", task: "map the flow" },
				{ agent: " reviewer ", task: "review it" },
			],
		});
		expect(lines).toContain("Batch agents: scout ×1, reviewer ×1");
		expect(lines).toContain("Name: DefaultScout");
		expect(lines).toContain("Agent: scout");
		expect(lines.join("\n")).not.toContain("undefined");

		expect(tool.formatApprovalDetails({ tasks: [undefined, { agent: "reviewer" }] }).join("\n")).not.toContain(
			"undefined",
		);
	});
});
