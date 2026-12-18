import { describe, expect, test } from "bun:test";
import type { UsageProvider, UsageReport } from "@oh-my-pi/pi-ai";
import { unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ProviderConfig } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initializeRunnerForTest } from "./helpers/sdk-bare-session";

const testProviderConfig: ProviderConfig = {
	baseUrl: "https://example.invalid/v1",
	apiKey: "TEST_PROVIDER_API_KEY",
	api: "openai-completions",
	models: [
		{
			id: "test-model",
			name: "Test Model",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 16_384,
			maxTokens: 4_096,
		},
	],
};

function extensionHost() {
	const events = new EventBus();
	const runtime = new ExtensionRuntime();
	return {
		runtime,
		load: (factory: Parameters<typeof loadExtensionFromFactory>[0], name = "test-extension") =>
			loadExtensionFromFactory(factory, process.cwd(), events, runtime, name),
	};
}

const replacement = "https://replacement.example.invalid/v1";

describe("extension provider registration rollback", () => {
	test("replaces a queued provider after unregistering it", async () => {
		const { runtime, load } = extensionHost();
		await load(pi => {
			pi.registerProvider("cliproxyapi", testProviderConfig);
			pi.unregisterProvider("cliproxyapi");
			pi.registerProvider("cliproxyapi", { baseUrl: replacement });
		}, "pi-cliproxyapi-provider");
		expect(runtime.pendingProviderRegistrations).toEqual([
			{ name: "cliproxyapi", config: { baseUrl: replacement }, sourceId: "pi-cliproxyapi-provider" },
		]);
	});

	test("restores the earlier extension's providers and removes every provider added by the failed extension", async () => {
		const { runtime, load } = extensionHost();
		await load(pi => pi.registerProvider("working-provider", testProviderConfig), "working-extension");
		await expect(
			load(pi => {
				pi.unregisterProvider("working-provider");
				pi.registerProvider("broken-one", testProviderConfig);
				pi.registerProvider("broken-two", testProviderConfig);
				throw new Error("failed after changing providers");
			}, "broken-extension"),
		).rejects.toThrow("failed after changing providers");
		expect(runtime.pendingProviderRegistrations).toEqual([
			{ name: "working-provider", config: testProviderConfig, sourceId: "working-extension" },
		]);
	});

	test("applies provider replacement after runtime initialization", async () => {
		using tempDir = TempDir.createSync("provider-replacement-");
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		try {
			const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.json"));
			modelRegistry.registerProvider("cliproxyapi", testProviderConfig, "pi-cliproxyapi-provider");

			const { runtime, load } = extensionHost();
			let replaceProvider!: () => void;
			const extension = await load(pi => {
				replaceProvider = () => {
					pi.unregisterProvider("cliproxyapi");
					pi.registerProvider("cliproxyapi", {
						baseUrl: replacement,
						api: "openai-completions",
						models: testProviderConfig.models,
						oauth: { name: "CLIProxyAPI", login: async () => "test-token" },
					});
				};
			}, "pi-cliproxyapi-provider");
			const runner = new ExtensionRunner(
				[extension],
				runtime,
				process.cwd(),
				SessionManager.inMemory(),
				modelRegistry,
			);
			initializeRunnerForTest(runner);

			replaceProvider();
			expect(modelRegistry.authStorage.keys.source("cliproxyapi")).toBeUndefined();
			expect(modelRegistry.find("cliproxyapi", "test-model")?.baseUrl).toBe(replacement);
		} finally {
			unregisterOAuthProvider("cliproxyapi");
			authStorage.close();
		}
	});

	test("uses extension usage providers and restores built-in resolution on unregister", async () => {
		using tempDir = TempDir.createSync("extension-usage-provider-");
		const usageFetch: typeof fetch = Object.assign(
			async (..._args: Parameters<typeof fetch>) => new Response(null, { status: 500 }),
			{ preconnect: fetch.preconnect },
		);
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"), { usageFetch });
		const provider = "extension-usage-provider";
		const report: UsageReport = {
			provider,
			fetchedAt: 123,
			limits: [
				{
					id: "r",
					label: "R",
					scope: { provider },
					amount: { used: 25, limit: 100, unit: "requests" },
					status: "ok",
				},
			],
		};
		const extensionUsage: UsageProvider = {
			id: provider,
			fetchUsage: async params => {
				expect(params.provider).toBe(provider);
				expect(params.credential).toEqual({ type: "api_key", apiKey: "extension-usage-key" });
				return report;
			},
		};

		try {
			const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.json"));
			const { runtime, load } = extensionHost();
			await load(pi => {
				pi.registerProvider(provider, { apiKey: "extension-usage-key", usage: extensionUsage });
			}, provider);
			for (const { name, config, sourceId } of runtime.pendingProviderRegistrations) {
				modelRegistry.registerProvider(name, config, sourceId);
			}
			modelRegistry.registerProvider("synthetic", { apiKey: "must-not-be-probed" });

			await expect(authStorage.usage.reports()).resolves.toEqual([report]);
			expect(authStorage.usage.providerFor(provider)).toBe(extensionUsage);

			modelRegistry.unregisterProvider(provider);
			expect(authStorage.usage.providerFor(provider)).toBeUndefined();

			const builtinUsage = authStorage.usage.providerFor("synthetic");
			if (!builtinUsage) throw new Error("Expected the synthetic built-in usage provider");
			const syntheticOverride: UsageProvider = { ...extensionUsage, id: "synthetic" };
			modelRegistry.registerProvider("synthetic", { usage: syntheticOverride }, "extension-usage-provider");
			expect(authStorage.usage.providerFor("synthetic")).toBe(syntheticOverride);
			modelRegistry.unregisterProvider("synthetic");
			expect(authStorage.usage.providerFor("synthetic")).toBe(builtinUsage);
		} finally {
			authStorage.close();
		}
	});

	test("registers model rows with per-row baseUrl, voice and speechFormats", async () => {
		using tempDir = TempDir.createSync("provider-speech-fields-");
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		const providerConfig: ProviderConfig = {
			baseUrl: "https://gateway.example.invalid/v1",
			apiKey: "TEST_PROVIDER_API_KEY",
			models: [
				{
					id: "speech-model",
					name: "Speech Model",
					api: "openai-speech",
					kind: "tts",
					baseUrl: "https://tts.example.invalid/v1",
					voice: "kore",
					speechFormats: ["wav"],
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 16_384,
					maxTokens: 4_096,
				},
			],
		};
		try {
			const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.json"));
			modelRegistry.registerProvider("speech-provider", providerConfig, "speech-extension");
			expect(modelRegistry.find("speech-provider", "speech-model")).toMatchObject({
				api: "openai-speech",
				kind: "tts",
				baseUrl: "https://tts.example.invalid/v1",
				voice: "kore",
				speechFormats: ["wav"],
			});
		} finally {
			authStorage.close();
		}
	});
});
