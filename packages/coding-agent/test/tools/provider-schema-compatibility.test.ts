import { describe, expect, it } from "bun:test";
import {
	adaptSchemaForStrict,
	normalizeSchemaForGoogle,
	type SchemaCompatibilityProvider,
	type SchemaCompatibilityResult,
	toolWireSchema,
	validateSchemaCompatibility,
	validateStrictSchemaEnforcement,
} from "@oh-my-pi/pi-ai/utils/schema";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createTools, HIDDEN_TOOLS, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createVibeTools } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import { toolSession } from "../helpers/ucodingagen7";

interface ToolSchemaEntry {
	name: string;
	schema: Record<string, unknown>;
}

const testSettings = Settings.isolated({ "tools.commands": false });

function createTestSession(): ToolSession {
	return toolSession("/tmp/test", {
		hasUI: true,
		getSessionSpawns: () => "*",
		settings: testSettings,
	});
}

function asSchemaObject(value: unknown): Record<string, unknown> | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	return value as Record<string, unknown>;
}
const builtinToolsPromise = createTools(createTestSession());
const toolSchemasPromise: Promise<ToolSchemaEntry[]> = (async () => {
	const session = createTestSession();
	const byToolName = new Map<string, Record<string, unknown>>();

	for (const tool of await builtinToolsPromise) {
		const schema = toolWireSchema(tool);
		if (asSchemaObject(schema)) {
			byToolName.set(tool.name, schema);
		}
	}

	for (const name in HIDDEN_TOOLS) {
		const tool = await HIDDEN_TOOLS[name as keyof typeof HIDDEN_TOOLS](session);
		if (!tool) {
			continue;
		}
		const schema = toolWireSchema(tool);
		if (asSchemaObject(schema)) {
			byToolName.set(name, schema);
		}
	}

	for (const tool of createVibeTools(session)) {
		const schema = toolWireSchema(tool);
		if (asSchemaObject(schema)) {
			byToolName.set(tool.name, schema);
		}
	}

	return [...byToolName.entries()]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([name, schema]) => ({ name, schema }));
})();

function formatCompatibilityIssues(
	toolName: string,
	provider: SchemaCompatibilityProvider,
	result: SchemaCompatibilityResult,
): string {
	if (result.compatible) {
		return "";
	}
	const details = result.violations
		.map(violation => `  - ${violation.rule} at ${violation.path}: ${violation.message}`)
		.join("\n");
	return `${toolName} (${provider}):\n${details}`;
}

describe("builtin tool schemas provider compatibility", () => {
	it("keeps todo strict and marks task non-strict for free-form output schemas", async () => {
		const tools = await builtinToolsPromise;
		const task = tools.find(tool => tool.name === "task");
		const todo = tools.find(tool => tool.name === "todo");
		expect(task).toBeDefined();
		expect(todo).toBeDefined();
		if (!task || !todo) {
			return;
		}

		expect(task.strict).toBe(false);
		expect(adaptSchemaForStrict(toolWireSchema(task), task.strict !== false).strict).toBe(false);
		expect(adaptSchemaForStrict(toolWireSchema(todo), todo.strict !== false).strict).toBe(true);
	});

	it("keeps all builtin and hidden tool schemas valid after provider enforcement", async () => {
		const toolSchemas = await toolSchemasPromise;
		const failures: string[] = [];

		for (const { name, schema } of toolSchemas) {
			const strictResult = adaptSchemaForStrict(schema, true);
			const strictCompatibility = validateStrictSchemaEnforcement(schema, strictResult);
			if (!strictCompatibility.compatible) {
				failures.push(formatCompatibilityIssues(name, "openai-strict", strictCompatibility));
			}

			try {
				const googleSchema = normalizeSchemaForGoogle(schema);
				const googleCompatibility = validateSchemaCompatibility(googleSchema, "google");
				if (!googleCompatibility.compatible) {
					failures.push(formatCompatibilityIssues(name, "google", googleCompatibility));
				}
			} catch (error) {
				failures.push(`${name} (google): normalizeSchemaForGoogle threw: ${String(error)}`);
			}
		}

		if (failures.length > 0) {
			throw new Error(`Provider compatibility failures:\n\n${failures.join("\n\n")}`);
		}

		expect(failures).toEqual([]);
	});
});
