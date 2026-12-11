import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Api, Model, ModelSpec, ProviderSessionState } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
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

	function createSession(model: Model<Api>): AgentSession {
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		});
		authStorage.keys.setRuntime(model.provider, "token");
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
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
			Pick<ModelSpec<Api>, "requestModelId" | "priorityLane" | "serviceTiers">,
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

	it("refuses Ultrafast on a Codex model that does not advertise it", async () => {
		const session = createSession(codexModel(["priority"]));
		expect(session.setUltrafastMode(true)).toBe(false);
		expect(session.serviceTierByFamily).toEqual({});
		expect(session.isUltrafastModeEnabled()).toBe(false);
	});

	it("refuses /fast on a Codex model whose discovered tiers omit priority", async () => {
		const session = createSession(codexModel(["ultrafast"]));
		expect(session.setFastMode(true)).toBe(false);
		expect(session.serviceTierByFamily).toEqual({});
		expect(session.isFastModeActive()).toBe(false);
	});

	it("keeps /fast on a Codex model whose discovered tier list is empty", async () => {
		const session = createSession(codexModel([]));
		expect(session.setFastMode(true)).toBe(true);
		expect(session.serviceTierByFamily).toEqual({ openai: "priority" });
		expect(session.isFastModeActive()).toBe(true);
		expect(session.setUltrafastMode(true)).toBe(false);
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

	it("suggests Fast on priority-only Astra without silently selecting it", async () => {
		const session = createSession(codexModel(["priority"], "gpt-6.3-astra"));
		const { result, outputs } = await runCommand(session, "/ultrafast");
		expect(result).toMatchObject({ failed: true });
		expect(outputs[0]).toContain("gpt-6.3-astra");
		expect(outputs[0]).toContain("/fast on");
		expect(session.serviceTierByFamily).toEqual({});

		await runCommand(session, "/fast on");
		expect(session.isFastModeActive()).toBe(true);
		const legacy = await runCommand(session, "/fast ultra");
		expect(legacy.result).toMatchObject({ failed: true });
		expect(legacy.outputs[0]).not.toContain("/fast on");
		expect(session.serviceTierByFamily).toEqual({ openai: "priority" });
	});

	it("switches between distinct Fast and Ultrafast tiers and toggles each off", async () => {
		const session = createSession(codexModel(["priority", "ultrafast"]));
		await runCommand(session, "/fast");
		expect(session.serviceTierByFamily).toEqual({ openai: "priority" });
		await runCommand(session, "/ultrafast");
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
});
