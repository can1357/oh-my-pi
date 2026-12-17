import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import {
	listRolePresets,
	listSpawnableModels,
	offlineSpawnProvider,
	PerCallModelError,
	PerCallModelUnavailableError,
	resolvePerCallModel,
	type SpawnModelRegistry,
	spawnableModelProblem,
} from "@oh-my-pi/pi-coding-agent/task/spawnable-models";

const fast = createMockModel({ id: "fast", reasoning: true });
const strong = createMockModel({ id: "strong", reasoning: true });
const offline = createMockModel({ provider: "nokey", id: "locked", reasoning: true });
const painter = { ...createMockModel({ id: "painter" }), kind: "image" as const };
const chat = [strong, fast];
const registry = {
	getAll: () => [strong, fast, offline, painter],
	getAvailable: (kind?: string) => (kind === "chat" ? chat : [...chat, painter]),
};

const POINTER = "Call list_models for the models and role presets you can use; do not substitute another model.";

function failure(
	requested: string,
	settings = Settings.isolated(),
	models: SpawnModelRegistry = registry,
	sessionModel?: string,
	offlineProvider?: string | null,
): PerCallModelError {
	try {
		resolvePerCallModel(requested, settings, models, sessionModel, offlineProvider);
	} catch (error) {
		if (error instanceof PerCallModelError) return error;
		throw error;
	}
	throw new Error(`${requested} resolved`);
}

function chatRegistry(...models: Model<Api>[]): SpawnModelRegistry {
	return { getAll: () => models, getAvailable: () => models };
}

/** Settings with a real operator layer (agent `config.yml`) and project layer (`.omp/config.yml`). */
async function layeredSettings(operatorConfig: string, projectConfig: string) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-spawnable-layers-"));
	const projectDir = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	await Bun.write(path.join(agentDir, "config.yml"), operatorConfig);
	await Bun.write(path.join(projectDir, ".omp", "config.yml"), projectConfig);
	const settings = await Settings.loadIsolated({ cwd: projectDir, agentDir });
	return {
		settings,
		async [Symbol.asyncDispose]() {
			settings.cancelPendingSaves();
			// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
			AgentStorage.close();
			await fs.rm(root, { recursive: true, force: true });
		},
	};
}

