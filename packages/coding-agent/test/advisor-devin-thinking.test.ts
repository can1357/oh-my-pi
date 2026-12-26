import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("AgentSession advisor effort (#4579)", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let anthropicModel: Model;
	let devinModel: Model;

	beforeAll(() => {
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, undefined, { settings: Settings.isolated() });
		const anthropic = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!anthropic) throw new Error("Expected bundled anthropic/claude-sonnet-4-5 to exist");
		anthropicModel = anthropic;

		// A reasoning model without effort metadata, independent of catalog changes.
		modelRegistry.registerProvider("devin-advisor-test", {
			api: "devin-agent",
			apiKey: "test-key",
			baseUrl: "https://test.example.com",
			models: [
				{
					id: "no-thinking",
					name: "Test No-Thinking",
					api: "devin-agent",
					reasoning: true,
					input: ["text"],
					supportsTools: true,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200_000,
					maxTokens: 64_000,
				},
			],
		});
		const devin = modelRegistry.find("devin-advisor-test", "no-thinking");
		if (!devin) throw new Error("Expected synthetic devin-advisor-test/no-thinking to register");
		devinModel = devin;
	});

	afterAll(() => {
		authStorage.close();
	});

	let session: AgentSession;
	let sessionManager: SessionManager;

	beforeEach(() => {
		sessionManager = SessionManager.inMemory("/tmp/advisor-devin-thinking");
		const agent = new Agent({
			initialState: {
				model: anthropicModel,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});
		const settings = Settings.isolated({ "compaction.enabled": false });
		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
		});
	});

	afterEach(async () => {
		await session.dispose();
	});

	it.each([
		["Devin without a controllable effort", false, "", undefined, false],
		["Anthropic with a medium default", true, "", Effort.Medium, false],
		["Devin with reasoning explicitly off", false, ":off", undefined, true],
	] as const)("starts the advisor with %s", (_name, anthropic, suffix, thinkingLevel, disableReasoning) => {
		const { provider, id } = anthropic ? anthropicModel : devinModel;
		session.settings.setModelRole("advisor", `${provider}/${id}${suffix}`);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		expect(session.isAdvisorActive()).toBe(true);
		expect(session.getAdvisorAgent()?.state).toMatchObject({
			model: { provider, id },
			thinkingLevel,
			disableReasoning,
		});
	});
});
