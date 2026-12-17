import { describe, expect, it } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	listRolePresets,
	listSpawnableModels,
	PerCallModelError,
	PerCallModelUnavailableError,
	resolvePerCallModel,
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

function failure(requested: string, settings = Settings.isolated()): PerCallModelError {
	try {
		resolvePerCallModel(requested, settings, registry);
	} catch (error) {
		if (error instanceof PerCallModelError) return error;
		throw error;
	}
	throw new Error(`${requested} resolved`);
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
