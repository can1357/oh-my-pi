import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as agentCore from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { __resetProfileSnapshotForTests, getAgentDir, Snowflake, setAgentDir } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../src/config/auxiliary-model-policy";
import { ModelRegistry } from "../src/config/model-registry";
import { resolveRoleChain, resolveRoleSelection } from "../src/config/model-resolver";
import { cfgDisabledProviders } from "../src/config/model-settings";
import { Settings } from "../src/config/settings";
import { type DownloadActivity, onDownloadActivity } from "../src/downloads/activity";
import {
	createSkillDescriptionCompressor,
	previewSkillDescription,
	SkillDescriptionCatalog,
	type SkillDescriptionCompressor,
	SkillDescriptionStore,
} from "../src/extensibility/skill-descriptions";
import type { Skill } from "../src/extensibility/skills";
import type { AuthStorage } from "../src/session/auth-storage";
import { CostCapError, type CostGateApi } from "../src/session/cost-gate";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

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

describe("skill description failure caching and shutdown", () => {
	let tempDir: string;
	const authStorages: AuthStorage[] = [];
	const description =
		"Use when planning or reviewing multi-step data migrations across services, checking rollout dependencies, preserving data consistency, and preparing safe rollback procedures.";
	const compressed = "Use for planning and reviewing data migrations.";

	beforeEach(async () => {
		tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-skill-description-failures-"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const storage of authStorages.splice(0)) storage.close();
		await fs.promises.rm(tempDir, { recursive: true, force: true });
	});

	function skill(name = "migrations"): Skill {
		return {
			name,
			description,
			filePath: path.join(tempDir, name, "SKILL.md"),
			baseDir: path.join(tempDir, name),
			source: "native:project",
		};
	}

	function storedDescriptions(dbPath: string): string[] {
		using db = new Database(dbPath, { readonly: true });
		return db
			.query<{ description: string }, []>("SELECT description FROM skill_descriptions ORDER BY description")
			.all()
			.map(row => row.description);
	}

	function fast(
		compress: SkillDescriptionCompressor["compress"],
		model: string | undefined = "test/fast",
	): SkillDescriptionCompressor {
		return { modelKey: () => model, compress };
	}

	function modelCompressor(stopReason: AssistantMessage["stopReason"]): SkillDescriptionCompressor {
		const authStorage = createInMemoryAuthStorage();
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "test-key");
		const settings = Settings.isolated({ modelRoles: { smol: "anthropic/claude-sonnet-4-5" } });
		const registry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), { settings });
		vi.spyOn(agentCore, "instrumentedCompleteSimple").mockResolvedValue({
			...createAssistantMessage(compressed),
			stopReason,
		});
		const compressor = createSkillDescriptionCompressor(registry, settings);
		vi.spyOn(compressor, "compress");
		return compressor;
	}

	const openStore = () => SkillDescriptionStore.open(path.join(tempDir, "cache.db"));

	async function renderSettled(catalog: SkillDescriptionCatalog, entries: Skill[]) {
		const rendered = catalog.render(entries);
		await catalog.waitForPending();
		return rendered;
	}

	it.each([
		["too long", () => fast(async () => "x".repeat(161)), undefined],
		["multiple lines", () => fast(async () => "Bad\nanswer"), undefined],
		["length stop", () => modelCompressor("length"), undefined],
		["new model", () => fast(async () => "Bad\nanswer"), "model"],
		["edited skill", () => fast(async () => "Bad\nanswer"), "skill"],
	] as const)("caches unusable answers by skill and model (%s)", async (_label, invalid, changed) => {
		using store = openStore();
		const entry = skill();
		const compressor = invalid();
		await renderSettled(new SkillDescriptionCatalog({ store, compress: compressor }), [entry]);
		const retry = vi.fn(async () => compressed);
		const next =
			changed === "skill" ? { ...entry, description: `${entry.description} Also inspect indexes.` } : entry;
		const nextCompressor = {
			modelKey: changed === "model" ? () => "test/new" : compressor.modelKey,
			compress: retry,
		};
		const catalog = new SkillDescriptionCatalog({ store, compress: nextCompressor });
		expect((await renderSettled(catalog, [next]))[0].description).toBe(previewSkillDescription(next.description));
		expect(retry).toHaveBeenCalledTimes(changed ? 1 : 0);
		expect(new SkillDescriptionCatalog({ store }).render([next])[0].description).toBe(
			changed ? compressed : previewSkillDescription(next.description),
		);
	});

	it("stores answers over the word target that fit the character budget", async () => {
		using store = openStore();
		const entry = skill();
		const answer =
			"Use for planning, reviewing, or rolling back multi-service data migrations; not for schema-only changes.";
		await renderSettled(new SkillDescriptionCatalog({ store, compress: fast(async () => answer) }), [entry]);
		expect(new SkillDescriptionCatalog({ store }).render([entry])[0].description).toBe(answer);
	});

	it("does not schedule compression for a description already within budget", async () => {
		using store = openStore();
		const entry = { ...skill(), description: "Use for reviewing pull-request diffs." };
		const compress = vi.fn(async () => compressed);
		const [rendered] = await renderSettled(new SkillDescriptionCatalog({ store, compress: fast(compress) }), [entry]);
		expect(rendered.description).toBe(entry.description);
		expect(compress).not.toHaveBeenCalled();
		expect(storedDescriptions(store.path)).toEqual([]);
	});

	it.each(["transport", "error", "aborted"] as const)(
		"leaves a %s failure uncached for the next session",
		async reason => {
			using store = openStore();
			const entry = skill();
			const compressor =
				reason === "transport"
					? fast(async () => {
							throw new Error("connection reset");
						})
					: modelCompressor(reason);
			await renderSettled(new SkillDescriptionCatalog({ store, compress: compressor }), [entry]);
			expect(storedDescriptions(store.path)).toEqual([]);
			const retry = vi.fn(async () => compressed);
			await renderSettled(
				new SkillDescriptionCatalog({ store, compress: { modelKey: compressor.modelKey, compress: retry } }),
				[entry],
			);
			expect(retry).toHaveBeenCalledTimes(1);
			expect(storedDescriptions(store.path)).toEqual([compressed]);
		},
	);

	it("resolves the compression model once for every skill a render leaves uncached", async () => {
		using store = openStore();
		const entries = Array.from({ length: 5 }, (_, index) => skill(`migrations-${index}`));
		const first = new SkillDescriptionCatalog({ store, compress: fast(async () => "Bad\nanswer") });
		first.render(entries);
		await first.waitForPending();

		const modelKey = vi.fn(() => "test/fast");
		const retry = vi.fn(async () => compressed);
		const second = new SkillDescriptionCatalog({ store, compress: { modelKey, compress: retry } });
		second.render(entries);
		await second.waitForPending();
		expect(modelKey).toHaveBeenCalledTimes(1);
		expect(retry).toHaveBeenCalledTimes(0);
	});

	it("holds deferred compression until started, then compresses later renders immediately", async () => {
		using store = openStore();
		const held = skill("held");
		const later = skill("later");
		const modelKey = vi.fn(() => "test/fast");
		const compress = vi.fn<SkillDescriptionCompressor["compress"]>(async () => compressed);
		const catalog = new SkillDescriptionCatalog({ store, compress: { modelKey, compress }, deferCompression: true });
		catalog.render([held]);
		await catalog.waitForPending();
		expect(modelKey).toHaveBeenCalledTimes(0);
		expect(compress).toHaveBeenCalledTimes(0);

		catalog.startCompression();
		await catalog.waitForPending();
		catalog.render([later]);
		await catalog.waitForPending();
		expect(compress.mock.calls.map(([name]) => name)).toEqual(["held", "later"]);
		expect(storedDescriptions(store.path)).toEqual([compressed, compressed]);
	});

	it.each([
		[1, false],
		[5, false],
		[1, true],
	] as const)(
		"closes with %i scheduled skills (in-flight reply hangs: %s)",
		async (count, hangs) => {
			const store = openStore();
			const started = Promise.withResolvers<void>();
			const reply = Promise.withResolvers<string>();
			const called: string[] = [];
			const active = Math.min(4, count);
			const catalog = new SkillDescriptionCatalog({
				store,
				compress: fast(async name => {
					called.push(name);
					if (called.length === active) started.resolve();
					return reply.promise;
				}),
			});
			const entries = Array.from({ length: count }, (_, index) => skill(`migrations-${index}`));
			catalog.render(entries);
			await started.promise;
			let closed = false;
			const beforeClose = performance.now();
			const closing = Promise.resolve(store.close()).then(() => {
				closed = true;
			});
			await Promise.resolve();
			expect(closed).toBe(false);
			if (!hangs) reply.resolve(compressed);
			await closing;
			if (hangs) expect(performance.now() - beforeClose).toBeLessThan(5_000);
			reply.resolve(compressed);
			await catalog.waitForPending();
			using reopened = SkillDescriptionStore.open(store.path);
			expect(called).toEqual(entries.slice(0, active).map(entry => entry.name));
			expect(storedDescriptions(reopened.path)).toEqual(hangs ? [] : Array(active).fill(compressed));
		},
		6_000,
	);

	it("counts only the skills it sends to the model in the Optimizing skills activity", async () => {
		using store = openStore();
		const cached = skill("cached");
		const warm = new SkillDescriptionCatalog({ store, compress: fast(async () => compressed) });
		warm.render([cached]);
		await warm.waitForPending();

		const seen: DownloadActivity[] = [];
		const stop = onDownloadActivity(activity => seen.push(activity));
		try {
			const modelless = new SkillDescriptionCatalog({
				store,
				compress: { modelKey: () => undefined, compress: async () => compressed },
			});
			modelless.render([skill("first")]);
			await modelless.waitForPending();
			expect(seen).toEqual([]);

			const asked = Promise.withResolvers<void>();
			const reply = Promise.withResolvers<string>();
			let requests = 0;
			const catalog = new SkillDescriptionCatalog({
				store,
				compress: fast(async () => {
					if (++requests === 2) asked.resolve();
					return reply.promise;
				}),
			});
			catalog.render([
				cached,
				{ ...skill("short"), description: "Use for short things." },
				skill("first"),
				skill("second"),
			]);
			await asked.promise;
			expect(seen.at(-1)).toMatchObject({
				label: "Optimizing skills",
				unit: "steps",
				loaded: 0,
				total: 2,
				state: "running",
			});

			reply.resolve(compressed);
			await catalog.waitForPending();
			expect(seen.at(-1)).toMatchObject({ label: "Optimizing skills", state: "done" });
		} finally {
			stop();
		}
	});

	it("does not ask the model for a hint another process stored while it waited for the lock", async () => {
		using store = openStore();
		const entry = skill();
		const elsewhere = "Use for migrations, as another process condensed it.";
		let released = 0;
		const compress = vi.fn<SkillDescriptionCompressor["compress"]>(async () => compressed);
		const catalog = new SkillDescriptionCatalog({
			store,
			compress: fast(compress),
			// The process that held the lock stored its answer before letting go.
			lock: async job => {
				store.put(job.slice(store.path.length + 1), elsewhere);
				return () => {
					released++;
				};
			},
		});
		catalog.render([entry]);
		await catalog.waitForPending();

		expect(compress).toHaveBeenCalledTimes(0);
		expect(released).toBe(1);
		expect(new SkillDescriptionCatalog({ store }).render([entry])[0].description).toBe(elsewhere);
	});

	it("releases the lock and reports why the Optimizing skills activity failed", async () => {
		using store = openStore();
		const seen: DownloadActivity[] = [];
		const stop = onDownloadActivity(activity => seen.push(activity));
		const release = vi.fn();
		try {
			const catalog = new SkillDescriptionCatalog({
				store,
				lock: async () => release,
				compress: fast(async () => {
					throw new Error("connection reset");
				}),
			});
			catalog.render([skill()]);
			await catalog.waitForPending();

			expect(release).toHaveBeenCalledTimes(1);
			expect(seen.at(-1)).toMatchObject({
				label: "Optimizing skills",
				state: "failed",
				error: "connection reset",
			});
		} finally {
			stop();
		}
	});
});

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