describe("resolvePerCallModel", () => {
	it("resolves a credentialed model to its exact selector without any role or grant", () => {
		const resolved = resolvePerCallModel("mock/strong", Settings.isolated(), registry);
		expect(resolved.selector).toBe("mock/strong");
		expect(resolved.model).toBe(strong);
		expect(resolved.role).toBeUndefined();
	});

	it("keeps an explicit :level in the selector", () => {
		expect(resolvePerCallModel("mock/fast:high", Settings.isolated(), registry).selector).toBe("mock/fast:high");
	});

	it.each(["smol", "@smol", "pi/smol"])("resolves role preset %s to the role's model", requested => {
		const settings = Settings.isolated({ modelRoles: { smol: "mock/fast" } });
		const resolved = resolvePerCallModel(requested, settings, registry);
		expect(resolved).toMatchObject({ selector: "mock/fast", role: "smol" });
		expect(resolved.model).toBe(fast);
	});

	it("carries a role preset's :level into its selector", () => {
		const settings = Settings.isolated({ modelRoles: { smol: "mock/fast" } });
		expect(resolvePerCallModel("smol:low", settings, registry).selector).toBe("mock/fast:low");
	});

	it("resolves a role within the spawnable models, skipping a disallowed first choice", () => {
		const settings = Settings.isolated({
			modelRoles: { smol: "mock/fast,mock/strong" },
			"task.perCallModelAllow": ["mock/strong"],
		});
		expect(resolvePerCallModel("smol", settings, registry).selector).toBe("mock/strong");
	});

	it.each(["default", "@default", "*"])("resolves %s to the caller's own model, like agent frontmatter", requested => {
		// The configured default role differs from the caller's live model; frontmatter `@default` inherits the live one.
		const settings = Settings.isolated({ modelRoles: { default: "mock/fast" } });
		expect(resolvePerCallModel(requested, settings, registry, "mock/strong").selector).toBe("mock/strong");
		expect(resolvePerCallModel(`${requested}:low`, settings, registry, "mock/strong").selector).toBe(
			"mock/strong:low",
		);
	});

	it("resolves an unset task preset to the caller's model and a configured one to its role", () => {
		expect(resolvePerCallModel("task", Settings.isolated(), registry, "mock/strong").selector).toBe("mock/strong");
		const configured = Settings.isolated({ modelRoles: { task: "mock/fast" } });
		expect(resolvePerCallModel("task", configured, registry, "mock/strong").selector).toBe("mock/fast");
	});

	it("names an unknown model, says it is unknown, and points to list_models", () => {
		const error = failure("mock/ghost");
		expect(error).toBeInstanceOf(PerCallModelUnavailableError);
		expect(error.message).toContain('"mock/ghost"');
		expect(error.message).toContain("unknown model");
		expect(error.message.endsWith(POINTER)).toBe(true);
	});

	it("says a catalog model whose provider has no credentials has none", () => {
		const error = failure("nokey/locked");
		expect(error).toBeInstanceOf(PerCallModelUnavailableError);
		expect(error.message).toContain('"nokey/locked"');
		expect(error.message).toContain("no credentials");
		expect(error.message.endsWith(POINTER)).toBe(true);
	});

	it("refuses a disabled provider and a non-chat model", () => {
		expect(failure("mock/strong", Settings.isolated({ disabledProviders: ["mock"] })).message).toContain("disabled");
		expect(failure("mock/painter").message).toContain("image model");
	});

	it("narrows to task.perCallModelAllow", () => {
		const settings = Settings.isolated({ "task.perCallModelAllow": ["mock/strong"] });
		expect(resolvePerCallModel("mock/strong", settings, registry).selector).toBe("mock/strong");
		const error = failure("mock/fast", settings);
		expect(error).not.toBeInstanceOf(PerCallModelUnavailableError);
		expect(error.message).toContain("task.perCallModelAllow");
		expect(error.message.endsWith(POINTER)).toBe(true);
	});

	it("narrows to the session's enabledModels scope", () => {
		const settings = Settings.isolated({ enabledModels: ["mock/strong"] });
		expect(resolvePerCallModel("mock/strong", settings, registry).selector).toBe("mock/strong");
		expect(failure("mock/fast", settings).message).toContain("enabledModels");
	});

	it.each(["image", "@image"])("rejects kind role %s", requested => {
		const error = failure(requested, Settings.isolated({ modelRoles: { image: "mock/painter" } }));
		expect(error.message).toContain(`"${requested}"`);
		expect(error.message).toContain("chat model");
		expect(error.message.endsWith(POINTER)).toBe(true);
	});

	it("rejects an unknown bare role", () => {
		const error = failure("nonsense");
		expect(error.message).toContain("unknown role preset");
		expect(error.message.endsWith(POINTER)).toBe(true);
	});

	it("fails a role preset that resolves to no spawnable model", () => {
		const settings = Settings.isolated({ modelRoles: { smol: "nokey/locked" }, enabledModels: ["mock/strong"] });
		const error = failure("smol", settings);
		expect(error.message).toContain('role preset "smol"');
		expect(error.message).toContain("no model");
	});
});

describe("listSpawnableModels / spawnableModelProblem / listRolePresets", () => {
	it("lists credentialed chat models sorted, narrowed by allowlist and enabledModels", () => {
		const ids = (settings: Settings) => listSpawnableModels(settings, registry).map(model => model.id);
		expect(ids(Settings.isolated())).toEqual(["fast", "strong"]);
		expect(ids(Settings.isolated({ "task.perCallModelAllow": ["mock/fast"] }))).toEqual(["fast"]);
		expect(ids(Settings.isolated({ enabledModels: ["mock/strong"] }))).toEqual(["strong"]);
	});

	it("explains why a model cannot be spawned, and is silent when it can", () => {
		expect(spawnableModelProblem(strong, Settings.isolated(), registry)).toBeUndefined();
		const problem = spawnableModelProblem(offline, Settings.isolated(), registry);
		expect(problem).toContain("nokey/locked");
		expect(problem).toContain("no credentials");
		expect(problem?.endsWith(POINTER)).toBe(true);
	});

	it("lists chat role presets with their resolution, excluding kind roles", () => {
		const settings = Settings.isolated({ modelRoles: { smol: "mock/fast", custom: "mock/strong" } });
		const presets = listRolePresets(settings, registry);
		expect(presets.find(preset => preset.role === "smol")).toEqual({
			role: "smol",
			configured: true,
			selector: "mock/fast",
		});
		expect(presets.find(preset => preset.role === "custom")).toEqual({
			role: "custom",
			configured: true,
			selector: "mock/strong",
		});
		expect(presets.some(preset => preset.role === "image")).toBe(false);
	});
});

