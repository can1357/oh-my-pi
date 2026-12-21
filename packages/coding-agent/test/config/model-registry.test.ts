import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Api, AuthStorage, type Model } from "@oh-my-pi/pi-ai";
import {
	ALIBABA_TOKEN_PLAN_CN_BASE_URL,
	serializeAlibabaTokenPlanCredential,
} from "@oh-my-pi/pi-catalog/wire/alibaba-token-plan";
import { runModelsListing } from "../../src/cli/models-cli";
import { ModelRegistry } from "../../src/config/model-registry";

const dynamicModel = (id: string) => ({
	id,
	name: id,
	reasoning: false,
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
});

interface ListedModel {
	provider: string;
	id: string;
}

/** Resolves once `promise` settles or after `ticks` microtasks, reporting whether it settled. */
async function settlesWithin(promise: Promise<void>, ticks: number): Promise<boolean> {
	let settled = false;
	void promise.then(() => {
		settled = true;
	});
	for (let i = 0; i < ticks; i++) await Promise.resolve();
	return settled;
}

describe("ModelRegistry", () => {
	let tmpDir: string;
	let modelsPath: string;
	let registry: ModelRegistry;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-reg-"));
		modelsPath = path.join(tmpDir, "models.yaml");
		authStorage = await AuthStorage.create(":memory:");
		// An explicit modelsPath keeps the host's models.yaml out; the test runtime stubs #fetch.
		registry = new ModelRegistry(authStorage, modelsPath, { cacheDbPath: ":memory:" });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		authStorage.close();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	async function listModels(
		additionalExtensionPaths: string[] = [],
		action: "ls" | "refresh" = "ls",
	): Promise<{ models: ListedModel[]; stderr: string }> {
		const out = { stdout: "", stderr: "" };
		const spies = (["stdout", "stderr"] as const).map(stream =>
			vi.spyOn(process[stream], "write").mockImplementation(chunk => {
				out[stream] += String(chunk);
				return true;
			}),
		);
		try {
			await runModelsListing({
				modelRegistry: registry,
				cwd: tmpDir,
				action,
				json: true,
				additionalExtensionPaths,
				disableExtensionDiscovery: true,
			});
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
		return { models: JSON.parse(out.stdout).models, stderr: out.stderr };
	}

	test("layers wildcard modelOverrides keys in file order under the exact key, merging nested fields", async () => {
		const ids = ["codex/gpt-6.3-astra", "codex/gpt-6.2-sol", "group/gpt-6-luna"];
		const custom = {
			baseUrl: "https://example.test/v1",
			auth: "none",
			api: "openai-completions",
			models: [...ids, "group/gpt-5-mini"].map(id => ({ id })),
			modelOverrides: {
				"codex/gpt-6.2-sol": { name: "exact", compat: { supportsStore: false } },
				"*/gpt-6*": {
					name: "gpt-6 family",
					maxTokens: 1000,
					compat: { supportsDeveloperRole: false, supportsStore: true },
				},
				"codex/*": { name: "codex family", compat: { supportsReasoningEffort: false } },
			},
		};
		await Bun.write(modelsPath, JSON.stringify({ providers: { custom } }));
		await registry.refresh("offline");
		const pick = (id: string) => {
			// The provider api is openai-completions, whose compat carries these flags.
			const model = registry.find("custom", id) as Model<"openai-completions"> | undefined;
			const compat = model?.compatConfig;
			return {
				name: model?.name,
				maxTokens: model?.maxTokens,
				developerRole: compat?.supportsDeveloperRole,
				store: compat?.supportsStore,
				reasoningEffort: compat?.supportsReasoningEffort,
			};
		};
		const gpt6 = { maxTokens: 1000, developerRole: false };
		expect(ids.map(pick)).toEqual([
			{ ...gpt6, name: "codex family", store: true, reasoningEffort: false },
			{ ...gpt6, name: "exact", store: false, reasoningEffort: false },
			{ ...gpt6, name: "gpt-6 family", store: true, reasoningEffort: undefined },
		]);
		expect(pick("group/gpt-5-mini")).toMatchObject({
			name: "group/gpt-5-mini",
			developerRole: undefined,
			store: undefined,
			reasoningEffort: undefined,
		});
		expect(pick("group/gpt-5-mini").maxTokens).not.toBe(1000);
	});

	const compatWarning = (key: string) =>
		`Warning: Unknown compat key in ${modelsPath}: providers.custom.${key} (configuration still loaded).`;

	test("warns once for unknown compat keys without disabling models or corrupting JSON output", async () => {
		const compat = { supportsStroe: false, supportsStore: false };
		const models = [{ id: "custom-model", compat }];
		const custom = { baseUrl: "https://example.test/v1", auth: "none", api: "openai-completions", compat, models };
		const content = JSON.stringify({
			providers: { custom: { ...custom, modelOverrides: { "custom-model": { compat } } } },
		});
		await Bun.write(modelsPath, content);
		await registry.refresh("offline");
		const listing = await listModels();
		expect(registry.getError()).toBeUndefined();
		expect(registry.find("custom", "custom-model")?.compatConfig).toMatchObject({
			supportsStore: false,
			supportsStroe: false,
		});
		expect(listing.models).toContainEqual(expect.objectContaining({ id: "custom-model" }));
		expect(listing.stderr.trim().split("\n")).toEqual(
			["compat", "models.0.compat", "modelOverrides.custom-model.compat"].map(at =>
				compatWarning(`${at}.supportsStroe`),
			),
		);

		await registry.refresh("offline");
		await registry.refresh("offline", { refreshCommandCredentials: true });
		// A file-watch reload can change mtime without changing any diagnostics.
		await Bun.write(modelsPath, content);
		const later = new Date(Date.now() + 1000);
		fs.utimesSync(modelsPath, later, later);
		await registry.refresh("offline");
		expect((await listModels()).stderr).toBe("");

		await Bun.write(modelsPath, content.replace("supportsStroe", "supportsStorre"));
		await registry.refresh("offline", { refreshCommandCredentials: true });
		expect((await listModels()).stderr).toBe(`${compatWarning("compat.supportsStorre")}\n`);
	});

	test("warns for nested fixed-field compat keys only, accepting declared keys, open extraBody and extension compat", async () => {
		const nested = { arbitrary: { nested: true } };
		const compat = {
			supportsStore: false,
			supportsSamplingParams: false,
			streamFirstEventTimeoutMs: 0,
			openRouterRouting: { only: ["example"], onyl: ["example"] },
			vercelGatewayRouting: { order: ["example"], oder: [] },
			reasoningEffortMap: { high: "high", hgh: "high" },
			whenThinking: {
				supportsStroe: false,
				reasoningDisableMode: "none-effort",
				extraBody: nested,
				whenThinking: {},
			},
			extraBody: { supportsStroe: false, ...nested },
			defaultLevel: "high",
		};
		await Bun.write(modelsPath, JSON.stringify({ providers: { custom: { compat } } }));
		await registry.refresh("offline");
		const extensionCompat = { supportsStore: false, extensionSpecific: true };
		registry.registerProvider("extension", { compat: extensionCompat, api: "extension-api" });
		expect(registry.getError()).toBeUndefined();
		expect((await listModels()).stderr.trim().split("\n")).toEqual(
			[
				"openRouterRouting.onyl",
				"vercelGatewayRouting.oder",
				"reasoningEffortMap.hgh",
				"whenThinking.supportsStroe",
				"whenThinking.whenThinking",
				"defaultLevel",
			].map(key => compatWarning(`compat.${key}`)),
		);
	});

	test("reports a failed extension provider discovery on stderr and clears it once discovery succeeds (#17925)", async () => {
		const failMarker = path.join(tmpDir, "fail");
		const extPath = path.join(tmpDir, "flow-ext.ts");
		await Bun.write(failMarker, "HTTP 401\nunauthorized");
		await Bun.write(
			extPath,
			`export default function (pi) {
	pi.registerProvider("flow-api", {
		baseUrl: "https://flow.example.test/v1",
		apiKey: "literal-test-key",
		api: "openai-completions",
		fetchDynamicModels: async () => {
			const marker = Bun.file(${JSON.stringify(failMarker)});
			if (await marker.exists()) throw new Error(await marker.text());
			return [${JSON.stringify(dynamicModel("flow-model"))}];
		},
	});
}
`,
		);

		const failed = await listModels([extPath]);
		expect(failed.models).not.toContainEqual(expect.objectContaining({ provider: "flow-api" }));
		expect(failed.stderr).toBe("Warning: flow-api model discovery failed (unavailable): HTTP 401 unauthorized\n");

		fs.rmSync(failMarker);
		const recovered = await listModels([extPath]);
		expect(recovered.models).toContainEqual(expect.objectContaining({ provider: "flow-api", id: "flow-model" }));
		expect(recovered.stderr).toBe("");
	});

	test("a forced refresh reports why Beijing Token Plan discovery fell back to bundled models", async () => {
		const provider = "alibaba-token-plan";
		for (const suffix of ["first", "second", "third"]) {
			await authStorage.credentials.set(provider, {
				type: "api_key",
				key: serializeAlibabaTokenPlanCredential(`sk-sp-X.${suffix}`, "", ALIBABA_TOKEN_PLAN_CN_BASE_URL),
				source: "login",
			});
		}
		const urls: string[] = [];
		let rejectDiscovery = true;
		registry = new ModelRegistry(authStorage, modelsPath, {
			cacheDbPath: ":memory:",
			fetch: async input => {
				const url = String(input);
				urls.push(url);
				return rejectDiscovery || url !== `${ALIBABA_TOKEN_PLAN_CN_BASE_URL}/models`
					? new Response(null, { status: 401 })
					: Response.json({ data: [{ id: "qwen-auto" }] });
			},
		});

		await registry.refreshProvider(provider, "online");
		const failed = await listModels([], "refresh");
		const bundled = failed.models.filter(model => model.provider === provider);
		expect(bundled).toContainEqual(expect.objectContaining({ id: "qwen3.7-plus" }));
		expect(bundled).not.toContainEqual(expect.objectContaining({ id: "qwen-auto" }));
		expect(urls).toEqual([`${ALIBABA_TOKEN_PLAN_CN_BASE_URL}/models`]);
		expect(failed.stderr).toContain("alibaba-token-plan model discovery failed");
		expect(failed.stderr).toContain("HTTP 401");

		rejectDiscovery = false;
		await registry.refreshProvider(provider, "online");
		const recovered = await listModels([], "refresh");
		expect(recovered.models).toContainEqual(expect.objectContaining({ provider, id: "qwen-auto" }));
		expect(recovered.stderr).toBe("");
	});

	test("keeps an authHeader extension provider's cached catalog when a forced refresh fails (#18227)", async () => {
		// The launches below read the catalog this one caches, so all of them use the cache file beside modelsPath.
		registry = new ModelRegistry(authStorage, modelsPath);
		let fail = false;
		const register = (target: ModelRegistry) =>
			target.registerProvider(
				"auth-ext",
				{
					baseUrl: "https://auth-ext.example.test/v1",
					apiKey: "literal-test-key",
					authHeader: true,
					api: "openai-completions",
					fetchDynamicModels: async () => {
						if (fail) throw new Error("HTTP 503");
						return [dynamicModel("auth-model")];
					},
				},
				"ext://auth-ext",
			);
		register(registry);
		await registry.refreshProvider("auth-ext", "online");
		expect(registry.find("auth-ext", "auth-model")).toBeDefined();

		// Each step runs in a fresh registry, as separate `omp` invocations do.
		fail = true;
		const failedRefresh = new ModelRegistry(authStorage, modelsPath);
		register(failedRefresh);
		await failedRefresh.refreshProvider("auth-ext", "online");
		const kept = failedRefresh.find("auth-ext", "auth-model");
		expect(await kept?.resolveHeaders?.()).toEqual({ Authorization: "Bearer literal-test-key" });

		const nextLaunch = new ModelRegistry(authStorage, modelsPath);
		register(nextLaunch);
		await nextLaunch.refreshRuntimeProviders();
		expect(nextLaunch.find("auth-ext", "auth-model")).toBeDefined();
	});

	test("awaitBackgroundRefresh settles at once when idle and waits out the single deduplicated in-flight refresh, even a failing one", async () => {
		expect(await settlesWithin(registry.awaitBackgroundRefresh(), 1)).toBe(true);

		const first = Promise.withResolvers<void>();
		const refreshSpy = vi.spyOn(registry, "refresh").mockReturnValue(first.promise);
		registry.refreshInBackground();
		registry.refreshInBackground();
		await Promise.resolve();
		expect(refreshSpy).toHaveBeenCalledTimes(1);

		const awaiting = registry.awaitBackgroundRefresh();
		expect(await settlesWithin(awaiting, 5)).toBe(false);
		first.resolve();
		await awaiting;

		// The settled refresh is cleared: awaiting is a no-op again and a new call starts a fresh refresh.
		expect(await settlesWithin(registry.awaitBackgroundRefresh(), 1)).toBe(true);
		const second = Promise.withResolvers<void>();
		refreshSpy.mockReturnValue(second.promise);
		registry.refreshInBackground();
		await Promise.resolve();
		expect(refreshSpy).toHaveBeenCalledTimes(2);
		// A rejected refresh is swallowed: awaiters still resolve.
		second.reject(new Error("synthetic discovery failure"));
		await registry.awaitBackgroundRefresh();
	});

	test("getApiKeyAndHeaders reports a missing key, maps auth failures, and returns the key with provider headers", async () => {
		const model = { provider: "test", id: "test-model" } as Model<Api>;
		expect(await registry.getApiKeyAndHeaders(model)).toEqual({ ok: false, error: 'No API key found for "test"' });

		const getApiKey = vi.spyOn(registry, "getApiKey").mockRejectedValue(new Error("auth failed"));
		expect(await registry.getApiKeyAndHeaders(model)).toEqual({ ok: false, error: "auth failed" });

		getApiKey.mockResolvedValue("test-key");
		vi.spyOn(registry, "getProviderHeaders").mockResolvedValue({ "x-test": "value" });
		expect(await registry.getApiKeyAndHeaders(model)).toEqual({
			ok: true,
			apiKey: "test-key",
			headers: { "x-test": "value" },
		});
	});
});
