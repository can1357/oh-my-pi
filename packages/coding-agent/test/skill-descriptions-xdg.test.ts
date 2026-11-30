import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { __resetProfileSnapshotForTests, getAgentDir, Snowflake, setAgentDir } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../src/config/auxiliary-model-policy";
import { ModelRegistry } from "../src/config/model-registry";
import { resolveRoleChain, resolveRoleSelection } from "../src/config/model-resolver";
import { cfgDisabledProviders } from "../src/config/model-settings";
import { Settings } from "../src/config/settings";
import {
	createSkillDescriptionCompressor,
	previewSkillDescription,
	SkillDescriptionStore,
} from "../src/extensibility/skill-descriptions";
import type { AuthStorage } from "../src/session/auth-storage";
import { CostCapError, type CostGateApi } from "../src/session/cost-gate";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const ENV_KEYS = ["PI_CONFIG_DIR", "PI_CODING_AGENT_DIR", "XDG_DATA_HOME"] as const;

describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
	"skill description cache under XDG",
	() => {
		let tempRoot = "";
		let agentDir = "";
		let xdgData = "";
		let originalAgentDir = "";
		let originalEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

		beforeEach(async () => {
			originalAgentDir = getAgentDir();
			originalEnv = {};
			for (const key of ENV_KEYS) originalEnv[key] = process.env[key];
			tempRoot = path.join(os.tmpdir(), "omp-skill-descriptions-xdg", Snowflake.next());
			// The legacy database lives under the default agent dir, which resolves from
			// `os.homedir()`; a temp home keeps the suite off the real (possibly read-only) HOME.
			const home = path.join(tempRoot, "home");
			spyOn(os, "homedir").mockReturnValue(home);
			agentDir = path.join(home, ".omp", "agent");
			xdgData = path.join(tempRoot, "data");
			await fs.promises.mkdir(path.join(xdgData, "omp"), { recursive: true });
			await fs.promises.mkdir(agentDir, { recursive: true });
			process.env.PI_CONFIG_DIR = ".omp";
			delete process.env.PI_CODING_AGENT_DIR;
			__resetProfileSnapshotForTests();
		});

		afterEach(async () => {
			vi.restoreAllMocks();
			for (const key of ENV_KEYS) {
				const value = originalEnv[key];
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			setAgentDir(originalAgentDir);
			await fs.promises.rm(tempRoot, { recursive: true, force: true });
		});

		it.each(["wal", "no hard links", "existing XDG cache"])("selects the XDG cache (%s)", mode => {
			using legacy = SkillDescriptionStore.open(path.join(agentDir, "skill-descriptions.db"));
			legacy.put("k", "legacy");
			const dbPath = path.join(xdgData, "omp", "skill-descriptions.db");
			if (mode === "no hard links") {
				spyOn(fs, "linkSync").mockImplementation(() => {
					throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
				});
			} else if (mode === "existing XDG cache") {
				using current = SkillDescriptionStore.open(dbPath);
				current.put("k", "current");
			}
			process.env.XDG_DATA_HOME = xdgData;
			setAgentDir(agentDir);
			using store = SkillDescriptionStore.open();
			expect(store.path).toBe(dbPath);
			expect(store.get("k")).toBe(mode === "existing XDG cache" ? "current" : "legacy");
		});
	},
);

describe("previewSkillDescription", () => {
	it("keeps the budget for CJK text whose only space comes early (#17070)", () => {
		const description = `用户点名 ASD-STE100、${"简化技术英语或讲人话时使用；".repeat(10)}`;
		expect(previewSkillDescription(description)).toBe(`${description.slice(0, 99)}…`);
	});

	it("cuts English text at the last word boundary within the budget", () => {
		const description = `Use this skill ${"when editing files ".repeat(10)}`;
		expect(previewSkillDescription(description)).toBe(`Use this skill ${"when editing files ".repeat(4)}when…`);
	});
});

function registerModel(registry: ModelRegistry, provider: string, id: string) {
	registry.registerProvider(provider, {
		baseUrl: "https://example.invalid/v1",
		api: "openai-completions",
		apiKey: "test-key",
		models: [
			{
				id,
				name: id,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 8192,
				maxTokens: 1024,
			},
		],
	});
}

function modelFixture(authStorages: AuthStorage[], modelRoles: Record<string, string>) {
	const authStorage = createInMemoryAuthStorage();
	authStorages.push(authStorage);
	authStorage.keys.setRuntime("anthropic", "test-key");
	const settings = Settings.isolated({ modelRoles });
	const registry = new ModelRegistry(authStorage, path.join(os.tmpdir(), `omp-skill-models-${Snowflake.next()}.yml`), {
		settings,
	});
	return { registry, settings };
}