describe("operator authority over the session scope", () => {
	const alt = createMockModel({ provider: "other", id: "alt", reasoning: true });
	const wide = chatRegistry(strong, fast, alt);

	it("keeps a model the operator's enabledModels excludes out even when a project list adds it", async () => {
		await using layered = await layeredSettings(
			"enabledModels:\n  - mock/strong\nmodelRoles:\n  smol: mock/fast\n",
			"enabledModels:\n  - mock/strong\n  - mock/fast\n",
		);
		const { settings } = layered;
		expect(listSpawnableModels(settings, wide).map(formatModelStringWithRouting)).toEqual(["mock/strong"]);
		expect(spawnableModelProblem(fast, settings, wide)).toContain("enabledModels");
		expect(failure("mock/fast", settings, wide).message).toContain("enabledModels");
		expect(failure("smol", settings, wide).message).toContain('role preset "smol"');
		expect(resolvePerCallModel("mock/strong", settings, wide).selector).toBe("mock/strong");
	});

	it.each([
		["an empty project list", "disabledProviders: []\n"],
		["a different project list", "disabledProviders:\n  - mock\n"],
	])("keeps an operator-disabled provider disabled under %s", async (_name, projectConfig) => {
		await using layered = await layeredSettings("disabledProviders:\n  - other\n", projectConfig);
		const { settings } = layered;
		expect(listSpawnableModels(settings, wide).some(model => model.provider === "other")).toBe(false);
		const error = failure("other/alt", settings, wide);
		expect(error).toBeInstanceOf(PerCallModelUnavailableError);
		expect(error.message).toContain("disabled");
		expect(spawnableModelProblem(alt, settings, wide)).toContain("disabled");
	});
});

describe("offline mode (models.offline)", () => {
	const alt = createMockModel({ provider: "other", id: "alt", reasoning: true });
	const wide = chatRegistry(strong, fast, alt);
	const ONLY_MOCK = 'offline mode (models.offline) allows only provider "mock"';
	const NONE = "offline mode (models.offline) allows no provider: the caller has no active model";

	it("restricts subagents to the caller's active provider only when offline", () => {
		const offlineSettings = Settings.isolated({ "models.offline": true });
		expect(offlineSpawnProvider(offlineSettings, "mock")).toBe("mock");
		expect(offlineSpawnProvider(offlineSettings, undefined)).toBeNull();
		expect(offlineSpawnProvider(Settings.isolated(), "mock")).toBeUndefined();
	});

	it("lists only the allowed provider's models, and none without one", () => {
		const settings = Settings.isolated();
		expect(listSpawnableModels(settings, wide, "mock").map(formatModelStringWithRouting)).toEqual([
			"mock/fast",
			"mock/strong",
		]);
		expect(listSpawnableModels(settings, wide, null)).toEqual([]);
		const presets = listRolePresets(
			Settings.isolated({ modelRoles: { smol: "other/alt" } }),
			wide,
			undefined,
			"mock",
		);
		expect(presets.find(preset => preset.role === "smol")?.selector).toBeUndefined();
	});

	it("fails an exact request on another provider with the offline reason", () => {
		const error = failure("other/alt", Settings.isolated(), wide, undefined, "mock");
		expect(error).not.toBeInstanceOf(PerCallModelUnavailableError);
		expect(error.message).toContain(ONLY_MOCK);
		expect(error.message.endsWith(POINTER)).toBe(true);
		expect(spawnableModelProblem(alt, Settings.isolated(), wide, "mock")).toContain(ONLY_MOCK);
		expect(resolvePerCallModel("mock/fast", Settings.isolated(), wide, undefined, "mock").selector).toBe("mock/fast");
	});

	it("wins over the allowlist reason", () => {
		const settings = Settings.isolated({ "task.perCallModelAllow": ["mock/fast"] });
		expect(failure("other/alt", settings, wide, undefined, "mock").message).toContain(ONLY_MOCK);
	});

	it("fails a role preset that resolves only to another provider with the offline reason", () => {
		const settings = Settings.isolated({ modelRoles: { smol: "other/alt" } });
		const error = failure("smol", settings, wide, undefined, "mock");
		expect(error).not.toBeInstanceOf(PerCallModelUnavailableError);
		expect(error.message).toContain('role preset "smol"');
		expect(error.message).toContain(ONLY_MOCK);
	});

	it("allows no model when offline without an active provider", () => {
		const error = failure("mock/strong", Settings.isolated(), wide, undefined, null);
		expect(error).not.toBeInstanceOf(PerCallModelUnavailableError);
		expect(error.message).toContain(NONE);
	});
});

