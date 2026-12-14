import { expect, test } from "bun:test";
import { type Api, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveMemoryModel } from "@oh-my-pi/pi-coding-agent/memories";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";

function mk(provider: string, id: string): Model<Api> {
	return buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: `https://${provider}.example.com`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	});
}

function resolve(models: Model<Api>[], settings: Settings, sessionModel?: Model<Api>): Promise<Model<Api> | undefined> {
	const modelRegistry = { getAll: () => models } as unknown as ModelRegistry;
	const session = { model: sessionModel, settings } as unknown as AgentSession;
	return resolveMemoryModel({ modelRegistry, session, fallbackRole: "default" });
}

const denied = mk("prov", "denied");
const allowed = mk("prov", "allowed");

test("local memory falls back to an allowed model when the configured role is denied", async () => {
	const settings = Settings.isolated({
		modelRoles: { default: "prov/denied" },
		disabledModels: ["prov/denied"],
	});

	expect(await resolve([denied, allowed], settings)).toBe(allowed);
});

test("local memory yields no model rather than dispatching to a denied session model", async () => {
	const settings = Settings.isolated({ disabledModels: ["prov/denied"] });

	expect(await resolve([denied], settings, denied)).toBeUndefined();
});
