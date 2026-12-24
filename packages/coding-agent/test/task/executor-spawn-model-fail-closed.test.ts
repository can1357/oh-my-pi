import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent, PromptOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createSessionDefaults } from "../helpers/session-defaults";

function model(provider: string, id: string): Model<"anthropic-messages"> {
	return buildModel({
		provider,
		id,
		name: `${provider}/${id}`,
		api: "anthropic-messages",
		baseUrl: `https://${provider}.example.com`,
		reasoning: true,
		input: ["text"],
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 8192,
	});
}

const GPT = model("openai", "gpt-5.5");

async function createRegistry(
	tempDir: string,
	available: Model<"anthropic-messages">[],
	all: Model<"anthropic-messages">[] = available,
	hasAuth: (candidate: Model) => boolean = candidate =>
		available.some(item => item.provider === candidate.provider && item.id === candidate.id),
): Promise<{ authStorage: AuthStorage; registry: ModelRegistry }> {
	const authStorage = await AuthStorage.create(":memory:");
	const registry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
	vi.spyOn(registry, "refresh").mockResolvedValue(undefined);
	vi.spyOn(registry, "getAvailable").mockReturnValue(available);
	vi.spyOn(registry, "getAll").mockReturnValue(all);
	vi.spyOn(registry, "hasConfiguredAuth").mockImplementation(hasAuth);
	return { authStorage, registry };
}

function createMockSession(initialModel?: Model): AgentSession {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const state = { messages: [] as never[] };
	const emit = (event: AgentSessionEvent) => {
		for (const listener of listeners) listener(event);
	};
	const session = {
		...createSessionDefaults(),
		state,
		agent: { state: { systemPrompt: ["test"] } },
		model: initialModel,
		extensionRunner: undefined,
		sessionManager: { appendSessionInit: () => {} },
		getActiveToolNames: () => ["read", "yield"],
		getEnabledToolNames: () => ["read", "yield"],
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.push(listener);
			return () => {
				const index = listeners.indexOf(listener);
				if (index >= 0) listeners.splice(index, 1);
			};
		},
		prompt: async (_text: string, _options?: PromptOptions) => {
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-failclosed",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { ok: true } },
				},
				isError: false,
			});
			return true;
		},
		getLastAssistantMessage: () => state.messages[state.messages.length - 1],
		hasPendingAsyncWork: () => false,
	};
	return session as unknown as AgentSession;
}

function mockCreateAgentSession(session: AgentSession, modelFallbackMessage?: string) {
	const result: CreateAgentSessionResult = {
		session,
		extensionsResult: {} as unknown as LoadExtensionsResult,
		setToolUIContext: () => {},
		eventBus: new EventBus(),
		modelFallbackMessage,
	};
	return vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(result);
}

const baseAgent: AgentDefinition = {
	name: "task",
	description: "test",
	systemPrompt: "test",
	source: "bundled",
};