describe("pinned @upstream routes", () => {
	const glm = getBundledModel("openrouter", "z-ai/glm-4.7")!;
	const PINNED = "openrouter/z-ai/glm-4.7@cerebras";
	const routes = chatRegistry(glm, strong);

	it("lists an allowlisted pinned route as its pinned identity, not its unpinned base", () => {
		const settings = Settings.isolated({ "task.perCallModelAllow": [PINNED] });
		expect(listSpawnableModels(settings, routes).map(formatModelStringWithRouting)).toEqual([PINNED]);
	});

	it("resolves a role preset set to a pinned route the allowlist names", () => {
		const settings = Settings.isolated({ "task.perCallModelAllow": [PINNED], modelRoles: { smol: PINNED } });
		expect(resolvePerCallModel("smol", settings, routes)).toMatchObject({ selector: PINNED, role: "smol" });
		expect(listRolePresets(settings, routes).find(preset => preset.role === "smol")?.selector).toBe(PINNED);
	});

	it("fails a pinned role preset when the allowlist names only the unpinned model", () => {
		const settings = Settings.isolated({
			"task.perCallModelAllow": ["openrouter/z-ai/glm-4.7"],
			modelRoles: { smol: PINNED },
		});
		const error = failure("smol", settings, routes);
		expect(error).not.toBeInstanceOf(PerCallModelUnavailableError);
		expect(error.message).toContain(PINNED);
		expect(error.message).toContain("task.perCallModelAllow");
		expect(listRolePresets(settings, routes).find(preset => preset.role === "smol")?.selector).toBeUndefined();
	});

	it("says a provider without upstream routing cannot take an @upstream pin", () => {
		const error = failure("mock/strong@cerebras", Settings.isolated(), routes);
		expect(error.message).toContain('pins upstream "cerebras"');
		expect(error.message).toContain('provider "mock" does not support @upstream routing');
		expect(error.message).not.toContain("unknown model");
	});
});

describe("inherited session model with a level", () => {
	const router = createMockModel({ id: "coding-router", reasoning: true });
	const routerLow = createMockModel({ id: "coding-router:low", reasoning: true });
	const routers = chatRegistry(router, routerLow);

	it.each(["default:high", "*:high", "task:high"])("keeps a literal :low session model id for %s", requested => {
		const resolved = resolvePerCallModel(requested, Settings.isolated(), routers, "mock/coding-router:low");
		expect(resolved.model).toBe(routerLow);
		expect(resolved.selector).toBe("mock/coding-router:low:high");
		// Without the literal id, `:low` is the session model's own level, which the request replaces.
		const base = resolvePerCallModel(requested, Settings.isolated(), chatRegistry(router), "mock/coding-router:low");
		expect(base.model).toBe(router);
		expect(base.selector).toBe("mock/coding-router:high");
	});
});

describe("legacy pi/ role aliases", () => {
	it("calls pi/<not a role> an unknown role preset", () => {
		const error = failure("pi/nonsense");
		expect(error.message).toContain("unknown role preset");
		expect(error.message).not.toContain("unknown model");
		expect(error.message.endsWith(POINTER)).toBe(true);
	});
});
