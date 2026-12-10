import { describe, expect, it } from "bun:test";
import type { Tool } from "@oh-my-pi/pi-ai/types";
import { capturePayload, completionsModel, userContext, type WirePayload } from "./helpers/tai8";

const model = completionsModel({
	id: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
	provider: "coreweave",
	baseUrl: "https://api.inference.wandb.ai/v1",
});

function toolProperties(payload: WirePayload): Record<string, unknown> {
	const parameters = payload.tools?.[0]?.function.parameters;
	if (!parameters) throw new Error("tool parameters missing from payload");
	return parameters.properties as Record<string, unknown>;
}

describe("CoreWeave type-array schema integrity", () => {
	it("keeps anyOf when a local $ref targets one of its branches", async () => {
		expect(model.compat.toolSchemaFlavor).toBe("type-array");
		const parameters = {
			type: "object",
			properties: {
				task: {
					anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
					description: "tasks",
				},
				taskItem: { $ref: "#/properties/task/anyOf/1/items" },
				plain: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
			},
		};
		const tools: Tool[] = [{ name: "todo", description: "update tasks", parameters }];

		const payload = await capturePayload(model, userContext("update tasks", { tools }));
		const properties = toolProperties(payload);

		expect(properties.task).toEqual(parameters.properties.task);
		expect(properties.taskItem).toEqual({ $ref: "#/properties/task/anyOf/1/items" });
		// A union nothing references still takes the type-array form.
		expect(properties.plain).toEqual({ type: ["string", "array"], items: { type: "string" } });
	});

	it("preserves own __proto__ and constructor property schemas while folding a sibling union", async () => {
		// `definitions` forces the draft-07 upgrade map copy; `task` forces the
		// type-array map rebuild. Both must retain the own `__proto__` property.
		const parameters = JSON.parse(`{
			"type": "object",
			"definitions": { "unused": { "type": "string" } },
			"properties": {
				"__proto__": { "type": "string" },
				"constructor": { "type": "number" },
				"task": { "anyOf": [{ "type": "string" }, { "type": "array", "items": { "type": "string" } }] }
			},
			"required": ["__proto__", "task"]
		}`) as Record<string, unknown>;
		const tools: Tool[] = [{ name: "todo", description: "update tasks", parameters }];

		const payload = await capturePayload(model, userContext("update tasks", { tools }));
		const properties = toolProperties(payload);

		expect(Object.hasOwn(properties, "__proto__")).toBe(true);
		expect(Object.getOwnPropertyDescriptor(properties, "__proto__")?.value).toEqual({ type: "string" });
		expect(Object.getPrototypeOf(properties)).toBe(Object.prototype);
		expect(Object.hasOwn(properties, "constructor")).toBe(true);
		expect(Object.getOwnPropertyDescriptor(properties, "constructor")?.value).toEqual({ type: "number" });
		expect(properties.task).toEqual({ type: ["string", "array"], items: { type: "string" } });
	});
});