describe("explicit spawn model resolution fails closed", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("fails closed through real deferred resolution without falling back to the parent model", async () => {
		using tempDir = TempDir.createSync("spawn-deferred-failclosed-");
		const authStorage = await AuthStorage.create(":memory:");
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		const createAgentSession = sdkModule.createAgentSession;
		let createdSession: AgentSession | undefined;
		let promptCalls = 0;
		let disposeCalls = 0;
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			const created = await createAgentSession({
				...options,
				agentDir: tempDir.path(),
				sessionManager: SessionManager.inMemory(tempDir.path()),
				disableExtensionDiscovery: true,
				extensions: [
					pi => {
						pi.registerProvider("parent-provider", {
							baseUrl: "https://parent-provider.example.com/v1",
							api: "openai-completions",
							apiKey: "test-key",
							models: [
								{
									id: "parent-model",
									name: "Parent model",
									reasoning: false,
									input: ["text"],
									cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
									contextWindow: 128000,
									maxTokens: 8192,
								},
							],
						});
					},
				],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				rules: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
			});
			createdSession = created.session;
			const origPrompt = created.session.prompt.bind(created.session);
			vi.spyOn(created.session, "prompt").mockImplementation((...args) => {
				promptCalls += 1;
				return origPrompt(...args);
			});
			const origDispose = created.session.dispose.bind(created.session);
			vi.spyOn(created.session, "dispose").mockImplementation(() => {
				disposeCalls += 1;
				return origDispose();
			});
			return created;
		});
		try {
			const requested = ["nonexistent-provider/missing-model-a:high", "nonexistent-provider/missing-model-b:medium"];
			const result = await runSubprocess({
				cwd: tempDir.path(),
				agent: baseAgent,
				task: "do work",
				index: 0,
				id: "spawn-failclosed",
				modelOverride: requested,
				modelExplicit: true,
				parentActiveModelPattern: "parent-provider/parent-model",
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry: registry,
				enableLsp: false,
			});
			expect(spy).toHaveBeenCalledTimes(1);
			expect(spy.mock.calls[0]?.[0]?.modelPattern).toEqual(requested);
			expect(spy.mock.calls[0]?.[0]?.modelPatternParentFallback).toBeUndefined();
			expect(createdSession?.model).toBeUndefined();
			expect(promptCalls).toBe(0);
			expect(disposeCalls).toBe(1);
			const errorText = String(result.error);
			for (const selector of requested) {
				expect(errorText).toContain(selector);
				expect(errorText).toContain(`${selector} (absent from catalog)`);
			}
		} finally {
			authStorage.close();
		}
	});

	it("keeps parent fallback when modelExplicit is omitted or false", async () => {
		using tempDir = TempDir.createSync("spawn-inherited-");
		const { authStorage, registry } = await createRegistry(tempDir.path(), [GPT]);
		try {
			for (const [id, modelExplicit] of [
				["spawn-default-implicit", undefined],
				["spawn-explicit-false", false],
			] as const) {
				const session = createMockSession(GPT);
				const prompt = vi.spyOn(session, "prompt");
				const spy = mockCreateAgentSession(session, "Model not found. Using parent model openai/gpt-5.5");
				const result = await runSubprocess({
					cwd: tempDir.path(),
					agent: baseAgent,
					task: "do work",
					index: 0,
					id,
					modelOverride: ["anthropic/claude-opus-5-5:high"],
					modelExplicit,
					parentActiveModelPattern: "openai/gpt-5.5",
					settings: Settings.isolated(),
					modelRegistry: registry,
					enableLsp: false,
				});
				expect(result.error).toBeUndefined();
				expect(spy.mock.calls[0]?.[0]?.modelPatternParentFallback).toBe("openai/gpt-5.5");
				expect(prompt).toHaveBeenCalledTimes(1);
				spy.mockRestore();
			}
		} finally {
			authStorage.close();
		}
	});

	it("classifies disabled, unauthenticated, missing, and unavailable catalog models", async () => {
		using tempDir = TempDir.createSync("spawn-classified-");
		const CLAUDE = model("anthropic", "claude-opus-5-5");
		const OFFLINE = model("offline", "local-model");
		const AUTHED_UNAVAILABLE = model("other", "rejected-model");
		const { authStorage, registry } = await createRegistry(
			tempDir.path(),
			[GPT],
			[GPT, CLAUDE, OFFLINE, AUTHED_UNAVAILABLE],
			candidate => candidate.provider === "openai" || candidate.provider === "other",
		);
		try {
			mockCreateAgentSession(createMockSession(), "Model not found");
			const result = await runSubprocess({
				cwd: tempDir.path(),
				agent: baseAgent,
				task: "do work",
				index: 0,
				id: "spawn-classified",
				modelOverride: ["anthropic/claude-opus-5-5", "offline/local-model", "ghost/none", "other/rejected-model"],
				modelExplicit: true,
				settings: Settings.isolated({ disabledProviders: ["anthropic"] }),
				modelRegistry: registry,
				enableLsp: false,
			});
			const errorText = String(result.error);
			expect(errorText).toContain("anthropic/claude-opus-5-5 (provider disabled)");
			expect(errorText).toContain("offline/local-model (no auth)");
			expect(errorText).toContain("ghost/none (absent from catalog)");
			expect(errorText).toContain("other/rejected-model (unavailable)");
		} finally {
			authStorage.close();
		}
	});

	it("control: with no explicit model the spawn still proceeds to the role chain", async () => {
		using tempDir = TempDir.createSync("spawn-role-chain-");
		const { authStorage, registry } = await createRegistry(tempDir.path(), [GPT]);
		try {
			const spy = mockCreateAgentSession(createMockSession());
			const result = await runSubprocess({
				cwd: tempDir.path(),
				agent: baseAgent,
				task: "do work",
				index: 0,
				id: "spawn-role-chain",
				settings: Settings.isolated(),
				modelRegistry: registry,
				enableLsp: false,
			});
			expect(result.error).toBeUndefined();
			expect(result.exitCode).toBe(0);
			expect(spy).toHaveBeenCalledTimes(1);
			expect(spy.mock.calls[0]?.[0]?.model).toBeUndefined();
		} finally {
			authStorage.close();
		}
	});

	// Deferred discovery must run before the explicit-pattern guard rejects a spawn.
	it("neighbour: a later order element that resolves is used with its exact id", async () => {
		using tempDir = TempDir.createSync("spawn-second-element-");
		const { authStorage, registry } = await createRegistry(tempDir.path(), [GPT]);
		try {
			const spy = mockCreateAgentSession(createMockSession());
			const result = await runSubprocess({
				cwd: tempDir.path(),
				agent: baseAgent,
				task: "do work",
				index: 0,
				id: "spawn-second-element",
				modelOverride: ["anthropic/claude-opus-5-5:high", "openai/gpt-5.5:medium"],
				modelExplicit: true,
				settings: Settings.isolated(),
				modelRegistry: registry,
				enableLsp: false,
			});
			expect(result.error).toBeUndefined();
			expect(result.exitCode).toBe(0);
			const passed = spy.mock.calls[0]?.[0]?.model;
			expect(passed?.provider).toBe("openai");
			expect(passed?.id).toBe("gpt-5.5");
		} finally {
			authStorage.close();
		}
	});

	it("uses the exact explicit model supplied by deferred discovery", async () => {
		using tempDir = TempDir.createSync("spawn-deferred-model-");
		const authStorage = await AuthStorage.create(":memory:");
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		const createAgentSession = sdkModule.createAgentSession;
		const session = createMockSession();
		const usedModels: Array<string | undefined> = [];
		const prompt = session.prompt.bind(session);
		vi.spyOn(session, "prompt").mockImplementation(async (text, options) => {
			usedModels.push(session.model?.id);
			return prompt(text, options);
		});
		const discover = vi.fn(async () => [
			{
				id: "discovered-spawn-model",
				name: "Discovered spawn model",
				reasoning: false,
				input: ["text"] satisfies ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			},
		]);
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			const created = await createAgentSession({
				...options,
				agentDir: tempDir.path(),
				sessionManager: SessionManager.inMemory(tempDir.path()),
				disableExtensionDiscovery: true,
				extensions: [
					pi => {
						pi.registerProvider("spawn-discovery", {
							baseUrl: "https://spawn-discovery.example.com/v1",
							api: "openai-completions",
							apiKey: "test-key",
							fetchDynamicModels: discover,
						});
					},
				],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				rules: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
			});
			Object.defineProperty(session, "model", { value: created.session.model });
			await created.session.dispose();
			return { ...created, session };
		});
		try {
			expect(registry.getAll().filter(candidate => candidate.provider === "spawn-discovery")).toEqual([]);
			const result = await runSubprocess({
				cwd: tempDir.path(),
				agent: baseAgent,
				task: "do work",
				index: 0,
				id: "spawn-deferred-discovery",
				modelOverride: "spawn-discovery/discovered-spawn-model",
				modelExplicit: true,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry: registry,
				enableLsp: false,
			});
			expect(result.error).toBeUndefined();
			expect(result.exitCode).toBe(0);
			expect(spy.mock.calls[0]?.[0]?.modelPattern).toEqual(["spawn-discovery/discovered-spawn-model"]);
			expect(spy.mock.calls[0]?.[0]?.modelPatternParentFallback).toBeUndefined();
			expect(discover).toHaveBeenCalledTimes(1);
			expect(session.model?.provider).toBe("spawn-discovery");
			expect(session.model?.id).toBe("discovered-spawn-model");
			expect(usedModels).toEqual(["discovered-spawn-model"]);
		} finally {
			authStorage.close();
		}
	});

	it("prompts with a deferred explicit role's usage fallback instead of rejecting its warning", async () => {
		using tempDir = TempDir.createSync("spawn-deferred-role-");
		const authStorage = await AuthStorage.create(":memory:");
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		const createAgentSession = sdkModule.createAgentSession;
		const session = createMockSession();
		const prompt = vi.spyOn(session, "prompt");
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.usageAwareFallback": true,
			"retry.usageReservePolicy": "confirm",
		});
		settings.setModelRole("task", "spawn-role/primary,spawn-role/fallback");
		vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, options) =>
			options.modelId === "primary"
				? { state: "depleted", accounts: [{ credentialId: 1, credentialType: "oauth", state: "depleted" }] }
				: { state: "healthy", accounts: [{ credentialId: 2, credentialType: "oauth", state: "healthy" }] },
		);
		const discover = vi.fn(async () =>
			["primary", "fallback"].map(id => ({
				id,
				name: id,
				reasoning: false,
				input: ["text"] satisfies ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			})),
		);
		let fallbackMessage: string | undefined;
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			const created = await createAgentSession({
				...options,
				agentDir: tempDir.path(),
				sessionManager: SessionManager.inMemory(tempDir.path()),
				disableExtensionDiscovery: true,
				extensions: [
					pi => {
						pi.registerProvider("spawn-role", {
							baseUrl: "https://spawn-role.example.com/v1",
							api: "openai-completions",
							apiKey: "test-key",
							fetchDynamicModels: discover,
						});
					},
				],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				rules: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
			});
			fallbackMessage = created.modelFallbackMessage;
			Object.defineProperty(session, "model", { value: created.session.model });
			await created.session.dispose();
			return { ...created, session };
		});
		try {
			expect(registry.getAll().filter(candidate => candidate.provider === "spawn-role")).toEqual([]);
			const result = await runSubprocess({
				cwd: tempDir.path(),
				agent: baseAgent,
				task: "do work",
				index: 0,
				id: "spawn-deferred-role",
				modelOverride: "task",
				modelExplicit: true,
				settings,
				modelRegistry: registry,
				enableLsp: false,
			});
			expect(fallbackMessage).toContain("spawn-role/primary -> spawn-role/fallback");
			expect(result.error).toBeUndefined();
			expect(result.exitCode).toBe(0);
			expect(spy.mock.calls[0]?.[0]?.modelPattern).toEqual(["task"]);
			expect(spy.mock.calls[0]?.[0]?.modelPatternParentFallback).toBeUndefined();
			expect(discover).toHaveBeenCalledTimes(1);
			expect(session.model?.id).toBe("fallback");
			expect(prompt).toHaveBeenCalledTimes(1);
		} finally {
			authStorage.close();
		}
	});
});
