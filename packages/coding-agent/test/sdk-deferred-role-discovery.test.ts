import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CreateAgentSessionOptions, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const ENV_KEYS = ["LM_STUDIO_BASE_URL", "OLLAMA_BASE_URL", "OLLAMA_HOST", "OLLAMA_CONTEXT_LENGTH"] as const;
const savedEnv = ENV_KEYS.map(key => [key, Bun.env[key]] as const);

const runtimeProvider: ExtensionFactory = pi => {
	pi.registerProvider("runtime-provider", {
		baseUrl: "https://runtime.example.com/v1",
		apiKey: "RUNTIME_KEY",
		api: "openai-completions",
		models: [
			{
				id: "runtime-model",
				name: "Runtime Model",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			},
		],
	});
};

interface RoleCase {
	issue: string;
	/** `models.yml` content; written before the registry loads, so its discovery cache starts cold. */
	providers?: Record<string, unknown>;
	/** Discovery endpoints: exact URL → JSON body; anything else 404s. */
	routes?: Record<string, unknown>;
	keys: string[];
	role: [string, string];
	options?: Partial<CreateAgentSessionOptions>;
}

// Each case: a role resolves to a model the SDK cannot see in its static+cached startup catalog, while (in most
// cases) a stray bundled-provider key would win `pickDefaultAvailableModel` and mask the still-unresolved role.
const CASES: RoleCase[] = [
	{
		// Extensions register their providers after the SDK's early `defaultRoleSpec` resolution.
		issue: "#3569 default role on an extension-registered provider",
		keys: ["openai"],
		role: ["default", "runtime-provider/runtime-model"],
		options: { extensions: [runtimeProvider] },
	},
	{
		// Discovery-only local providers ship no bundled models; main.ts discovers only after createAgentSession.
		issue: "#6114 default role on discovery-only LM Studio",
		routes: { "http://127.0.0.1:1234/v1/models": { data: [{ id: "qwen3-coder-30b" }] } },
		keys: ["openai"],
		role: ["default", "lm-studio/qwen3-coder-30b"],
	},
	{
		issue: "#6162 default role on a models.yml openai-models-list provider",
		providers: {
			"my-provider": {
				baseUrl: "https://example.com/v1",
				api: "openai-completions",
				apiKey: "MY_API_KEY",
				discovery: { type: "openai-models-list" },
			},
		},
		routes: { "https://example.com/v1/models": { data: [{ id: "some-model" }] } },
		keys: ["my-provider", "openai"],
		role: ["default", "my-provider/some-model"],
	},
	{
		// A deferred `--model @<role>` used to treat the role's expanded patterns as resolved and skip the refresh.
		issue: "#8863 deferred @smol on a discoverable ollama provider",
		providers: {
			ollama: {
				baseUrl: "http://127.0.0.1:11434/v1",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "ollama" },
			},
		},
		routes: {
			"http://127.0.0.1:11434/api/tags": { models: [{ name: "phi3" }] },
			"http://127.0.0.1:11434/api/show": { capabilities: ["completion"] },
		},
		keys: [],
		role: ["smol", "ollama/phi3"],
		options: { modelPattern: "@smol", taskDepth: 1, agentId: "SubAgent" },
	},
];

