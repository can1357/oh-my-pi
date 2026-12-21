import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { isJudgmentApi } from "@oh-my-pi/pi-ai/judgment";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { litellmModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { parseModelPattern, tryResolveStartupModelRole } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

const probePath = path.join(import.meta.dir, "fixtures", "model-registry-construction-build-probe.ts");
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const providerConfig = {
	api: "openai-completions",
	baseUrl: "https://example.invalid/v1",
	apiKey: "test-key",
} satisfies ProviderConfigInput;
const textModel = {
	reasoning: false,
	input: ["text"] as ["text"],
	cost: zeroCost,
	contextWindow: 8192,
	maxTokens: 1024,
};
const key = (model: Model<Api>) => `${model.provider}\0${model.id}`;

function nativeJudgeFixture(provider: string): Model<"typesafe"> {
	return buildModel({
		...textModel,
		id: "cache-only-startup-judge",
		name: "Startup Judge",
		provider,
		api: "typesafe",
		kind: "judge",
		baseUrl: "https://example.invalid/",
	});
}

describe("ModelRegistry lazy bundled composition", () => {
	const cleanup: Array<() => unknown> = [];
	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
	});
	const track = <T extends { mockRestore(): void }>(spy: T): T => {
		cleanup.push(() => spy.mockRestore());
		return spy;
	};

	async function fixtureDir(name: string) {
		const tempDir = TempDir.createSync(`model-registry-${name}-`);
		cleanup.push(() => tempDir.remove().catch(() => {}));
		const dir = tempDir.path();
		const authDbPath = path.join(dir, "auth.db");
		const authStorage = await AuthStorage.create(authDbPath);
		cleanup.push(() => authStorage.close());
		return { dir, authDbPath, authStorage };
	}

	/** Masks env credentials so only runtime keys and stored logins count as available. */
	async function startupJudgeFixture(options?: { nativeOverride?: boolean; unreadableCache?: boolean }) {
		const { dir, authDbPath, authStorage } = await fixtureDir("startup-judge");
		const cacheDbPath = options?.unreadableCache ? dir : path.join(dir, "models.db");
		const modelsPath = path.join(dir, "models.yml");
		const source = authStorage.keys.source.bind(authStorage.keys);
		track(
			spyOn(authStorage.keys, "source").mockImplementation((provider, authOptions) => {
				const auth = source(provider, authOptions);
				return auth?.kind === "env" ? undefined : auth;
			}),
		);
		const provider = "startup-judge-probe";
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					[provider]: {
						api: "openai-completions",
						baseUrl: "http://127.0.0.1:8998/v1",
						auth: "none",
						models: [{ id: "fixture-chat", name: "Fixture Chat" }],
						...(options?.nativeOverride && {
							modelOverrides: { "fixture-chat": { api: "typesafe", kind: "judge" } },
						}),
					},
				},
			}),
		);
		const settings = Settings.isolated();
		const registry = new ModelRegistry(authStorage, modelsPath, { settings, cacheDbPath });
		return { authDbPath, authStorage, cacheDbPath, provider, registry, settings };
	}

	const canRuleOut = (registry: ModelRegistry) => registry.canRuleOutNativeJudgeAtStartup(isJudgmentApi);
	const availableApi = (registry: ModelRegistry, match: (model: Model<Api>) => boolean) =>
		registry.getAvailable("all").find(match)?.api;

	test("construction does not materialize bundled or cached models", async () => {
		const proc = Bun.spawn([process.execPath, probePath], {
			cwd: path.join(import.meta.dir, "../../.."),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		expect(JSON.parse(stdout)).toEqual({ buildCalls: 0 });
	});

	test("rules out native judges unless an available provider has an uninspected compatible cache", async () => {
		const { registry, authStorage, cacheDbPath, settings } = await startupJudgeFixture();
		// `local` and `web` are still available; a keyless runner is not a native judge.
		expect(await canRuleOut(registry)).toBe(true);
		const cached = nativeJudgeFixture("anthropic");
		writeModelCache("anthropic", 1, [cached], true, "", cacheDbPath);
		expect(await canRuleOut(registry)).toBe(true);
		authStorage.keys.setRuntime("anthropic", "test-key");
		expect(await canRuleOut(registry)).toBe(false);
		expect(availableApi(registry, model => model.id === cached.id)).toBe("typesafe");
		cfgDisabledProviders.set(settings, ["anthropic"]);
		expect(await canRuleOut(registry)).toBe(true);
	});

	test("accounts for a newly logged-in, cache-only judge outside the loaded provider roster", async () => {
		const { registry, authStorage, authDbPath, cacheDbPath } = await startupJudgeFixture();
		const apiKey = "litellm-test-key";
		const cacheProviderId = litellmModelManagerOptions({ apiKey }).cacheProviderId;
		if (!cacheProviderId) throw new Error("LiteLLM must define a cache namespace");
		const cached = nativeJudgeFixture("litellm");
		writeModelCache(cacheProviderId, Date.now(), [cached], true, "", cacheDbPath);
		const peek = track(spyOn(authStorage.keys, "peek"));
		expect(await canRuleOut(registry)).toBe(true);
		expect(registry.find("litellm", cached.id)).toBeUndefined();

		const externalAuth = await AuthStorage.create(authDbPath);
		cleanup.push(() => externalAuth.close());
		await externalAuth.credentials.set("litellm", { type: "api_key", key: apiKey, source: "login" });
		expect(await canRuleOut(registry)).toBe(false);
		// Once the poll has adopted the login, the account namespace is still unknown.
		expect(await canRuleOut(registry)).toBe(false);
		expect(peek).not.toHaveBeenCalled();

		await registry.hydrateCredentialScopedModelCaches(new Set(["litellm"]));
		expect(availableApi(registry, model => model.id === cached.id)).toBe("typesafe");
	});

	test("leaves native-judge API overrides and unreadable cache contents to the full resolver", async () => {
		const overridden = await startupJudgeFixture({ nativeOverride: true });
		expect(await canRuleOut(overridden.registry)).toBe(false);
		expect(availableApi(overridden.registry, model => model.provider === overridden.provider)).toBe("typesafe");
		expect(await canRuleOut((await startupJudgeFixture({ unreadableCache: true })).registry)).toBe(false);
	});

	test("does not mistake an OAuth catalog modifier's bootstrap chat row for the live roster", async () => {
		const { registry, authStorage } = await startupJudgeFixture();
		const provider = "startup-judge-projection";
		const sourceId = "ext://startup-judge-projection";
		const judge = nativeJudgeFixture(provider);
		let calls = 0;
		const access = { access: "test-access", refresh: "test-refresh", expires: Date.now() + 60_000 };
		registry.registerProvider(
			provider,
			{
				api: "openai-completions",
				baseUrl: "https://example.invalid/v1",
				models: [{ ...textModel, id: "bootstrap", name: "Bootstrap" }],
				oauth: {
					name: "Startup Judge Projection",
					login: async () => access,
					refreshToken: async credentials => credentials,
					getApiKey: credentials => credentials.access,
					modifyModels: models => {
						calls++;
						return models.map(model => (model.provider === provider ? judge : model));
					},
				},
			},
			sourceId,
		);
		cleanup.push(() => registry.clearSourceRegistrations(sourceId));
		expect(await canRuleOut(registry)).toBe(true);
		await authStorage.credentials.set(provider, { type: "oauth", ...access });
		expect(await canRuleOut(registry)).toBe(false);
		expect(calls).toBe(0);
		expect(availableApi(registry, model => model.provider === provider)).toBe("typesafe");
	});

	test.each([false, true])(
		"background refresh tracks startup cache replay even after a replay error (refresh already queued: %s)",
		async alreadyQueued => {
			const { registry } = await startupJudgeFixture();
			const previous = Promise.withResolvers<void>();
			const offline = Promise.withResolvers<void>();
			const enteredOffline = Promise.withResolvers<void>();
			const online = Promise.withResolvers<void>();
			const enteredOnline = Promise.withResolvers<void>();
			cleanup.push(() => [previous, offline, online].forEach(gate => gate.resolve()));
			const refresh = track(
				spyOn(registry, "refresh").mockImplementation(() => {
					enteredOnline.resolve();
					return online.promise;
				}),
			);
			if (alreadyQueued) {
				refresh.mockImplementationOnce(() => previous.promise);
				registry.refreshInBackground();
			}
			let initialSettled = false;
			const initial = registry.awaitInitialBackgroundRefresh().then(() => {
				initialSettled = true;
			});
			registry.refreshInBackgroundAfterStartup(async () => {
				enteredOffline.resolve();
				await offline.promise;
			});
			const completion = registry.awaitBackgroundRefresh();

			expect(registry.isBackgroundRefreshPending()).toBe(true);
			previous.resolve();
			await enteredOffline.promise;
			expect(initialSettled).toBe(false);
			offline.reject(new Error("Offline replay failed"));
			await enteredOnline.promise;
			expect(registry.isBackgroundRefreshPending()).toBe(true);
			expect(initialSettled).toBe(false);
			online.resolve();
			await Promise.all([initial, completion]);
			expect(registry.isBackgroundRefreshPending()).toBe(false);
		},
	);

	test.each(["literal-id", "registration"] as const)("startup role fallback identifies %s", async reason => {
		const { dir, authStorage } = await fixtureDir("role-fallback");
		const [provider, competitor] = ["role-fixture", "other-fixture"];
		const pattern = `${provider}/example:high`;
		const configPath = path.join(dir, "models.yml");
		const config = {
			api: "openai-completions" as const,
			baseUrl: "https://example.invalid/v1",
			auth: "none" as const,
			models: [{ id: "example", name: "Example" }],
		};
		const competitorId = reason === "literal-id" ? pattern : "other";
		await Bun.write(
			configPath,
			JSON.stringify({
				providers: {
					[provider]: config,
					[competitor]: { ...config, models: [{ id: competitorId, name: "Other" }] },
				},
			}),
		);
		const registry = new ModelRegistry(authStorage, configPath, { settings: Settings.isolated() });
		if (reason === "registration") registry.registerProvider(competitor, { baseUrl: config.baseUrl });
		const timing = track(spyOn(logger, "time"));
		const result = await tryResolveStartupModelRole({ provider, pattern }, registry, undefined, () =>
			registry.hydrateCredentialScopedModelCaches(new Set([competitor])),
		);
		expect(result).toBeUndefined();
		const label = reason === "literal-id" ? "collision:literal-id" : "conservative:registration";
		expect(timing).toHaveBeenCalledWith(`resolveDefaultModelRole:scope:${label}:${competitor}`);
		const pool = registry.getAvailableForProviders(new Set([provider, competitor]));
		expect(parseModelPattern(pattern, pool).model?.provider).toBe(reason === "literal-id" ? competitor : provider);
	});

	test("resolves a configured effort with a synthesized competitor roster that cannot shadow it", async () => {
		const { authStorage, provider, registry } = await startupJudgeFixture();
		authStorage.keys.setRuntime("cursor", "test-key");
		const pattern = `${provider}/fixture-chat:high`;
		const result = await tryResolveStartupModelRole({ provider, pattern }, registry, undefined, async () => {});
		const full = parseModelPattern(pattern, registry.getAvailable());
		expect(result?.model?.id).toBe("fixture-chat");
		expect(result?.model?.provider).toBe(full.model?.provider);
		expect(result?.thinkingLevel).toBe(full.thinkingLevel);
	});

	test("scoped snapshots retain live availability and cannot be mutated through returned arrays", async () => {
		const { dir, authStorage } = await fixtureDir("scoped-snapshot");
		const settings = Settings.isolated();
		const registry = new ModelRegistry(authStorage, path.join(dir, "models.yml"), { settings });
		const provider = "snapshot-fixture";
		const providers = new Set([provider]);
		const ids = (kind?: "all") => registry.getAvailableForProviders(providers, kind).map(model => model.id);
		const definition = { ...textModel, id: "first", name: "First" };
		const register = (baseUrl: string, model: typeof definition) =>
			registry.registerProvider(provider, {
				api: "openai-completions",
				baseUrl,
				apiKey: "test-key",
				models: [model],
			});
		register("https://example.invalid/v1", definition);
		const first = registry.getAvailableForProviders(providers, "all");
		expect(first.map(model => model.id)).toEqual(["first"]);
		expect(registry.find(provider, "first")).toBe(first[0]);
		first.length = 0;
		expect(ids("all")).toEqual(["first"]);
		cfgDisabledProviders.set(settings, [provider]);
		expect(ids()).toEqual([]);
		cfgDisabledProviders.set(settings, []);
		expect(ids()).toEqual(["first"]);

		register("https://example.invalid/v2", { ...definition, id: "second", contextWindow: 16384 });
		expect(registry.find(provider, "first")).toBeUndefined();
		const [second] = registry.getAvailableForProviders(providers);
		expect(ids()).toEqual(["second"]);
		expect(second).toMatchObject({ contextWindow: 16384, baseUrl: "https://example.invalid/v2" });
		expect(registry.find(provider, "second")).toBe(second);
	});

	test("reordering a full catalog result leaves warm provider listings in catalog order", async () => {
		const { dir, authStorage } = await fixtureDir("catalog-order");
		const registry = new ModelRegistry(authStorage, path.join(dir, "models.yml"), {
			settings: Settings.isolated(),
			cacheDbPath: ":memory:",
		});
		const provider = "catalog-order";
		registry.registerProvider(provider, {
			...providerConfig,
			models: [
				{ ...textModel, id: "first", name: "First" },
				{ ...textModel, id: "second", name: "Second" },
			],
		});
		const catalog = registry.getAll("all");
		const scope = new Set([provider]);
		const expected = registry.getAvailableForProviders(scope, "all");
		expect(expected.map(model => model.id)).toEqual(["first", "second"]);

		catalog.reverse();
		expect(registry.getAvailableForProviders(new Set([provider, "missing-scope"]), "all")).toEqual(expected);
		expect(registry.getProviderModels(provider)).toEqual(expected);
		expect(registry.getAvailableForProviders(scope, "all")).toEqual(expected);
		expect(registry.getAll("all").filter(model => model.provider === provider)).toEqual(expected);
	});

	test("warm provider listings skip unrelated rows and keep credentials and model kinds live", async () => {
		const { dir, authStorage } = await fixtureDir("full-scope");
		const settings = Settings.isolated();
		const registry = new ModelRegistry(authStorage, path.join(dir, "models.yml"), {
			settings,
			cacheDbPath: ":memory:",
		});
		const provider = "full-scope";
		const scope = new Set([" Full-Scope ", provider, " "]);
		registry.registerProvider(provider, {
			...providerConfig,
			models: [
				{ ...textModel, id: "tiny", name: "Tiny", kind: "tiny" },
				{ ...textModel, id: "chat", name: "Chat" },
			],
		});
		registry.registerProvider("unrelated", {
			...providerConfig,
			models: [{ ...textModel, id: "other", name: "Other" }],
		});
		const full = registry.getAll("all");
		const expected = full.filter(model => model.provider === provider);
		const unrelated = registry.find("unrelated", "other")!;
		let reads = 0;
		Object.defineProperty(unrelated, "provider", {
			get() {
				reads++;
				return "unrelated";
			},
		});

		const listed = registry.getProviderModels(" FULL-SCOPE ");
		expect(listed).toEqual(expected);
		listed.length = 0;
		expect(registry.getAvailableForProviders(scope).map(model => model.id)).toEqual(["chat"]);
		expect(registry.getAvailableForProviders(scope, "tiny").map(model => model.id)).toEqual(["tiny"]);
		const available = registry.getAvailableForProviders(scope, "all");
		expect(available).toEqual(expected);
		available.length = 0;
		expect(registry.getAvailableForProviders(new Set())).toEqual([]);
		expect(registry.getAvailableForProviders(new Set(["missing-scope"]))).toEqual([]);
		expect(registry.getProviderModels("missing-scope")).toEqual([]);
		expect(reads).toBe(0);

		cfgDisabledProviders.set(settings, [provider]);
		expect(registry.getAvailableForProviders(scope, "all")).toEqual([]);
		expect(registry.getProviderModels(provider)).toEqual(expected);
		cfgDisabledProviders.set(settings, []);
		authStorage.keys.removeConfig(provider);
		expect(registry.getAvailableForProviders(scope)).toEqual([]);
		authStorage.keys.setRuntime(provider, "new-key");
		expect(registry.getAvailableForProviders(scope)[0]).toBe(registry.find(provider, "chat")!);

		registry.registerProvider(provider, {
			...providerConfig,
			models: [{ ...textModel, id: "replacement", name: "Replacement" }],
		});
		registry.registerProvider("Full-Scope", {
			...providerConfig,
			models: [{ ...textModel, id: "other-spelling", name: "Other spelling" }],
		});
		authStorage.keys.removeConfig("Full-Scope");
		expect(registry.getProviderModels(provider).map(model => model.id)).toEqual(["replacement", "other-spelling"]);
		expect(registry.getAvailableForProviders(scope).map(model => model.id)).toEqual(["replacement"]);
	});

	test.each(["lazy", "full"])("policy refresh invalidates %s catalogs after models config edits", async mode => {
		const { dir, authStorage } = await fixtureDir("scoped-refresh");
		const configPath = path.join(dir, "models.json");
		const writeConfig = (name: string, contextWindow: number) =>
			Bun.write(
				configPath,
				JSON.stringify({
					providers: {
						"refresh-fixture": {
							api: "openai-completions",
							baseUrl: "https://example.invalid/v1",
							apiKey: "test-key",
							models: [{ id: "fixture", name, contextWindow, maxTokens: 1024 }],
						},
					},
				}),
			);
		await writeConfig("Before", 8192);
		const registry = new ModelRegistry(authStorage, configPath, {
			settings: Settings.isolated(),
			cacheDbPath: ":memory:",
		});
		const providers = new Set(["refresh-fixture"]);
		const read = () => {
			if (mode === "full") registry.getAll("all");
			return registry.getAvailableForProviders(providers)[0];
		};
		const before = read();
		expect(before.name).toBe("Before");
		expect(registry.find("refresh-fixture", "FIXTURE")).toBe(before);
		expect(registry.find("refresh-fixture", "fixture")).toBe(before);
		await writeConfig("After", 16384);
		await registry.reapplyModelPolicies();
		const after = read();
		expect(after).toMatchObject({ name: "After", contextWindow: 16384 });
		expect(after).not.toBe(before);
		expect(registry.find("refresh-fixture", "fixture")).toBe(after);
		expect(registry.getProviderModels("refresh-fixture")[0]).toBe(after);
	});

	test("a scoped listing follows replaced overlays, new providers and newly available credentials", async () => {
		const { dir, authStorage } = await fixtureDir("scoped-registration");
		const registry = new ModelRegistry(authStorage, path.join(dir, "models.yml"));
		const providers = new Set(["scoped-a", "scoped-b", "scoped-c"]);
		const register = (provider: string, id: string) =>
			registry.registerProvider(provider, {
				api: "openai-completions",
				apiKey: "test-key",
				baseUrl: "https://example.invalid/v1",
				models: [{ ...textModel, id, name: id }],
			});
		const ids = () => registry.getAvailableForProviders(providers).map(model => model.id);
		register("scoped-a", "old");
		register("scoped-b", "unchanged");
		expect(ids()).toEqual(["old", "unchanged"]);
		register("scoped-a", "replacement");
		expect(ids().sort()).toEqual(["replacement", "unchanged"]);
		register("scoped-c", "newly-available");
		authStorage.keys.removeConfig("scoped-c");
		expect(ids().sort()).toEqual(["replacement", "unchanged"]);
		authStorage.keys.setRuntime("scoped-c", "test-key");
		expect(ids().sort()).toEqual(["newly-available", "replacement", "unchanged"]);
	});

	test("query order preserves ordering, snapshots, and model identity", async () => {
		const createRegistry = async (name: string, maskTypeSafeEnvAuth = false) => {
			const { dir, authStorage } = await fixtureDir(`lazy-${name}`);
			authStorage.keys.setRuntime("anthropic", "test-key");
			if (maskTypeSafeEnvAuth) {
				const source = authStorage.keys.source.bind(authStorage.keys);
				track(
					spyOn(authStorage.keys, "source").mockImplementation((provider, options) =>
						provider === "typesafe" ? undefined : source(provider, options),
					),
				);
			}
			return new ModelRegistry(authStorage, path.join(dir, "models.yml"));
		};
		const sonnet = (models: readonly Model<Api>[]) =>
			models.find(model => model.provider === "anthropic" && model.id === "claude-sonnet-4-5");
		const expectSameObjects = (models: readonly Model<Api>[], all: readonly Model<Api>[]) => {
			const allByKey = new Map(all.map(model => [key(model), model]));
			for (const model of models) expect(allByKey.get(key(model))).toBe(model);
		};

		const scoped = await createRegistry("scoped-first", true);
		const scopedProviders = new Set(["anthropic", "local", "web", "typesafe"]);
		const startupPool = scoped.getAvailableForProviders(scopedProviders);
		expect(startupPool.some(model => model.provider === "anthropic")).toBe(true);
		expect(startupPool.every(model => modelKind(model) === "chat")).toBe(true);
		const scopedAllKinds = scoped.getAvailableForProviders(scopedProviders, "all");
		expect(scopedAllKinds).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ provider: "local", kind: "tiny" }),
				expect.objectContaining({ provider: "web", kind: "search" }),
			]),
		);
		expect(scopedAllKinds.some(model => model.provider === "typesafe")).toBe(false);

		const findFirst = await createRegistry("find-first");
		const foundBeforeAll = findFirst.find("anthropic", "claude-sonnet-4-5");
		const availableBeforeAll = findFirst.getAvailable();
		const availableAgain = findFirst.getAvailable();
		expect(availableAgain).not.toBe(availableBeforeAll);
		availableAgain.forEach((model, index) => expect(model).toBe(availableBeforeAll[index]));
		expect(availableAgain).toHaveLength(availableBeforeAll.length);
		const allAfterSelective = findFirst.getAll();
		expect(findFirst.getAll()).toBe(allAfterSelective);
		expect(foundBeforeAll).toBeTruthy();
		expect(foundBeforeAll).toBe(sonnet(allAfterSelective));
		expect(foundBeforeAll).toBe(sonnet(availableBeforeAll));
		expectSameObjects(availableBeforeAll, allAfterSelective);

		const allFirst = await createRegistry("all-first");
		const allBeforeSelective = allFirst.getAll();
		const availableAfterAll = allFirst.getAvailable();
		expect(allFirst.find("anthropic", "claude-sonnet-4-5")).toBe(sonnet(allBeforeSelective));
		expect(allFirst.getAll()).toBe(allBeforeSelective);
		expectSameObjects(availableAfterAll, allBeforeSelective);
		expect(allBeforeSelective.map(key)).toEqual(allAfterSelective.map(key));
		expect(availableAfterAll.map(key)).toEqual(availableBeforeAll.map(key));
	});
});
