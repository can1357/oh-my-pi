import { expect, test } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createExtensionModelQuery } from "../../src/extensibility/extensions/model-api";

const model = (id: string, provider: string): Model<Api> =>
	buildModel({
		id,
		name: id,
		api: "anthropic-messages",
		provider,
		baseUrl: "https://example.test",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 8192,
	});

const claude = model("claude-opus-4-8", "anthropic");
const gpt = model("gpt-5.4", "openai");
// Only `getAvailable` is touched by the facade and the core resolver.
const registry = { getAvailable: () => [claude, gpt] } as unknown as ModelRegistry;

test("current() reflects the live session model, read lazily", () => {
	let active: Model<Api> | undefined = claude;
	const q = createExtensionModelQuery(registry, undefined, () => active);
	expect(q.current()).toBe(claude);
	active = gpt;
	expect(q.current()).toBe(gpt);
});

test("resolve() matches model strings and role aliases through the core resolver", () => {
	const q = createExtensionModelQuery(registry, undefined, () => undefined);
	expect(q.resolve("anthropic/claude-opus-4-8")).toBe(claude);
	expect(q.resolve("gpt-5.4")).toBe(gpt);
	expect(q.resolve("definitely-not-a-model")).toBeUndefined();
	const settings = Settings.isolated({ modelRoles: { slow: "anthropic/claude-opus-4-8" } });
	expect(createExtensionModelQuery(registry, settings, () => undefined).resolve("@slow")).toBe(claude);
});

test("family() groups a vendor's point releases and separates vendors", () => {
	const q = createExtensionModelQuery(registry, undefined, () => undefined);
	expect(q.family(claude)).toBe(q.family(model("claude-opus-4-7", "anthropic")));
	expect(q.family(claude)).not.toBe(q.family(gpt));
});
