import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { type Api, type AuthStorage, Effort, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	formatModelString,
	formatModelStringWithRouting,
	resolveDisabledModelKeys,
	resolveModelScope,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import {
	cfgDisabledModels,
	cfgEnabledModels,
	cfgModelProviderOrder,
} from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildSessionOptions,
	rebuildScopedModels,
	rebuildScopedModelsAfterDiscovery,
	resolveScopedModels,
	type ScopedModelSink,
	toSessionScopedModels,
	watchScopedModelSettings,
} from "@oh-my-pi/pi-coding-agent/main";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

function model(id: string): Model<Api> {
	return buildModel({
		id,
		name: id,
		api: "anthropic-messages",
		provider: "prov",
		baseUrl: "https://example.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	});
}

/** Mutable stand-in for {@link ModelRegistry}: `available` grows to mimic provider discovery. */
class FakeRegistry {
	available: Model<Api>[];
	discoverableProviders = ["prov"];
	refreshCalls = 0;
	onRefresh: (() => void) | undefined;
	constructor(initial: Model<Api>[], onRefresh?: () => void) {
		this.available = initial;
		this.onRefresh = onRefresh;
	}
	getAvailable(): Model<Api>[] {
		return this.available;
	}
	getDiscoverableProviders(): string[] {
		return this.discoverableProviders;
	}
	async refresh(): Promise<void> {
		this.refreshCalls += 1;
		this.onRefresh?.();
	}
	async awaitBackgroundRefresh(): Promise<void> {
		this.onRefresh?.();
	}
	reapplyModelPolicies(): Promise<void> {
		return this.refresh();
	}
}

class FakeSession implements ScopedModelSink {
	isDisposed = false;
	scopedModels: ReadonlyArray<{ model: Model; thinkingLevel?: ThinkingLevel }>;
	setCalls = 0;
	disposers: Array<() => void> = [];
	constructor(initial: ReadonlyArray<{ model: Model; thinkingLevel?: ThinkingLevel }>) {
		this.scopedModels = initial;
	}
	setScopedModels(scopedModels: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>): void {
		this.setCalls += 1;
		this.scopedModels = scopedModels;
	}
	addDisposer(dispose: () => void): void {
		this.disposers.push(dispose);
	}
}

/** A sink whose public scope is the filtered view, like AgentSession's live getter. */
class FilteredSession implements ScopedModelSink {
	isDisposed = false;
	setCalls = 0;
	disposers: Array<() => void> = [];
	#raw: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;
	readonly #settings: Settings;
	constructor(initial: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>, settings: Settings) {
		this.#raw = [...initial];
		this.#settings = settings;
	}
	get scopedModels(): ReadonlyArray<{ model: Model; thinkingLevel?: ThinkingLevel }> {
		const disabled = resolveDisabledModelKeys(
			this.#raw.map(entry => entry.model),
			cfgDisabledModels.get(this.#settings),
		);
		return this.#raw.filter(entry => !disabled.has(formatModelString(entry.model)));
	}
	setScopedModels(scopedModels: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>): void {
		this.setCalls += 1;
		this.#raw = scopedModels;
	}
	addDisposer(dispose: () => void): void {
		this.disposers.push(dispose);
	}
	get raw(): ReadonlyArray<{ model: Model; thinkingLevel?: ThinkingLevel }> {
		return this.#raw;
	}
}

async function startupScope(patterns: string[], registry: FakeRegistry, settings: Settings) {
	return toSessionScopedModels(await resolveModelScope(patterns, registry, undefined, settings), settings);
}

const ids = (session: FakeSession) => session.scopedModels.map(entry => entry.model.id);

describe("watchScopedModelSettings", () => {
	/** Start watching, apply `change`, let the settings listener run, then dispose the watcher. */
	async function watch(session: FakeSession, registry: FakeRegistry, settings: Settings, change: () => void) {
		watchScopedModelSettings(session, parseArgs([]), registry, settings);
		try {
			change();
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
		} finally {
			for (const dispose of session.disposers) dispose();
		}
	}

	it("clears the stored scope when the configured scope is removed", async () => {
		const settings = Settings.isolated({ disabledModels: ["prov/a"] });
		cfgEnabledModels.set(settings, ["prov/a"]);
		const a = model("a");
		const session = new FilteredSession([{ model: a }], settings);
		expect(session.scopedModels).toEqual([]);

		await watch(session, new FakeRegistry([a, model("b")]), settings, () => cfgEnabledModels.set(settings, []));

		expect(session.raw).toEqual([]);
		expect(session.setCalls).toBe(1);
	});

	it("replaces the scope when an enabled model changes only its upstream pin", async () => {
		const source = "openrouter/z-ai/glm-4.7@sambanova";
		const target = "openrouter/z-ai/glm-4.7@cerebras";
		const settings = Settings.isolated();
		cfgEnabledModels.set(settings, [source]);
		const registry = new FakeRegistry([getBundledModel("openrouter", "z-ai/glm-4.7")!]);
		const session = new FakeSession(await startupScope([source], registry, settings));
		const routed = () => session.scopedModels.map(entry => formatModelStringWithRouting(entry.model));
		expect(routed()).toEqual([source]);

		await watch(session, registry, settings, () => cfgEnabledModels.set(settings, [target]));
		expect(session.setCalls).toBe(1);
		expect(routed()).toEqual([target]);
	});

	it("re-resolves an enabledModels role alias when the role is reassigned", async () => {
		const settings = Settings.isolated({ enabledModels: ["@slow"] });
		settings.setModelRole("slow", "prov/a");
		const registry = new FakeRegistry([model("a"), model("b")]);
		const session = new FakeSession(await startupScope(["@slow"], registry, settings));
		expect(ids(session)).toEqual(["a"]);

		await watch(session, registry, settings, () => settings.setModelRole("slow", "prov/b"));
		expect(ids(session)).toEqual(["b"]);
	});

	it("updates the cycling scope when provider preference changes an enabled model", async () => {
		const id = "anthropic/claude-preset-fixture";
		const settings = Settings.isolated({ enabledModels: [id], modelProviderOrder: ["openrouter"] });
		const registry = new FakeRegistry(
			["openrouter", "vercel-ai-gateway"].map(provider => ({ ...model(id), provider })),
		);
		const session = new FakeSession(await startupScope([id], registry, settings));
		const providers = () => session.scopedModels.map(entry => entry.model.provider);
		expect(providers()).toEqual(["openrouter"]);

		await watch(session, registry, settings, () => cfgModelProviderOrder.override(settings, ["vercel-ai-gateway"]));
		expect(providers()).toEqual(["vercel-ai-gateway"]);
	});

	it("filters disabledModels out of the startup scope", async () => {
		const settings = Settings.isolated({ enabledModels: ["prov/a", "prov/b"], disabledModels: ["prov/b"] });
		const registry = new FakeRegistry([model("a"), model("b")]);
		const scoped = await resolveScopedModels(parseArgs([]), registry, settings);
		expect(scoped.map(entry => entry.model.id)).toEqual(["a"]);
	});

	it("removes a model from the scope when disabledModels disables it live", async () => {
		const settings = Settings.isolated({ enabledModels: ["prov/a", "prov/b"] });
		const registry = new FakeRegistry([model("a"), model("b")]);
		const session = new FakeSession(await startupScope(["prov/a", "prov/b"], registry, settings));
		expect(ids(session)).toEqual(["a", "b"]);

		await watch(session, registry, settings, () => cfgDisabledModels.set(settings, ["prov/a"]));
		expect(ids(session)).toEqual(["b"]);
	});

	it("filters synthesized variants denied by pattern out of the startup scope", async () => {
		const settings = Settings.isolated({
			enabledModels: ["openrouter/vendor/model:nitro"],
			disabledModels: ["openrouter/*:nitro"],
		});
		const base = buildModel({
			id: "vendor/model",
			name: "vendor/model",
			api: "openai-completions",
			provider: "openrouter",
			baseUrl: "https://example.com",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
		});
		const registry = new FakeRegistry([base]);
		const scoped = await resolveScopedModels(parseArgs([]), registry, settings);
		expect(scoped).toEqual([]);
	});
});

describe("rebuilding the scope once more models are available", () => {
	const AB = ["prov/a", "prov/b"];
	const discovery = rebuildScopedModelsAfterDiscovery;
	const login = rebuildScopedModels;
	// Defaults: startup scope `prov/a,prov/b` resolved while only `a` existed, then `b` appeared.
	it.each<{
		label: string;
		rebuild?: typeof rebuildScopedModels;
		enabled?: string[];
		argv?: string[];
		startup?: string[];
		before?: string;
		after?: string;
		expected?: string;
		setCalls?: number;
		disposed?: boolean;
	}>([
		{ label: "discovery adds an enabledModels model that materialized late", enabled: AB },
		{ label: "discovery adds nothing matching", enabled: AB, before: "a b", after: "a b c", setCalls: 0 },
		// `prov/b` matched nothing at startup, so the session initially looked unscoped.
		{
			label: "discovery activates a scope that resolved empty",
			enabled: ["prov/b"],
			startup: ["prov/b"],
			expected: "b",
		},
		{ label: "discovery re-resolves an explicit --models scope", argv: ["--models", "prov/a,prov/b"] },
		{ label: "discovery skips a disposed session", enabled: AB, expected: "a", setCalls: 0, disposed: true },
		{
			label: "login adds a newly allowed model to an explicit --models scope",
			rebuild: login,
			argv: ["--models", "prov/a,prov/b"],
		},
		{
			label: "login keeps a new model outside the explicit CLI scope",
			rebuild: login,
			enabled: ["prov/*"],
			argv: ["--models", "prov/a"],
			startup: ["prov/a"],
			expected: "a",
		},
		{
			label: "login uses the current enabledModels scope without a CLI scope",
			rebuild: login,
			enabled: AB,
			startup: ["prov/a"],
		},
	])(
		"$label",
		async ({
			rebuild = discovery,
			enabled,
			argv = [],
			startup = AB,
			before = "a",
			after = "a b",
			expected = "a b",
			setCalls = 1,
			disposed = false,
		}) => {
			const settings = Settings.isolated(enabled ? { enabledModels: enabled } : {});
			const registry = new FakeRegistry(before.split(" ").map(model));
			const session = new FakeSession(await startupScope(startup, registry, settings));
			session.isDisposed = disposed;

			registry.available = after.split(" ").map(model);
			await rebuild(session, parseArgs(argv), registry, settings);

			expect(ids(session)).toEqual(expected.split(" "));
			if (rebuild === discovery) expect(session.setCalls).toBe(setCalls);
		},
	);
});

it("resolveScopedModels refreshes a collapsed all-discovery --models scope before session model selection", async () => {
	const registry = new FakeRegistry([], () => {
		registry.available = [model("b")];
	});
	const scoped = await resolveScopedModels(parseArgs(["--models", "prov/b"]), registry, Settings.isolated());
	expect(registry.refreshCalls).toBe(1);
	expect(scoped.map(entry => entry.model.id)).toEqual(["b"]);
});

describe("buildSessionOptions --models scope selection", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;

	beforeAll(async () => {
		tempDir = await TempDir.create("main-rebuild-scoped-models-");
		authStorage = createInMemoryAuthStorage();
	});

	afterAll(async () => {
		authStorage.close();
		await tempDir.remove();
	});

	const registry = () => new ModelRegistry(authStorage, tempDir.join("models.yml"));
	const anthropic = (id: string) => getBundledModel("anthropic", id);

	/** `--models` resolved against `available` (empty when the scope resolved nothing), then session options built. */
	async function options(argv: string[], available: Model<Api>[], settings = Settings.isolated()) {
		const parsed = parseArgs(argv);
		const scoped = available.length
			? await resolveModelScope(parsed.models ?? [], { getAvailable: () => available }, undefined)
			: [];
		return buildSessionOptions(parsed, scoped, SessionManager.inMemory(), registry(), settings);
	}

	it("defers a --models scope that resolved empty to the SDK modelPattern path", async () => {
		// An all-extension scope: the provider is not registered until createAgentSession.
		const result = await options(["--models", "extprov/model-x,extprov/model-y"], []);
		expect(result.model).toBeUndefined();
		expect(result.modelPattern).toEqual(["extprov/model-x", "extprov/model-y"]);
		expect(result.scopedModels).toBeUndefined();
	});

	it("pins the first scoped model and sets no deferred pattern when the scope resolved", async () => {
		const result = await options(["--models", "prov/a"], [model("a")]);
		expect(result.modelPattern).toBeUndefined();
		expect(result.model?.id).toBe("a");
		expect(result.rebindModelAfterDiscovery).toBe(true);
		expect(result.scopedModels?.map(entry => entry.model.id)).toEqual(["a"]);
	});

	it.each([
		{
			label: "seeds the startup thinking level from the scope entry the session starts on",
			argv: ["--models", "prov/a:low,prov/b:high"],
			available: () => [model("a"), model("b")],
			settings: () => Settings.isolated({ modelRoles: { default: "prov/b" } }),
			id: "b",
			level: Effort.High,
		},
		{
			label: "keeps the --model thinking level when that model starts outside the scope",
			argv: ["--model", "anthropic/claude-opus-4-5:medium", "--models", "anthropic/claude-sonnet-4-5:low"],
			available: () => [anthropic("claude-sonnet-4-5")],
			id: "claude-opus-4-5",
			level: Effort.Medium,
		},
		{
			label: "keeps the --model thinking level over the scope entry for the same model",
			argv: [
				"--model",
				"anthropic/claude-opus-4-5:medium",
				"--models",
				"anthropic/claude-sonnet-4-5:low,anthropic/claude-opus-4-5:high",
			],
			available: () => [anthropic("claude-sonnet-4-5"), anthropic("claude-opus-4-5")],
			id: "claude-opus-4-5",
			level: Effort.Medium,
		},
	])("$label", async ({ argv, available, settings, id, level }) => {
		const result = await options([...argv], available(), settings?.());
		expect(result.model?.id).toBe(id);
		expect(result.thinkingLevel).toBe(level);
	});

	it("starts on the remembered free variant and its pin when --models also allows the paid model", async () => {
		const paid = "openrouter/qwen/qwen3-coder";
		const saved = `${paid}:free@cerebras`;
		const parsed = parseArgs(["--models", `${paid},${paid}:free`]);
		const settings = Settings.isolated({ modelRoles: { default: saved } });
		const modelRegistry = registry();
		authStorage.keys.setRuntime("openrouter", "test-key");
		try {
			const scoped = await resolveScopedModels(parsed, modelRegistry, settings);
			const result = await buildSessionOptions(parsed, scoped, SessionManager.inMemory(), modelRegistry, settings);
			expect(result.model && formatModelStringWithRouting(result.model)).toBe(saved);
		} finally {
			authStorage.keys.removeRuntime("openrouter");
		}
	});
});
