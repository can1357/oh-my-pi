import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler as eventLoop } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type {
	Api,
	AssistantMessage,
	Model,
	ModelSpec,
	ProviderSessionState,
	ServiceTier,
	ServiceTierByFamily,
	UsageReport,
} from "@oh-my-pi/pi-ai";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { supportedModelSpeeds } from "@oh-my-pi/pi-coding-agent/config/service-tier";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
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

	beforeEach(() => {
		tempDir = TempDir.createSync("pi-fast-mode-scope-");
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	function bundled(provider: "anthropic" | "openai", modelId: string): Model<Api> {
		const model = getBundledModel(provider, modelId);
		if (!model) {
			throw new Error(`Expected bundled test model ${provider}/${modelId} to exist`);
		}
		return model;
	}

	async function createSessionForModel(
		model: Model<Api>,
		settings = Settings.isolated(),
		streamFn?: Agent["streamFn"],
		agentKind?: "main" | "sub",
		usageReports?: UsageReport[],
		extensionRunner?: ExtensionRunner,
		serviceTierByFamily?: ServiceTierByFamily,
	): Promise<AgentSession> {
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn,
		});

		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime(model.provider, "token");
		for (const report of usageReports ?? []) {
			authStorage.keys.setRuntime(report.provider, "token");
			authStorage.usage.setProvider(report.provider, {
				id: report.provider,
				fetchUsage: async () => report,
			});
		}
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			serviceTierByFamily,
			modelRegistry,
			agentKind,
			extensionRunner,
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
	const aliased = tierModel({
		id: claude.id,
		api: "anthropic-messages",
		provider: "anthropic-alias",
		baseUrl: "https://api.anthropic.com",
		compat: { firstPartyProvider: true },
	});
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
	])("toggles priority for $model.provider in the $family family", async ({ model, family }) => {
		const live = await createSessionForModel(model);
		expect(live.toggleFastMode()).toBe(true);
		expect(live.serviceTierByFamily).toEqual({ [family]: "priority" });
		expect(live.isFastModeEnabled()).toBe(true);
		expect(live.isFastModeActive()).toBe(true);
		expect(live.toggleFastMode()).toBe(false);
		expect(live.serviceTierByFamily).toEqual({});
	});

	it("keeps Anthropic priority enabled while an exact-model provider fallback makes it inactive", async () => {
		const model = claude;
		const session = await createSessionForModel(model);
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
		const session = await createSessionForModel(fireworks);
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
		const laned = await createSessionForModel(
			devinModel({ id: "claude-opus-5-fast", routes: { "claude-opus-5-medium": "claude-opus-5-medium-fast" } }),
		);
		expect(laned.setFastMode(true)).toBe(true);
		expect(laned.serviceTierByFamily).toEqual({ devin: "priority" });
		expect(laned.isFastModeActive()).toBe(true);
		await laned.dispose();
		authStorage.close();

		const plain = await createSessionForModel(devinModel());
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

	it("falls back to Fast on a Codex model that advertises priority but not Ultrafast", async () => {
		const session = await createSessionForModel(codexModel(["priority"]));
		expect(session.setUltrafastMode(true)).toBe(true);
		expect(session.serviceTierByFamily).toEqual({ openai: "ultrafast" });
		expect(session.isUltrafastModeEnabled()).toBe(true);
		const model = session.model;
		expect(model && session.effectiveServiceTier(model)).toBe("priority");
		expect(session.isFastModeActive()).toBe(true);
	});

	it("starts on Fast when the configured tier is Ultrafast but the model only offers Fast", async () => {
		// What the CLI seeds from `cfgTiers` for `tier.openai: ultrafast`.
		const session = await createSessionForModel(
			codexModel(["priority"], "gpt-6.3-astra"),
			Settings.isolated({ "tier.openai": "ultrafast" }),
			undefined,
			undefined,
			undefined,
			undefined,
			{ openai: "ultrafast" },
		);
		expect(session.isFastModeEnabled()).toBe(true);
		expect(session.isFastModeActive()).toBe(true);
		const model = session.model;
		expect(model && session.effectiveServiceTier(model)).toBe("priority");
	});

	it("refuses /fast on a Codex model whose discovered tiers omit priority", async () => {
		const session = await createSessionForModel(codexModel(["ultrafast"]));
		expect(session.setFastMode(true)).toBe(false);
		expect(session.serviceTierByFamily).toEqual({});
		expect(session.isFastModeActive()).toBe(false);
	});

	it("lets Fast chosen on another OpenAI model be turned off on a Codex model that cannot turn it on", async () => {
		const session = await createSessionForModel(
			codexModel(["ultrafast"]),
			Settings.isolated(),
			undefined,
			undefined,
			undefined,
			undefined,
			{ openai: "priority" },
		);
		expect(session.isFastModeSupported()).toBe(false);
		expect(session.isFastModeEnabled()).toBe(true);
		expect(session.setFastMode(false)).toBe(true);
		expect(session.isFastModeEnabled()).toBe(false);
		expect(session.setFastMode(true)).toBe(false);
	});

	it("refuses Fast on an Anthropic-compatible host that does not realize priority", async () => {
		const proxied = tierModel({
			id: "claude-sonnet-4-5",
			api: "anthropic-messages",
			provider: "claude-proxy",
			baseUrl: "https://claude-proxy.example/v1",
		});
		const session = await createSessionForModel(proxied);
		expect(session.isFastModeSupported()).toBe(false);
		expect(session.setFastMode(true)).toBe(false);
		expect(session.serviceTierByFamily).toEqual({});
	});

	it("keeps Fast on an Anthropic-compatible host whose compat marks it first-party", async () => {
		expect(supportedModelSpeeds(aliased)).toContain("fast");
		const session = await createSessionForModel(aliased);
		expect(session.isFastModeSupported()).toBe(true);
		expect(session.setModelSpeed("fast")).toBe(true);
		expect(session.serviceTierByFamily).toEqual({ anthropic: "priority" });
		expect(session.isFastModeActive()).toBe(true);

		// The alias shares the direct provider's fallback latch once the endpoint rejects Fast.
		const latch = { strictToolsDisabled: false, fastModeDisabled: true, close: () => {} };
		session.providerSessionState.set(`anthropic-messages:${aliased.baseUrl}\u0000${aliased.id}`, latch);
		expect(session.isFastModeActive()).toBe(false);
	});

	it("refuses Fast on a model whose compat sends it on every request", async () => {
		const forced = tierModel({
			id: "claude-sonnet-4-5",
			api: "anthropic-messages",
			provider: "claude-proxy",
			baseUrl: "https://claude-proxy.example/v1",
			compat: { fastMode: true },
		});
		const session = await createSessionForModel(forced);
		expect(supportedModelSpeeds(forced)).not.toContain("fast");
		expect((await runCommand(session, "/fast")).result).toMatchObject({ failed: true });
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
		const session = await createSessionForModel(codexModel([]));
		expect(session.setFastMode(true)).toBe(true);
		expect(session.serviceTierByFamily).toEqual({ openai: "priority" });
		expect(session.isFastModeActive()).toBe(true);
		// An empty list is "not reported": Ultrafast is never sent, so the selection degrades to Fast.
		expect(session.setUltrafastMode(true)).toBe(true);
		expect(session.serviceTierByFamily).toEqual({ openai: "ultrafast" });
	});

	it("clears Ultrafast when the session API disables fast service", async () => {
		const session = await createSessionForModel(codexModel(["priority", "ultrafast"]));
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
		const session = await createSessionForModel(fireworks);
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
		const live = await createSessionForModel(model);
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
		const live = await createSessionForModel(model, Settings.isolated(), undefined, undefined, undefined, undefined, {
			openai: "ultrafast",
		});
		expect(live.isFastModeEnabled()).toBe(false);
		expect(live.isUltrafastModeEnabled()).toBe(false);
		expect(live.isFastModeActive()).toBe(false);
		expect(live.effectiveServiceTier(model)).toBeUndefined();
		expect(live.effectiveServiceTier({ ...model, serviceTiers: ["ultrafast"] })).toBe("ultrafast");
		await runCommand(live, "/ultrafast off");
		expect(live.serviceTierByFamily).toEqual({});
	});

	it("drops /ultrafast to Fast on priority-only Astra instead of leaving the session untiered", async () => {
		const session = await createSessionForModel(codexModel(["priority"], "gpt-6.3-astra"));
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
		const session = await createSessionForModel(claude);
		const { result, outputs } = await runCommand(session, "/ultrafast");
		expect(result).toMatchObject({ failed: true });
		expect(outputs[0]).toContain("claude-sonnet-4-5");
		expect(outputs[0]).toContain("/fast on");
		expect(session.serviceTierByFamily).toEqual({});
	});

	it("switches between distinct Fast and Ultrafast tiers and toggles each off", async () => {
		const session = await createSessionForModel(codexModel(["priority", "ultrafast"]));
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
		const live = await createSessionForModel(codexModel(["priority", "ultrafast"]));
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

	it("toggle clears configured priority when the provider cannot realize it", async () => {
		const model = getBundledModel("openrouter", "anthropic/claude-opus-4.6");
		if (!model) throw new Error("Expected bundled OpenRouter Claude model");
		const session = await createSessionForModel(
			model,
			Settings.isolated(),
			undefined,
			undefined,
			undefined,
			undefined,
			{
				anthropic: "priority",
			},
		);

		expect(session.setFastMode(true)).toBe(false);
		expect(session.isFastModeEnabled()).toBe(true);
		expect(session.isFastModeActive()).toBe(false);

		expect(session.toggleFastMode()).toBe(false);
		expect(session.isFastModeEnabled()).toBe(false);
		expect(session.serviceTierByFamily.anthropic).toBeUndefined();
	});

	describe("automatic user-activity priority", () => {
		function createAutoFastSession(
			agentKind?: "main" | "sub",
			autoFastModeDurationMinutes = 20,
		): {
			model: Model<Api>;
			sessionPromise: Promise<AgentSession>;
			sentTiers: Array<ServiceTier | undefined>;
		} {
			const model = getBundledModel("openai", "gpt-5.2");
			if (!model) throw new Error("Expected bundled gpt-5.2 model to exist");
			const mock = createMockModel({ responses: [{ content: ["Done"] }, { content: ["Done"] }] });
			const sentTiers: Array<ServiceTier | undefined> = [];
			return {
				model,
				sentTiers,
				sessionPromise: createSessionForModel(
					model,
					Settings.isolated({
						"tier.autoFastMode": true,
						"tier.autoFastModeDurationMinutes": autoFastModeDurationMinutes,
						"compaction.enabled": false,
					}),
					(streamModel, context, options) => {
						sentTiers.push(options?.serviceTier);
						return mock.stream(streamModel, context, options);
					},
					agentKind,
				),
			};
		}

		it("uses priority only while a user-activity lease is current", async () => {
			let now = 1_000;
			vi.spyOn(Date, "now").mockImplementation(() => now);
			const { model, sentTiers, sessionPromise } = createAutoFastSession();
			const session = await sessionPromise;
			expect(session.isFastModeActive()).toBe(false);

			await session.prompt("Respond now");
			await session.waitForIdle();

			expect(sentTiers).toEqual(["priority"]);
			expect(session.serviceTierByFamily).toEqual({});
			expect(session.configuredServiceTier(model)).toBeUndefined();
			expect(session.isFastModeActive()).toBe(true);

			now += 20 * 60 * 1000;
			expect(session.agent.serviceTierResolver?.(model)).toBeUndefined();
			expect(session.isFastModeActive()).toBe(false);
		});

		it("uses the configured activity duration", async () => {
			let now = 1_000;
			vi.spyOn(Date, "now").mockImplementation(() => now);
			const { model, sessionPromise } = createAutoFastSession(undefined, 1);
			const session = await sessionPromise;

			await session.prompt("Respond now");
			await session.waitForIdle();

			now += 60 * 1000 - 1;
			expect(session.agent.serviceTierResolver?.(model)).toBe("priority");
			now += 1;
			expect(session.agent.serviceTierResolver?.(model)).toBeUndefined();
		});

		it("lets a manual fast-off suppress the current activity lease", async () => {
			const { model, sentTiers, sessionPromise } = createAutoFastSession();
			const session = await sessionPromise;

			await session.prompt("Respond now");
			await session.waitForIdle();

			session.setFastMode(false);
			expect(session.agent.serviceTierResolver?.(model)).toBeUndefined();

			await session.prompt("A new user prompt renews the lease");
			await session.waitForIdle();
			expect(sentTiers).toEqual(["priority", "priority"]);
		});

		it("lets fast toggle turn an active lease off", async () => {
			const { model, sessionPromise } = createAutoFastSession();
			const session = await sessionPromise;

			await session.prompt("Respond now");
			await session.waitForIdle();
			expect(session.isFastModeActive()).toBe(true);

			expect((await runCommand(session, "/fast")).outputs).toEqual(["Fast mode disabled."]);
			expect(session.isFastModeActive()).toBe(false);
			expect(session.agent.serviceTierResolver?.(model)).toBeUndefined();
		});

		it("activates for a user-attributed custom prompt", async () => {
			const { sentTiers, sessionPromise } = createAutoFastSession();
			const session = await sessionPromise;

			await session.promptCustomMessage({
				customType: "user-action",
				content: "Run this user action",
				display: false,
				attribution: "user",
			});
			await session.waitForIdle();

			expect(sentTiers).toEqual(["priority"]);
		});

		it("keeps child sessions at their configured tier", async () => {
			const { sentTiers, sessionPromise } = createAutoFastSession("sub");
			const session = await sessionPromise;

			await session.prompt("Do child work");
			await session.waitForIdle();

			expect(sentTiers).toEqual([undefined]);
			expect(session.isFastModeActive()).toBe(false);
		});

		it("keeps agent-attributed side-session prompts at their configured tier", async () => {
			const { sentTiers, sessionPromise } = createAutoFastSession();
			const session = await sessionPromise;

			await session.prompt("Generate a side-session result", { attribution: "agent" });
			await session.waitForIdle();

			expect(sentTiers).toEqual([undefined]);
			expect(session.isFastModeActive()).toBe(false);
		});

		it("does not start a lease for an agent-attributed prompt queued while streaming", async () => {
			const model = getBundledModel("openai", "gpt-5.2");
			if (!model) throw new Error("Expected bundled gpt-5.2 model to exist");
			const started = Promise.withResolvers<void>();
			const mock = createMockModel({
				responses: [
					() => {
						started.resolve();
						return { content: ["Working"], delayMs: 60_000 };
					},
					{ content: ["Done"] },
				],
			});
			const sentTiers: Array<ServiceTier | undefined> = [];
			const session = await createSessionForModel(
				model,
				Settings.isolated({
					"tier.autoFastMode": true,
					"tier.autoFastModeDurationMinutes": 20,
					"compaction.enabled": false,
				}),
				(streamModel, context, options) => {
					sentTiers.push(options?.serviceTier);
					return mock.stream(streamModel, context, options);
				},
			);

			const firstPrompt = session.prompt("Kick off agent work", { attribution: "agent" });
			await started.promise;
			expect(session.isStreaming).toBe(true);
			expect(session.isFastModeActive()).toBe(false);

			await session.prompt("Follow-up agent request", {
				attribution: "agent",
				streamingBehavior: "steer",
			});
			expect(session.isFastModeActive()).toBe(false);

			await session.abort();
			await firstPrompt;
		});

		it("does not activate for a synthetic prompt", async () => {
			const { model, sessionPromise } = createAutoFastSession();
			const session = await sessionPromise;

			await session.prompt("Synthetic continuation", { synthetic: true });
			await session.waitForIdle();

			expect(session.agent.serviceTierResolver?.(model)).toBeUndefined();
		});

		it.each([
			{ model: claude, auto: true },
			{ model: aliased, auto: false },
		])("retries a refusal on $model.provider and sends Fast on a sibling credential", async ({ model, auto }) => {
			let now = Date.now();
			vi.spyOn(Date, "now").mockImplementation(() => now);
			const { provider } = model;
			const speeds: unknown[] = [];
			const live: AgentSession = await createSessionForModel(
				model,
				Settings.isolated({ "tier.autoFastMode": auto, "compaction.enabled": false, "retry.enabled": false }),
				(target, context, options) =>
					streamSimple(target, context, {
						...options,
						apiKey: modelRegistry.resolver(target, live.sessionId),
						fetch: async (_url, init) => {
							speeds.push(JSON.parse(String(init?.body)).speed);
							if (speeds.length === 1) {
								return Response.json(
									{
										type: "error",
										error: {
											type: "invalid_request_error",
											message: "This model does not support the `speed` parameter.",
										},
									},
									{ status: 400 },
								);
							}
							const events = [
								{
									type: "message_start",
									message: { id: `msg_${speeds.length}`, usage: { input_tokens: 10, output_tokens: 0 } },
								},
								{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
								{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
								{ type: "content_block_stop", index: 0 },
								{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
								{ type: "message_stop" },
							];
							const body = events
								.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
								.join("");
							return new Response(body, { headers: { "content-type": "text/event-stream" } });
						},
					}),
			);
			authStorage.keys.removeRuntime(provider);
			await authStorage.credentials.set(provider, [
				{ type: "api_key", key: "sk-ant-test-one", source: "login" },
				{ type: "api_key", key: "sk-ant-test-two", source: "login" },
			]);
			if (!auto) expect(live.setFastMode(true)).toBe(true);
			await live.prompt("First request");
			await live.waitForIdle();
			expect(speeds).toEqual(["fast", undefined]);
			expect(live.fastModeState()).toBe("blocked");
			await live.prompt("Second request");
			await live.waitForIdle();
			expect(speeds).toEqual(["fast", undefined, "fast"]);
			const replies = live.messages.filter(message => message.role === "assistant");
			expect(replies[0].credentialId).toBeDefined();
			expect(replies[1].credentialId).toBeDefined();
			expect(replies[1].credentialId).not.toBe(replies[0].credentialId);
			expect(live.fastModeState()).toBe("active");
			expect(live.serviceTierByFamily.anthropic).toBe(auto ? undefined : "priority");

			if (auto) {
				now += 20 * 60_000;
				live.scheduledPrompts.add("Unattended turn", now);
				live.scheduledPrompts.start();
				while (live.scheduledPrompts.prompts.length) await eventLoop.yield();
				await live.waitForIdle();
				expect(speeds).toEqual(["fast", undefined, "fast", undefined]);
				expect(live.fastModeState()).toBe("off");
				expect(live.messages.filter(message => message.role === "user")).toHaveLength(3);
			}
		});

		it("warns once when the provider refuses an activity-lease priority request", async () => {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled claude-sonnet-4-5 model to exist");
			// The provider drops the priority signal and reports it on every later
			// turn of the session, so the warning has to dedupe by provider/model.
			const session = await createSessionForModel(
				model,
				Settings.isolated({
					"tier.autoFastMode": true,
					"tier.autoFastModeDurationMinutes": 20,
					"compaction.enabled": false,
				}),
				streamModel => {
					const stream = new AssistantMessageEventStream();
					queueMicrotask(() => {
						const message: AssistantMessage = {
							role: "assistant",
							content: [{ type: "text", text: "Done" }],
							api: streamModel.api,
							provider: streamModel.provider,
							model: streamModel.id,
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "stop",
							disabledFeatures: ["priority"],
							timestamp: Date.now(),
						};
						stream.push({ type: "start", partial: message });
						stream.push({ type: "text_start", contentIndex: 0, partial: message });
						stream.push({ type: "text_delta", contentIndex: 0, delta: "Done", partial: message });
						stream.push({ type: "text_end", contentIndex: 0, content: "Done", partial: message });
						stream.push({ type: "done", reason: "stop", message });
					});
					return stream;
				},
			);
			const notices: string[] = [];
			session.subscribe(event => {
				if (event.type === "notice" && event.source === "priority") notices.push(event.message);
			});

			await session.prompt("First prompt");
			await session.waitForIdle();
			await session.prompt("Second prompt");
			await session.waitForIdle();

			expect(notices).toEqual([
				`Auto fast mode rejected for ${model.provider}/${model.id}; retried without it. Later requests can use another eligible account.`,
			]);
			// The lease is per-request, so the family map stays untouched and every
			// other model keeps its own lease.
			expect(session.serviceTierByFamily).toEqual({});
		});

		it("keeps a delayed auto rejection from clearing a later manual tier", async () => {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled claude-sonnet-4-5 model to exist");
			const hookStarted = Promise.withResolvers<void>();
			const releaseHook = Promise.withResolvers<void>();
			let delayMessageEnd = false;
			const extensionRunner = {
				hasHandlers: (type: string) => type === "message_end",
				emitBeforeAgentStart: async () => undefined,
				emit: async (event: { type: string }) => {
					if (!delayMessageEnd || event.type !== "message_end") return;
					hookStarted.resolve();
					await releaseHook.promise;
				},
			} as unknown as ExtensionRunner;
			const mock = createMockModel({ responses: [{ content: ["Done"] }] });
			const session = await createSessionForModel(
				model,
				Settings.isolated({
					"tier.autoFastMode": true,
					"tier.autoFastModeDurationMinutes": 20,
					"compaction.enabled": false,
				}),
				mock.stream,
				undefined,
				undefined,
				extensionRunner,
			);
			await session.prompt("Start the automatic lease");
			await session.waitForIdle();

			expect(session.agent.serviceTierResolver?.(model)).toBe("priority");
			delayMessageEnd = true;
			const notice = Promise.withResolvers<string>();
			session.subscribe(event => {
				if (event.type === "notice" && event.source === "priority") notice.resolve(event.message);
			});
			const rejected: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Rejected automatic priority" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				disabledFeatures: ["priority"],
				timestamp: Date.now(),
			};
			try {
				session.agent.emitExternalEvent({ type: "message_end", message: rejected });
				await hookStarted.promise;

				expect(session.setFastMode(true)).toBe(true);
				expect(session.agent.serviceTierResolver?.(model)).toBe("priority");
				releaseHook.resolve();

				expect(await notice.promise).toContain("Auto fast mode rejected");
				expect(session.serviceTierByFamily.anthropic).toBe("priority");
			} finally {
				releaseHook.resolve();
			}
		});
		it("keeps a manual rejection distinct when fast mode is turned off before completion", async () => {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled claude-sonnet-4-5 model to exist");
			const requestStarted = Promise.withResolvers<void>();
			const releaseResponse = Promise.withResolvers<void>();
			const session = await createSessionForModel(
				model,
				Settings.isolated({ "tier.autoFastMode": false, "compaction.enabled": false }),
				(streamModel, _context, options) => {
					expect(options?.serviceTier).toBe("priority");
					requestStarted.resolve();
					const stream = new AssistantMessageEventStream();
					void releaseResponse.promise.then(() => {
						const message: AssistantMessage = {
							role: "assistant",
							content: [{ type: "text", text: "Done" }],
							api: streamModel.api,
							provider: streamModel.provider,
							model: streamModel.id,
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "stop",
							disabledFeatures: ["priority"],
							timestamp: Date.now(),
						};
						stream.push({ type: "start", partial: message });
						stream.push({ type: "text_start", contentIndex: 0, partial: message });
						stream.push({ type: "text_delta", contentIndex: 0, delta: "Done", partial: message });
						stream.push({ type: "text_end", contentIndex: 0, content: "Done", partial: message });
						stream.push({ type: "done", reason: "stop", message });
					});
					return stream;
				},
			);
			const notices: string[] = [];
			session.subscribe(event => {
				if (event.type === "notice" && event.source === "priority") notices.push(event.message);
			});
			expect(session.setFastMode(true)).toBe(true);

			const prompt = session.prompt("Manual fast request");
			await requestStarted.promise;
			expect(session.setFastMode(false)).toBe(true);
			releaseResponse.resolve();
			await prompt;
			await session.waitForIdle();

			expect(notices).toEqual(["Priority/fast mode was rejected for this request and retried without it."]);
			expect(session.serviceTierByFamily).toEqual({});
		});

		function creditlessReport(): UsageReport {
			return {
				provider: "anthropic",
				fetchedAt: Date.now(),
				limits: [],
				priorityEntitlement: { available: false, reason: "usage credits are disabled" },
			};
		}

		async function createEntitlementSession(): Promise<{
			model: Model<Api>;
			session: AgentSession;
			sentTiers: Array<ServiceTier | undefined>;
		}> {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled claude-sonnet-4-5 model to exist");
			const mock = createMockModel({ responses: [{ content: ["Done"] }, { content: ["Done"] }] });
			const sentTiers: Array<ServiceTier | undefined> = [];
			const session = await createSessionForModel(
				model,
				Settings.isolated({
					"tier.autoFastMode": true,
					"tier.autoFastModeDurationMinutes": 20,
					"compaction.enabled": false,
				}),
				(streamModel, context, options) => {
					sentTiers.push(options?.serviceTier);
					return mock.stream(streamModel, context, options);
				},
				undefined,
				[creditlessReport()],
			);
			// The status-line poll is what populates the entitlement snapshot.
			await session.fetchUsageReports();
			return { model, session, sentTiers };
		}

		it("keeps priority available until every stored credential reports ineligibility", async () => {
			const model = aliased;
			const mock = createMockModel({ responses: Array.from({ length: 3 }, () => ({ content: ["Done"] })) });
			const live = await createSessionForModel(
				model,
				Settings.isolated({ "tier.autoFastMode": true, "compaction.enabled": false }),
				mock.stream,
			);
			const { provider } = model;
			authStorage.keys.removeRuntime(provider);
			await authStorage.credentials.set(provider, [
				{ type: "api_key", key: "sk-ant-test-one" },
				{ type: "api_key", key: "sk-ant-test-two" },
			]);
			const [first, second] = authStorage.credentials.list(provider);
			const reports: UsageReport[] = [{ ...creditlessReport(), provider, metadata: { credentialId: first.id } }];
			vi.spyOn(authStorage.usage, "reports").mockImplementation(async () => [...reports]);
			await live.fetchUsageReports();
			await live.prompt("Second report missing");
			await live.waitForIdle();
			reports.push({ provider, limits: [], fetchedAt: Date.now(), metadata: { credentialId: second.id } });
			await live.fetchUsageReports();
			await live.prompt("Second entitlement unknown");
			await live.waitForIdle();
			reports[1].priorityEntitlement = { available: false };
			await live.fetchUsageReports();
			await live.prompt("Both accounts ineligible");
			await live.waitForIdle();
			expect(mock.calls.map(call => call.options?.serviceTier)).toEqual(["priority", "priority", undefined]);
			expect(live.fastModeState()).toBe("blocked");
		});

		it("skips the auto lease when the account cannot use priority", async () => {
			const { session, sentTiers } = await createEntitlementSession();

			await session.prompt("Respond now");
			await session.waitForIdle();

			expect(sentTiers).toEqual([undefined]);
			// Intent is still on, so the state reports blocked (red icon) rather
			// than off, which would read as "nobody asked for priority".
			expect(session.fastModeState()).toBe("blocked");
			expect(session.isFastModeActive()).toBe(false);
		});

		it("keeps the auto lease on another family after falling back off a blocked one", async () => {
			// Anthropic reports the entitlement per account, so it must not leak onto
			// the OpenAI-family model a fallback chain lands on.
			const model = getBundledModel("openai-codex", "gpt-5.6-terra");
			if (!model) throw new Error("Expected bundled gpt-5.6-terra model to exist");
			const mock = createMockModel({ responses: [{ content: ["Done"] }] });
			const sentTiers: Array<ServiceTier | undefined> = [];
			const session = await createSessionForModel(
				model,
				Settings.isolated({
					"tier.autoFastMode": true,
					"tier.autoFastModeDurationMinutes": 20,
					"compaction.enabled": false,
				}),
				(streamModel, context, options) => {
					sentTiers.push(options?.serviceTier);
					return mock.stream(streamModel, context, options);
				},
				undefined,
				[creditlessReport()],
			);
			await session.fetchUsageReports();

			await session.prompt("Respond now");
			await session.waitForIdle();

			expect(sentTiers).toEqual(["priority"]);
			expect(session.fastModeState()).toBe("active");
		});

		it("still attempts priority on an explicit /fast on, with a warning", async () => {
			const { session, sentTiers } = await createEntitlementSession();
			const notices: string[] = [];
			session.subscribe(event => {
				if (event.type === "notice" && event.source === "priority") notices.push(event.message);
			});

			expect(session.setFastMode(true)).toBe(true);
			await session.prompt("Respond now");
			await session.waitForIdle();

			expect(sentTiers).toEqual(["priority"]);
			expect(notices).toEqual([
				"Fast mode enabled, but usage credits are disabled; expect the provider to refuse it.",
			]);
		});

		it("clears the blocked state once the provider serves priority again", async () => {
			const model = getBundledModel("openai", "gpt-5.2");
			if (!model) throw new Error("Expected bundled gpt-5.2 model to exist");
			// First turn is downgraded (OpenAI echoes a lower `service_tier`), second
			// is served at priority.
			let downgrade = true;
			const session = await createSessionForModel(
				model,
				Settings.isolated({
					"tier.autoFastMode": true,
					"tier.autoFastModeDurationMinutes": 20,
					"compaction.enabled": false,
				}),
				streamModel => {
					const stream = new AssistantMessageEventStream();
					const disabledFeatures = downgrade ? ["priority"] : undefined;
					downgrade = false;
					queueMicrotask(() => {
						const message: AssistantMessage = {
							role: "assistant",
							content: [{ type: "text", text: "Done" }],
							api: streamModel.api,
							provider: streamModel.provider,
							model: streamModel.id,
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "stop",
							...(disabledFeatures ? { disabledFeatures } : {}),
							timestamp: Date.now(),
						};
						stream.push({ type: "start", partial: message });
						stream.push({ type: "text_start", contentIndex: 0, partial: message });
						stream.push({ type: "text_delta", contentIndex: 0, delta: "Done", partial: message });
						stream.push({ type: "text_end", contentIndex: 0, content: "Done", partial: message });
						stream.push({ type: "done", reason: "stop", message });
					});
					return stream;
				},
			);
			const notices: string[] = [];
			session.subscribe(event => {
				if (event.type === "notice" && event.source === "priority") notices.push(event.message);
			});

			await session.prompt("First prompt");
			await session.waitForIdle();
			expect(session.fastModeState()).toBe("blocked");
			expect(notices).toEqual([
				`Auto fast mode rejected for ${model.provider}/${model.id}. Other models keep auto fast mode; /fast on re-arms this one.`,
			]);

			await session.prompt("Second prompt");
			await session.waitForIdle();
			expect(session.fastModeState()).toBe("active");
		});
	});
});