describe("startup role resolution against providers outside the startup catalog", () => {
	let kit: LeanSessionKit | undefined;
	beforeEach(() => {
		for (const key of ENV_KEYS) delete Bun.env[key];
	});
	afterEach(async () => {
		for (const [key, value] of savedEnv) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
		await kit?.[Symbol.asyncDispose]();
		kit = undefined;
	});

	it.each(CASES)("$issue", async ({ providers, routes = {}, keys, role: [role, target], options }) => {
		kit = new LeanSessionKit("@pi-sdk-role-discovery-", {
			keys,
			registry: (authStorage, modelsPath) => {
				if (providers) fs.writeFileSync(modelsPath, JSON.stringify({ providers }));
				return new ModelRegistry(authStorage, modelsPath, {
					fetch: async input => {
						const body = routes[String(input)];
						return body ? Response.json(body) : new Response("not found", { status: 404 });
					},
				});
			},
		});
		const session = await kit.start({
			model: undefined,
			settings: Settings.isolated({ modelRoles: { [role]: target }, "compaction.enabled": false }),
			toolNames: ["read"],
			...options,
		});
		expect(`${session.model?.provider}/${session.model?.id}`).toBe(target);
	});

	it("keeps a parent's dynamic extension model visible while an ordinary child rebinds its provider", async () => {
		const providerName = "dynamic-snapshot-provider";
		const modelId = "dynamic-only-model";
		const sourceId = "<inline-0>";
		const activeKit = new LeanSessionKit("@pi-sdk-provider-rebind-", {
			registry: (authStorage, modelsPath) =>
				new ModelRegistry(authStorage, modelsPath, {
					fetch: () => Promise.reject(new Error("network disabled in SDK catalog snapshot test")),
				}),
		});
		kit = activeKit;
		const { modelRegistry } = activeKit;
		const dynamicModels: NonNullable<ProviderConfigInput["models"]> = [
			{
				id: modelId,
				name: "Dynamic-only Model",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			},
		];
		const fetchDynamicModels = vi.fn(async () => dynamicModels);
		const providerConfig: ProviderConfigInput = {
			baseUrl: "https://dynamic-snapshot.example.com/v1",
			apiKey: "snapshot-test-key",
			api: "openai-completions",
			fetchDynamicModels,
		};
		const dynamicProviderExtension: ExtensionFactory = pi => {
			pi.registerProvider(providerName, providerConfig);
		};
		const options: Partial<CreateAgentSessionOptions> = {
			model: undefined,
			settings: Settings.isolated({
				modelRoles: { default: `${providerName}/${modelId}` },
				"compaction.enabled": false,
			}),
			extensions: [dynamicProviderExtension],
			toolNames: ["read"],
			cacheWarming: "off",
		};

		try {
			// Seed SQLite through real runtime discovery; registration itself has
			// no static rows that could hide the clear/rebind hydration gap.
			modelRegistry.registerProvider(providerName, providerConfig, sourceId);
			await modelRegistry.refreshRuntimeProviders("online");
			expect(modelRegistry.find(providerName, modelId)).toBeDefined();
			expect(fetchDynamicModels).toHaveBeenCalledTimes(1);

			const parentResult = await activeKit.create(options);
			const parent = parentResult.session;
			await parentResult.startBackgroundModelDiscovery?.();
			expect(parent.modelRegistry).toBe(modelRegistry);
			expect(parent.model).toMatchObject({ provider: providerName, id: modelId });

			const observations: { phase: string; model: Model<Api> | undefined }[] = [];
			const observe = (phase: string): void => {
				observations.push({ phase, model: parent.modelRegistry.find(providerName, modelId) });
			};
			const clearSourceRegistrations = modelRegistry.clearSourceRegistrations.bind(modelRegistry);
			const clearSpy = vi.spyOn(modelRegistry, "clearSourceRegistrations").mockImplementation(sourceIds => {
				const sources = typeof sourceIds === "string" ? [sourceIds] : [...sourceIds];
				clearSourceRegistrations(sources);
				if (!sources.includes(sourceId)) return;
				// Observe only natural microtask interleavings: do not add an await
				// between clearing, rebinding, and publishing the cached catalog.
				queueMicrotask(() => {
					observe("after source replacement");
					queueMicrotask(() => observe("following reader"));
				});
			});
			try {
				queueMicrotask(() => observe("child startup"));
				const childResult = await activeKit.create({
					...options,
					model: parent.model,
					taskDepth: 1,
					agentId: "SubAgent",
				});
				const child = childResult.session;
				await childResult.startBackgroundModelDiscovery?.();

				expect(child.modelRegistry).toBe(parent.modelRegistry);
				expect(observations.map(({ phase }) => phase)).toEqual([
					"child startup",
					"after source replacement",
					"following reader",
				]);
				for (const { model } of observations) {
					expect(model).toMatchObject({ provider: providerName, id: modelId });
				}
				expect(child.model).toMatchObject({ provider: providerName, id: modelId });
				expect(childResult.modelFallbackMessage).toBeUndefined();
				expect(modelRegistry.find(providerName, modelId)).toMatchObject({ provider: providerName, id: modelId });
				expect(fetchDynamicModels).toHaveBeenCalledTimes(1);
			} finally {
				clearSpy.mockRestore();
			}
		} finally {
			try {
				await activeKit.disposeSessions();
			} finally {
				modelRegistry.clearSourceRegistrations(sourceId);
			}
		}
	});
});
