import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { isArkSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { applyToolProxy } from "../../src/extensibility/tool-proxy";

class DemoTool {
	name = "demo";
	description = "demo tool";
	parameters = type({ a: "string" });
	async execute(): Promise<string> {
		return this.name;
	}
}

function proxy(tool: object): Record<string, unknown> {
	const wrapper: Record<string, unknown> = {};
	applyToolProxy(tool, wrapper);
	return wrapper;
}

describe("applyToolProxy", () => {
	it("passes data properties and schema callables through unbound, and binds prototype methods", async () => {
		// Regression: binding omptype schemas stripped their own toJsonSchema/assert properties,
		// so isArkSchema failed and JSON.stringify(schema) was undefined (status-line tokenizer crash).
		const inner = new DemoTool();
		const wrapper = proxy(inner);
		expect(wrapper.name).toBe("demo");
		expect(wrapper.parameters).toBe(inner.parameters);
		expect(isArkSchema(wrapper.parameters)).toBe(true);
		// `this` resolves to the inner tool even when called off the wrapper.
		await expect((wrapper.execute as () => Promise<string>).call({ name: "WRONG" })).resolves.toBe("demo");
	});

	// Regression: an extension's own arktype yields schemas that DO have Function.prototype.bind;
	// binding returned a bare function, crashing the tokenizer of every read-only subagent.
	it("preserves bind-capable schema callables from external arktype copies", () => {
		const schema = Object.assign((value: unknown) => value, {
			toJsonSchema: () => ({ type: "object" }),
			assert: (value: unknown) => value,
		});
		const wrapper = proxy({ name: "ext", description: "ext tool", parameters: schema });
		expect(wrapper.parameters).toBe(schema);
		expect(isArkSchema(wrapper.parameters)).toBe(true);
	});
});
