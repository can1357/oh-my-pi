import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { type Api, Effort, type Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { useRegistryFixture } from "./helpers/t-model-3";

describe("disabledProviders takes effect live", () => {
	const fx = useRegistryFixture("pi-model-availability-live-");
	let session: AgentSession | undefined;
	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		vi.restoreAllMocks();
	});

	function startSession(disabledProviders: string[], scopedModels: Model<Api>[]) {
		const settings = Settings.isolated();
		cfgDisabledProviders.set(settings, disabledProviders);
		fx.auth.keys.setRuntime("anthropic", "test-key");
		fx.auth.keys.setRuntime("openai", "test-key");
		const modelRegistry = new ModelRegistry(fx.auth, fx.dir.join("models.yml"), {
			settings,
			cacheDbPath: ":memory:",
		});
		const agent = new Agent({
			initialState: {
				model: scopedModels[0],
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: Effort.Medium,
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			scopedModels: scopedModels.map(model => ({ model })),
		});
		return { session, settings, modelRegistry };
	}

	it("drops a provider disabled mid-session from the model list and the Ctrl+P cycle", async () => {
		const [sonnet, gpt, opus] = [
			getBundledModel("anthropic", "claude-sonnet-4-5")!,
			getBundledModel("openai", "gpt-5")!,
			getBundledModel("anthropic", "claude-opus-4-5")!,
		];
		const { session: live, settings } = startSession([], [sonnet, gpt, opus]);
		const hasOpenAI = () => live.getAvailableModels().some(model => model.provider === "openai");
		expect(hasOpenAI()).toBe(true);

		cfgDisabledProviders.set(settings, ["openai"]);

		expect(live.scopedModels.map(entry => entry.model.id)).toEqual([sonnet.id, opus.id]);
		expect(hasOpenAI()).toBe(false);
		expect((await live.cycleModel())?.model.id).toBe(opus.id);
		expect((await live.cycleModel())?.model.id).toBe(sonnet.id);
	});

	it("re-seeds implicit discovery for a provider re-enabled mid-session", async () => {
		const { settings, modelRegistry } = startSession(
			["lm-studio"],
			[getBundledModel("anthropic", "claude-sonnet-4-5")!],
		);
		expect(modelRegistry.getDiscoverableProviders()).not.toContain("lm-studio");
		// Only a catalog rebuild re-seeds implicit discovery; await the one the session's
		// settings listener starts (the rebuild is async and exposes no other signal).
		const reapply = vi.spyOn(modelRegistry, "reapplyModelPolicies");

		cfgDisabledProviders.set(settings, []);
		await Promise.resolve();
		await reapply.mock.results[0]?.value;

		expect(modelRegistry.getDiscoverableProviders()).toContain("lm-studio");
	});
});
