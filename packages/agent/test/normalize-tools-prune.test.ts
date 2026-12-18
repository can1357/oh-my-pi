import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { normalizeTools } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentTool } from "@oh-my-pi/pi-agent-core/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { withEnv } from "./helpers/uagent2";

const toolSchema = type({
	path: type("string").describe("where to read"),
	nested: type({ inner: type("string").describe("inner value") }).describe("a nested object"),
});

function makeTool<T extends AgentTool["parameters"]>(parameters: T, extra: Partial<AgentTool<T>> = {}): AgentTool<T> {
	return {
		name: "demo",
		label: "Demo",
		description: "top-level tool description",
		parameters,
		async execute() {
			return { content: [{ type: "text", text: "ok" }] };
		},
		...extra,
	};
}

/** Read the `properties` map off a wire JSON schema with runtime narrowing. */
function wireProps(parameters: unknown): Record<string, { description?: unknown }> {
	if (!parameters || typeof parameters !== "object" || !("properties" in parameters)) {
		throw new Error("expected a wire schema with properties");
	}
	return parameters.properties as Record<string, { description?: unknown }>;
}

describe("Agent.prunesToolDescriptions", () => {
	// Context accounting reads this; owned dialects render full definitions
	// in-band, so counting pruned specs would undercount their prompt.
	it("reports pruning only when the requested model uses native tool calling", () => {
		const model = getBundledModel("google", "gemini-2.5-pro");
		let dialect: "glm" | undefined;
		const agent = new Agent({ pruneToolDescriptions: true, textToolCalls: true, dialectResolver: () => dialect });
		expect(agent.prunesToolDescriptions(model)).toBe(true);
		dialect = "glm";
		expect(agent.prunesToolDescriptions(model)).toBe(false);
		dialect = undefined;
		agent.pruneToolDescriptions = false;
		expect(agent.prunesToolDescriptions(model)).toBe(false);
	});
});

describe("normalizeTools — pruneDescriptions", () => {
	it("strips every description, the injected intent's included, while keeping the schema structure", () => {
		expect(normalizeTools([makeTool(toolSchema)], { injectIntent: false })?.[0]?.description).toBe(
			"top-level tool description",
		);
		const pruned = normalizeTools([makeTool(toolSchema)], { injectIntent: true, pruneDescriptions: true })?.[0];
		expect(pruned?.description).toBe("");
		expect(JSON.stringify(pruned?.parameters)).not.toContain("description");
		expect(Object.keys(wireProps(pruned?.parameters)).sort()).toEqual([INTENT_FIELD, "nested", "path"].sort());
	});

	it("leaves a tool-owned intent field untouched when injecting", () => {
		const tool = makeTool(
			type({ path: type("string").describe("where to read"), i: type("string").describe("the tool's own index") }),
		);
		const untouched = normalizeTools([tool], { injectIntent: false })?.[0]?.parameters;
		const injected = normalizeTools([tool], { injectIntent: true })?.[0]?.parameters;
		// Injection neither reorders the tool's `i`, replaces its description, nor adds it to `required`.
		expect(Object.keys(wireProps(injected))).toEqual(["path", INTENT_FIELD]);
		expect(wireProps(injected)[INTENT_FIELD]?.description).toBe("the tool's own index");
		expect(JSON.stringify(injected)).toBe(JSON.stringify(untouched));
	});

	it("reuses injected parameters by identity across calls so downstream schema memos hit", () => {
		const tool = makeTool(toolSchema);
		const params = (pruneDescriptions: boolean) =>
			normalizeTools([tool], { injectIntent: true, pruneDescriptions })?.[0]?.parameters;
		for (const pruneDescriptions of [false, true]) {
			expect(params(pruneDescriptions)).toBeDefined();
			expect(params(pruneDescriptions)).toBe(params(pruneDescriptions));
		}
		expect(params(false)).not.toBe(params(true));
	});

	it("describes the intent field per caller over a shared schema, PI_INTENT_DESC overriding", async () => {
		const tool = makeTool(toolSchema);
		const described = (intentDescription: string) =>
			wireProps(normalizeTools([tool], { injectIntent: true, intentDescription })?.[0]?.parameters)[INTENT_FIELD]
				?.description;
		// Agents in one process share tool schemas: each must get its own description, not the first one memoized.
		await withEnv("PI_INTENT_DESC", undefined, () => {
			expect(described("what you want from the output")).toBe("what you want from the output");
			expect(described("Reading settings")).toBe("Reading settings");
		});
		await withEnv("PI_INTENT_DESC", "from env", () => {
			expect(described("what you want from the output")).toBe("from env");
		});
	});
});

describe("normalizeTools — omit-intent tools", () => {
	it.each([
		["intent is a function", { intent: () => "resolving" }, true],
		["intent is the literal 'omit'", { intent: "omit" as const }, true],
		["intent injection is disabled globally", {}, false],
	])("wire-encodes parameters without the intent field when %s", (_case, extra, injectIntent) => {
		const params = normalizeTools([makeTool(toolSchema, extra)], { injectIntent })?.[0]?.parameters;
		expect(params).toMatchObject({ type: "object" });
		expect(Object.keys(wireProps(params)).sort()).toEqual(["nested", "path"]);
	});
});

describe("normalizeTools — union-shaped schemas", () => {
	it("injects the intent field into each anyOf branch, never as a root sibling", () => {
		const unionSchema = type({ action: type("'open'").describe("operation"), "name?": "string" }).or(
			type({ action: type("'run'").describe("operation"), code: "string" }),
		);
		const params = normalizeTools([makeTool(unionSchema)], { injectIntent: true })?.[0]?.parameters as {
			anyOf?: Array<{ properties?: Record<string, unknown>; required?: string[] }>;
			properties?: unknown;
			required?: unknown;
		};
		const branches = params.anyOf ?? [];
		expect(branches.length).toBeGreaterThan(0);
		for (const branch of branches) {
			expect(branch.properties?.[INTENT_FIELD]).toBeDefined();
			expect(branch.required ?? []).toContain(INTENT_FIELD);
		}
		// Root sibling `properties`/`required` would collide with each closed branch's
		// `additionalProperties: false` and leave no satisfiable input.
		expect(params.properties).toBeUndefined();
		expect(params.required).toBeUndefined();
	});
});

describe("normalizeTools — instance state", () => {
	// Transports that serialize the context whole (pi-native, proxy) shipped each
	// tool's `session` with every request: megabytes per call.
	it("emits only Tool fields from a class-based tool", () => {
		class SessionTool implements AgentTool<typeof toolSchema> {
			readonly name = "demo";
			readonly label = "Demo";
			readonly description = "reads things";
			readonly parameters = toolSchema;
			readonly strict = true;
			readonly customWireName = "demo_wire";
			constructor(readonly session: { transcript: string }) {}
			async execute() {
				return { content: [{ type: "text" as const, text: "ok" }] };
			}
		}
		const [out] =
			normalizeTools([new SessionTool({ transcript: "x".repeat(10_000) })], { injectIntent: false }) ?? [];
		const wire = JSON.parse(JSON.stringify(out));
		expect(Object.keys(wire).sort()).toEqual(["customWireName", "description", "name", "parameters", "strict"]);
		expect(wire).toMatchObject({ name: "demo", strict: true, customWireName: "demo_wire" });
	});
});