describe("skill description compressor model selection", () => {
	const authStorages: AuthStorage[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		for (const storage of authStorages.splice(0)) storage.close();
	});

	function fixture(modelRoles: Record<string, string>) {
		const { registry, settings } = modelFixture(authStorages, modelRoles);
		return { registry, settings, compressor: createSkillDescriptionCompressor(registry, settings) };
	}

	it("does not materialize unrelated catalogs for the first exact role selection", () => {
		const { registry, compressor } = fixture({ default: "anthropic/claude-opus-4-5" });
		const all = spyOn(registry, "getAvailable").mockImplementation(() => {
			throw new Error("Unrelated catalogs must stay lazy");
		});
		const scoped = spyOn(registry, "getAvailableForProviders");
		expect(compressor.modelKey()).toBe("anthropic/claude-opus-4-5");
		expect(compressor.modelKey()).toBe("anthropic/claude-opus-4-5");
		expect(scoped).toHaveBeenCalledWith(new Set(["anthropic"]));
		expect(all).not.toHaveBeenCalled();
	});

	it("keeps complete selector and fallback precedence when a scoped exact match misses", () => {
		const { registry, settings, compressor } = fixture({});
		registerModel(registry, "skill-custom", "anthropic/claude-opus-4-5:high");
		for (const selector of [
			"anthropic/claude-opus-4-5:high",
			"missing-provider/missing,anthropic/claude-haiku-4-5",
			"claude-haiku-4-5",
			"skill-custom/anthropic/claude-opus-4-5:high",
			"missing-provider/missing",
		]) {
			settings.setModelRole("smol", selector);
			const available = registry.getAvailable();
			const expected =
				resolveRoleChain("smol", settings, available)[0]?.model ??
				resolveRoleSelection(["tiny"], settings, available)?.model;
			expect(compressor.modelKey()).toBe(expected ? `${expected.provider}/${expected.id}` : undefined);
		}
		settings.setModelRole("smol", "anthropic/claude-opus-4-5:high");
		expect(compressor.modelKey()).toBe("skill-custom/anthropic/claude-opus-4-5:high");
	});

	it("observes live role, disabled-provider and runtime catalog changes after a scoped lookup", () => {
		const { registry, settings, compressor } = fixture({ smol: "anthropic/claude-haiku-4-5" });
		expect(compressor.modelKey()).toBe("anthropic/claude-haiku-4-5");
		settings.setModelRole("smol", "anthropic/claude-opus-4-5");
		expect(compressor.modelKey()).toBe("anthropic/claude-opus-4-5");
		cfgDisabledProviders.set(settings, ["anthropic"]);
		const available = registry.getAvailable();
		const expected =
			resolveRoleChain("smol", settings, available)[0]?.model ??
			resolveRoleSelection(["tiny"], settings, available)?.model;
		expect(compressor.modelKey()).toBe(expected ? `${expected.provider}/${expected.id}` : undefined);
		cfgDisabledProviders.set(settings, []);
		expect(compressor.modelKey()).toBe("anthropic/claude-opus-4-5");

		settings.setModelRole("smol", "skill-runtime/first");
		registerModel(registry, "skill-runtime", "first");
		expect(compressor.modelKey()).toBe("skill-runtime/first");
		registerModel(registry, "skill-runtime", "second");
		settings.setModelRole("smol", "skill-runtime/second");
		expect(compressor.modelKey()).toBe("skill-runtime/second");
	});

	it("prefers a configured smol role over the configured default", () => {
		expect(
			fixture({ default: "anthropic/claude-opus-4-5", smol: "anthropic/claude-haiku-4-5" }).compressor.modelKey(),
		).toBe("anthropic/claude-haiku-4-5");
	});

	it("keeps offline requests on the session model's provider, and sends none without one", () => {
		const { registry, settings } = fixture({ smol: "skill-offline/probe" });
		registerModel(registry, "skill-offline", "probe");
		let sessionProvider: string | undefined = "anthropic";
		const compressor = createSkillDescriptionCompressor(registry, settings, {
			getSessionProvider: () => sessionProvider,
		});
		expect(compressor.modelKey()).toBe("skill-offline/probe");

		cfgOffline.set(settings, true);
		// Offline reads only the session provider's catalog, never all of them.
		const all = spyOn(registry, "getAvailable").mockImplementation(() => {
			throw new Error("Offline selection must not read every catalog");
		});
		const scoped = spyOn(registry, "getAvailableForProviders");
		expect(compressor.modelKey()).toStartWith("anthropic/");
		expect(scoped.mock.calls.map(([providers]) => [...providers])).toEqual([["anthropic"]]);
		expect(all).not.toHaveBeenCalled();
		sessionProvider = "skill-offline";
		expect(compressor.modelKey()).toBe("skill-offline/probe");
		sessionProvider = undefined;
		expect(compressor.modelKey()).toBeUndefined();
	});
});

describe("skill description compressor cost gate", () => {
	const authStorages: AuthStorage[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		for (const storage of authStorages.splice(0)) storage.close();
	});

	it("ends at the first provider attempt refused after admission, without transport retries", async () => {
		const { registry, settings } = modelFixture(authStorages, { smol: "skill-gate/probe" });
		registerModel(registry, "skill-gate", "probe");
		const sent = spyOn(globalThis, "fetch").mockRejectedValue(new Error("network refused by test"));
		let checks = 0;
		// Another request reaches the cap between this request's admission and its HTTP attempt.
		const gate: CostGateApi = {
			spent: 1,
			capped: true,
			onCapChange: () => () => {},
			admit: () => {},
			check: () => {
				checks++;
				return { spent: 1, cap: 1, message: "Cost cap reached" };
			},
			record: () => {},
			meter: stream => stream,
		};
		const compressor = createSkillDescriptionCompressor(registry, settings, { getCostGate: () => gate });

		const started = Date.now();
		const error = await compressor.compress("migrations", "Plan migrations.", "Compress this.").catch(e => e);

		expect(error).toBeInstanceOf(CostCapError);
		expect(checks).toBe(1);
		expect(sent).not.toHaveBeenCalled();
		expect(Date.now() - started).toBeLessThan(400);
	});
});
