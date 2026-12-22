import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Api, Model, ModelSpec, ProviderSessionState, ServiceTierByFamily } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { supportedModelSpeeds } from "@oh-my-pi/pi-coding-agent/config/service-tier";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { serviceTierForModel } from "@oh-my-pi/pi-coding-agent/session/model-controls";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { TempDir } from "@oh-my-pi/pi-utils";
import { withOfficialAnthropicEndpoint } from "./helpers/anthropic-endpoint";

withOfficialAnthropicEndpoint();

describe("/fast targets the current model's service-tier family", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		tempDir = TempDir.createSync("pi-fast-mode-scope-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	function bundled(provider: "anthropic" | "openai", modelId: string): Model<Api> {
		const model = getBundledModel(provider, modelId);
		if (!model) {
			throw new Error(`Expected bundled test model ${provider}/${modelId} to exist`);
		}
		return model;
	}

	function createSession(
		model: Model<Api>,
		settings = Settings.isolated(),
		serviceTierByFamily?: ServiceTierByFamily,
	): AgentSession {
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		});
		authStorage.keys.setRuntime(model.provider, "token");
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			serviceTierByFamily,
			modelRegistry,
		});
		session.subscribe(() => {});
		return session;
	}

	const claude = bundled("anthropic", "claude-sonnet-4-5");
	const gpt = bundled("openai", "gpt-5.2");
	const free = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	function tierModel(
		spec: Pick<ModelSpec<Api>, "id" | "api" | "provider" | "baseUrl"> &
			Pick<ModelSpec<Api>, "requestModelId" | "priorityLane" | "serviceTiers" | "compat">,
	) {
		return buildModel({
			name: spec.id,
			input: ["text"],
			cost: free,
			reasoning: true,
			contextWindow: 128_000,
			maxTokens: 64_000,
			...spec,
		});
	}
	const fireworks = tierModel({
		id: "gpt-oss-120b",
		api: "openai-completions",
		provider: "fireworks",
		baseUrl: "https://api.fireworks.ai/inference/v1",
	});
	const relay = tierModel({
		id: "o4-mini",
		api: "openai-responses",
		provider: "custom-relay",
		baseUrl: "https://relay.example/v1",
	});

	it.each([
		{ model: claude, family: "anthropic" },
		{ model: gpt, family: "openai" },
		{ model: relay, family: "openai" },
	])("toggles priority for $model.provider in the $family family", ({ model, family }) => {
		const live = createSession(model);
		expect(live.toggleFastMode()).toBe(true);
		expect(live.serviceTierByFamily).toEqual({ [family]: "priority" });
		expect(live.isFastModeEnabled()).toBe(true);
		expect(live.isFastModeActive()).toBe(true);
		expect(live.toggleFastMode()).toBe(false);
		expect(live.serviceTierByFamily).toEqual({});
	});

	it("keeps Anthropic priority enabled while an exact-model provider fallback makes it inactive", () => {
		const model = claude;
		const session = createSession(model);
		session.setFastMode(true);
		const state = {
			strictToolsDisabled: false,
			fastModeDisabled: true,
			replayUnsignedThinkingDisabled: false,
			close: () => {},
		} as ProviderSessionState & { fastModeDisabled: boolean };
		session.providerSessionState.set(`anthropic-messages:${model.baseUrl}\u0000${model.id}`, state);

		expect(session.isFastModeEnabled()).toBe(true);
		expect(session.isFastModeActive()).toBe(false);

		session.setFastMode(true);
		expect(session.isFastModeEnabled()).toBe(true);
		expect(session.isFastModeActive()).toBe(true);
		expect(state.fastModeDisabled).toBe(false);
	});

	it("leaves Fireworks models on the dedicated Fireworks tier control", async () => {
		const session = createSession(fireworks);
		expect(session.setFastMode(true)).toBe(false);
		expect(session.serviceTierByFamily).toEqual({});
		expect(session.isFastModeEnabled()).toBe(false);
		expect(session.isFastModeActive()).toBe(false);
	});

	const devinModel = (priorityLane?: { id: string; routes: Record<string, string> }) =>
		tierModel({
			id: "claude-opus-5",
			api: "devin-agent",
			provider: "devin",
			baseUrl: "https://server.codeium.com",
			requestModelId: "claude-opus-5-medium",
			priorityLane: priorityLane && { ...priorityLane, cost: free },
		});

	it("enables Devin's fast lanes on a Devin model that has one, and refuses without one", async () => {
		const laned = createSession(
			devinModel({ id: "claude-opus-5-fast", routes: { "claude-opus-5-medium": "claude-opus-5-medium-fast" } }),
		);
		expect(laned.setFastMode(true)).toBe(true);
		expect(laned.serviceTierByFamily).toEqual({ devin: "priority" });
		expect(laned.isFastModeActive()).toBe(true);
		await laned.dispose();

		const plain = createSession(devinModel());
		expect(plain.setFastMode(true)).toBe(false);
		expect(plain.serviceTierByFamily).toEqual({});
		expect(plain.isFastModeActive()).toBe(false);
	});

	const codexModel = (serviceTiers: string[], id = "gpt-6.1-sol") =>
		tierModel({
			id,
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			serviceTiers,
		});

	it("falls back to Fast on a Codex model that advertises priority but not Ultrafast", () => {
		const session = createSession(codexModel(["priority"]));
		expect(session.setUltrafastMode(true)).toBe(true);
		expect(session.serviceTierByFamily).toEqual({ openai: "ultrafast" });
		expect(session.isUltrafastModeEnabled()).toBe(true);
		const model = session.model;
		expect(model && session.effectiveServiceTier(model)).toBe("priority");
		expect(session.isFastModeActive()).toBe(true);
	});

	it("starts on Fast when the configured tier is Ultrafast but the model only offers Fast", () => {
		// What the CLI seeds from `cfgTiers` for `tier.openai: ultrafast`.
		const session = createSession(
			codexModel(["priority"], "gpt-6.3-astra"),
			Settings.isolated({ "tier.openai": "ultrafast" }),
			{ openai: "ultrafast" },
		);
		expect(session.isFastModeEnabled()).toBe(true);
		expect(session.isFastModeActive()).toBe(true);
		const model = session.model;
		expect(model && session.effectiveServiceTier(model)).toBe("priority");
	});

	it("refuses /fast on a Codex model whose discovered tiers omit priority", async () => {
		const session = createSession(codexModel(["ultrafast"]));
		expect(session.setFastMode(true)).toBe(false);
		expect(session.serviceTierByFamily).toEqual({});
		expect(session.isFastModeActive()).toBe(false);
	});

	it("lets Fast chosen on another OpenAI model be turned off on a Codex model that cannot turn it on", () => {
		const session = createSession(codexModel(["ultrafast"]), Settings.isolated(), { openai: "priority" });
		expect(session.isFastModeSupported()).toBe(false);
		expect(session.isFastModeEnabled()).toBe(true);
		expect(session.setFastMode(false)).toBe(true);
		expect(session.isFastModeEnabled()).toBe(false);
		expect(session.setFastMode(true)).toBe(false);
	});

	it("refuses Fast on an Anthropic-compatible host that does not realize priority", () => {
		const proxied = tierModel({
			id: "claude-sonnet-4-5",
			api: "anthropic-messages",
			provider: "claude-proxy",
			baseUrl: "https://claude-proxy.example/v1",
		});
		const session = createSession(proxied);
		expect(session.isFastModeSupported()).toBe(false);
		expect(session.setFastMode(true)).toBe(false);
		expect(session.serviceTierByFamily).toEqual({});
	});

	it("keeps Fast on an Anthropic-compatible host whose compat marks it first-party", () => {
		const aliased = tierModel({
			id: "claude-sonnet-4-5",
			api: "anthropic-messages",
			provider: "anthropic-alias",
			baseUrl: "https://api.anthropic.com",
			compat: { firstPartyProvider: true },
		});
		expect(supportedModelSpeeds(aliased)).toContain("fast");
		const session = createSession(aliased);
		expect(session.isFastModeSupported()).toBe(true);
		expect(session.setModelSpeed("fast")).toBe(true);
		expect(session.serviceTierByFamily).toEqual({ anthropic: "priority" });
		expect(session.isFastModeActive()).toBe(true);

		// The alias shares the direct provider's fallback latch once the endpoint rejects Fast.
		const latch = { strictToolsDisabled: false, fastModeDisabled: true, close: () => {} };
		session.providerSessionState.set(`anthropic-messages:${aliased.baseUrl}\u0000${aliased.id}`, latch);
		expect(session.isFastModeActive()).toBe(false);
	});

	it("refuses Fast on a model whose compat sends it on every request", () => {
		const forced = tierModel({
			id: "claude-sonnet-4-5",
			api: "anthropic-messages",
			provider: "claude-proxy",
			baseUrl: "https://claude-proxy.example/v1",
			compat: { fastMode: true },
		});
		const session = createSession(forced);
		expect(supportedModelSpeeds(forced)).not.toContain("fast");
		expect(session.isFastModeSupported()).toBe(false);
		expect(session.setFastMode(true)).toBe(false);
		expect(session.serviceTierByFamily).toEqual({});

		// Fast still reaches every request, so turning it off reports it active until the endpoint rejects it.
		expect(session.isFastModeActive()).toBe(true);
		expect(session.setFastMode(false)).toBe(true);
		expect(session.isFastModeActive()).toBe(true);
		const latch = { strictToolsDisabled: false, fastModeDisabled: true, close: () => {} };
		session.providerSessionState.set(`anthropic-messages:https://claude-proxy.example\u0000${forced.id}`, latch);
		expect(session.isFastModeActive()).toBe(false);
	});

	it("keeps /fast on a Codex model whose discovered tier list is empty", async () => {
		const session = createSession(codexModel([]));
		expect(session.setFastMode(true)).toBe(true);
		expect(session.serviceTierByFamily).toEqual({ openai: "priority" });
		expect(session.isFastModeActive()).toBe(true);
		// An empty list is "not reported": Ultrafast is never sent, so the selection degrades to Fast.
		expect(session.setUltrafastMode(true)).toBe(true);
		expect(session.serviceTierByFamily).toEqual({ openai: "ultrafast" });
	});

	it("clears Ultrafast when the session API disables fast service", async () => {
		const session = createSession(codexModel(["priority", "ultrafast"]));
		expect(session.setUltrafastMode(true)).toBe(true);
		expect(session.serviceTierByFamily).toEqual({ openai: "ultrafast" });
		expect(session.isUltrafastModeEnabled()).toBe(true);
		expect(session.isFastModeEnabled()).toBe(true);
		expect(session.isFastModeActive()).toBe(true);
		session.setFastMode(false);
		expect(session.serviceTierByFamily).toEqual({});
		expect(session.isFastModeActive()).toBe(false);
	});
	async function runCommand(session: AgentSession, text: string) {
		const outputs: string[] = [];
		const result = await executeAcpBuiltinSlashCommand(text, {
			session,
			sessionManager: session.sessionManager,
			settings: session.settings,
			cwd: session.sessionManager.getCwd(),
			output: message => {
				outputs.push(message);
			},
			refreshCommands: () => {},
			reloadPlugins: async () => {},
		});
		return { result, outputs };
	}

	it("rejects /fast on a model with no service-tier control", async () => {
		const session = createSession(fireworks);
		const { result } = await runCommand(session, "/fast");
		expect(result).toMatchObject({ failed: true });
		expect(session.serviceTierByFamily).toEqual({});
	});

	it.each([
		["anthropic/claude-opus-5-5", "anthropic-messages"],
		["openai/gpt-6.2-sol", "openai-responses"],
	] as const)("refuses Ultrafast without disturbing Fast on pass %s", async (id, api) => {
		const model = tierModel({
			id,
			api,
			provider: "stencil",
			baseUrl: "https://pass.test",
			serviceTiers: ["priority"],
		});
		const live = createSession(model);
		expect(supportedModelSpeeds(model)).toEqual(["fast", "std"]);
		expect(live.setFastMode(true)).toBe(true);
		expect((await runCommand(live, "/ultrafast on")).result).toMatchObject({ failed: true });
		expect(live.setModelSpeed("ultrafast")).toBe(false);
		expect(live.effectiveServiceTier(model)).toBe("priority");
		expect(live.isFastModeActive()).toBe(true);
		expect(live.setFastMode(false)).toBe(true);
		expect(live.effectiveServiceTier(model)).toBeUndefined();
	});

	it("does not display or downgrade inherited Ultrafast on a Fast-only pass model", async () => {
		const model = tierModel({
			id: "openai/gpt-6.2-sol",
			api: "openai-responses",
			provider: "stencil",
			baseUrl: "https://pass.test",
			serviceTiers: ["priority"],
		});
		const live = createSession(model, Settings.isolated(), { openai: "ultrafast" });
		expect(live.isFastModeEnabled()).toBe(false);
		expect(live.isUltrafastModeEnabled()).toBe(false);
		expect(live.isFastModeActive()).toBe(false);
		expect(live.effectiveServiceTier(model)).toBeUndefined();
		expect(live.effectiveServiceTier({ ...model, serviceTiers: ["ultrafast"] })).toBe("ultrafast");
		await runCommand(live, "/ultrafast off");
		expect(live.serviceTierByFamily).toEqual({});
	});

	it("drops /ultrafast to Fast on priority-only Astra instead of leaving the session untiered", async () => {
		const session = createSession(codexModel(["priority"], "gpt-6.3-astra"));
		const { result, outputs } = await runCommand(session, "/ultrafast");
		expect(result).not.toMatchObject({ failed: true });
		expect(outputs[0]).toContain("fell back to Fast");
		// The family keeps the stronger selection; the request carries the Fast fallback.
		expect(session.serviceTierByFamily).toEqual({ openai: "ultrafast" });
		expect(session.isFastModeActive()).toBe(true);
		const model = session.model;
		expect(model && session.effectiveServiceTier(model)).toBe("priority");

		const legacy = await runCommand(session, "/fast ultra");
		expect(legacy.result).not.toMatchObject({ failed: true });
		expect(legacy.outputs[0]).toContain("fell back to Fast");
		expect(session.serviceTierByFamily).toEqual({ openai: "ultrafast" });
	});

	it("suggests /fast for /ultrafast on a family that only has Fast", async () => {
		const session = createSession(claude);
		const { result, outputs } = await runCommand(session, "/ultrafast");
		expect(result).toMatchObject({ failed: true });
		expect(outputs[0]).toContain("claude-sonnet-4-5");
		expect(outputs[0]).toContain("/fast on");
		expect(session.serviceTierByFamily).toEqual({});
	});

	it("switches between distinct Fast and Ultrafast tiers and toggles each off", async () => {
		const session = createSession(codexModel(["priority", "ultrafast"]));
		await runCommand(session, "/fast");
		expect(session.serviceTierByFamily).toEqual({ openai: "priority" });
		const ultra = await runCommand(session, "/ultrafast");
		expect(ultra.outputs[0]).toMatch(/Ultrafast.*enabled/);
		expect(session.serviceTierByFamily).toEqual({ openai: "ultrafast" });
		const { outputs } = await runCommand(session, "/session info");
		expect(outputs[0]).toContain("Fast tier: Ultrafast");
		await runCommand(session, "/fast");
		expect(session.serviceTierByFamily).toEqual({ openai: "priority" });
		await runCommand(session, "/fast");
		expect(session.serviceTierByFamily).toEqual({});
		await runCommand(session, "/ultrafast");
		await runCommand(session, "/ultrafast");
		expect(session.serviceTierByFamily).toEqual({});
	});

	it("keeps explicit tier controls idempotent without clearing the other tier", async () => {
		const live = createSession(codexModel(["priority", "ultrafast"]));
		for (const [command, tier] of [
			["/fast on", "priority"],
			["/ultrafast off", "priority"],
			["/fast ultra", "ultrafast"],
			["/fast off", undefined],
			["/ultrafast on", "ultrafast"],
			["/ultrafast off", undefined],
		] as const) {
			for (let repeat = 0; repeat < 2; repeat++) {
				await runCommand(live, command);
				expect(live.serviceTierByFamily).toEqual(tier ? { openai: tier } : {});
			}
		}
	});

	it("applies providers.fireworksTier=priority only to Fireworks Nexus models advertising a priority lane", () => {
		const prioritySettings = Settings.isolated({ providers: { fireworksTier: "priority" } });
		const standardSettings = Settings.isolated({ providers: { fireworksTier: "standard" } });
		const nexusStandard = tierModel({
			id: "kimi-k3.1-pro",
			api: "openai-completions",
			provider: "fireworks-nexus",
			baseUrl: "https://api.fireworks.ai/inference/v1",
			serviceTiers: ["priority"],
		});
		const nexusUltrafast = tierModel({
			id: "kimi-k3.1-pro-ultrafast",
			api: "openai-completions",
			provider: "fireworks-nexus",
			baseUrl: "https://api.fireworks.ai/inference/v1",
		});
		const nexusAuto = tierModel({
			id: "auto",
			api: "openai-completions",
			provider: "fireworks-nexus",
			baseUrl: "https://api.fireworks.ai/inference/v1",
		});

		expect(serviceTierForModel(prioritySettings, nexusStandard, {})).toBe("priority");
		expect(serviceTierForModel(standardSettings, nexusStandard, {})).toBeUndefined();
		expect(serviceTierForModel(prioritySettings, nexusUltrafast, {})).toBeUndefined();
		expect(serviceTierForModel(prioritySettings, nexusAuto, {})).toBeUndefined();
	});
});
