import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { bypassCascadeMemoForTesting, setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { clampsContextOverride, resolveMaxContextWindow } from "@oh-my-pi/pi-catalog/compat/context-window";
import { hasModelScopedEffortLadder, resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import {
	getModelCacheWriteStats,
	type ModelCacheWriteOutcome,
	readModelCache,
	writeModelCache,
	writeModelCacheAsync,
} from "@oh-my-pi/pi-catalog/model-cache";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { TempDir } from "@oh-my-pi/pi-utils";

const TTL_MS = 24 * 60 * 60 * 1000;
const PROVIDER = "refresh-yield-test";
const REFRESH_MODEL_COUNT = 5_000;

function refreshSpec(index: number, revision: string, provider = PROVIDER): ModelSpec<"openai-completions"> {
	return {
		id: `refresh-model-${index}-${revision}`,
		name: `Refresh Model ${index} ${revision}`,
		api: "openai-completions",
		provider,
		baseUrl: "https://refresh.example.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	};
}

const refreshSpecs = (revision: string, count = REFRESH_MODEL_COUNT, provider = PROVIDER) =>
	Array.from({ length: count }, (_, index) => refreshSpec(index, revision, provider));
const refreshModels = (revision: string, count: number, provider = PROVIDER): Model<"openai-completions">[] =>
	refreshSpecs(revision, count, provider).map(spec => buildModel(spec));
const names = (models: readonly Model[]) => models.map(model => model.name);

/** Temp cache db plus write/read helpers bound to it. */
async function cacheDb() {
	const temp = await TempDir.create("@model-refresh-");
	const path = temp.join("models.db");
	return {
		path,
		cachedNames: (provider = PROVIDER) =>
			readModelCache(provider, TTL_MS, () => 0, path)?.models.map(model => model.name),
		writeAsync: (updatedAt: number, models: Model[], signal?: AbortSignal, provider = PROVIDER) =>
			writeModelCacheAsync(provider, updatedAt, models, true, "fp", path, [], undefined, signal),
		write: (updatedAt: number, models: Model[], provider = PROVIDER) =>
			writeModelCache(provider, updatedAt, models, true, "fp", path),
		[Symbol.asyncDispose]: () => temp[Symbol.asyncDispose](),
	};
}

/** Everything policy resolution yields for one spec, or the error it throws. */
function resolvePolicyOutputs(spec: ModelSpec<Api>) {
	try {
		return {
			model: buildModel(spec),
			policy: resolveModelPolicy(spec),
			scopedEfforts: hasModelScopedEffortLadder(spec),
		};
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

describe("model policy resolution memo", () => {
	it("uses the backend's context limits when a configured provider changes backends", () => {
		const backend = "refresh-yield-context-backend";
		const original = buildModel(refreshSpec(0, "v1"));
		const rerouted = { ...original, providerType: backend };
		setRuntimeProviderRule(backend, { "max-context-window": 256_000, "clamp-context-override": true });
		try {
			expect(resolveMaxContextWindow(original)).toBeUndefined();
			expect(resolveMaxContextWindow(rerouted)).toBe(256_000);
			expect(clampsContextOverride(original)).toBe(false);
			expect(clampsContextOverride(rerouted)).toBe(true);
		} finally {
			setRuntimeProviderRule(backend, undefined);
		}
		expect(resolveMaxContextWindow(rerouted)).toBeUndefined();
		expect(clampsContextOverride(rerouted)).toBe(false);
	});

	it("resolves 2,000 models of one provider identically with and without the rule-ranking memo", () => {
		const bundled = getBundledModels("openrouter");
		// Bundled ids hit exact model selectors; suffixed copies share their
		// identity but fall through to glob and identity-scoped rules.
		const specs = Array.from({ length: 2_000 }, (_, index): ModelSpec<Api> => {
			const source = bundled[index % bundled.length];
			const round = Math.floor(index / bundled.length);
			const { input, output, cacheRead, cacheWrite } = source.cost;
			return {
				id: round === 0 ? source.id : `${source.id}-memo-${round}`,
				name: source.name,
				api: source.api,
				provider: source.provider,
				baseUrl: source.baseUrl,
				reasoning: index % 3 === 0 ? !source.reasoning : source.reasoning,
				input: source.input,
				cost: { input, output, cacheRead, cacheWrite },
				contextWindow: source.contextWindow,
				maxTokens: source.maxTokens,
			};
		});
		const resolveAll = () => specs.map(spec => resolvePolicyOutputs(spec));
		const memoized = resolveAll();
		expect(memoized.filter(output => "model" in output).length).toBeGreaterThan(0);
		expect(memoized).toStrictEqual(bypassCascadeMemoForTesting(resolveAll));
	});
});

describe("time-sliced model refresh", () => {
	it("spreads a refresh of thousands of models across event-loop turns, then serves every row", async () => {
		await using db = await cacheDb();
		const refreshOptions = (revision: string, now: number) => ({
			providerId: PROVIDER,
			staticModels: [],
			cacheDbPath: db.path,
			now: () => now,
			fetchDynamicModels: async () => refreshSpecs(revision),
		});
		await resolveProviderModels(refreshOptions("old", 1_000), "online");
		const oldNames = db.cachedNames();
		expect(oldNames).toHaveLength(REFRESH_MODEL_COUNT);

		// Real timers on purpose: the assertion is about the event loop itself,
		// and fake timers freeze the clock the slice budget reads.
		let settled = false;
		let timerFiredMidRefresh = false;
		let namesSeenMidRefresh: string[] | undefined;
		setTimeout(() => {
			timerFiredMidRefresh = !settled;
			namesSeenMidRefresh = db.cachedNames();
		}, 0);
		let turns = 0;
		const countTurn = (): void => {
			if (settled) return;
			turns++;
			setImmediate(countTurn);
		};
		setImmediate(countTurn);

		const result = await resolveProviderModels(refreshOptions("new", 2_000), "online");
		settled = true;

		expect(timerFiredMidRefresh).toBe(true);
		expect(turns).toBeGreaterThanOrEqual(2);
		// A reader during the refresh gets the previous snapshot whole, never a partial or empty one.
		expect(namesSeenMidRefresh).toEqual(oldNames);
		const newNames = names(result.models);
		expect(newNames).toHaveLength(REFRESH_MODEL_COUNT);
		expect(newNames).not.toEqual(oldNames);
		expect(db.cachedNames()).toEqual(newNames);
	});

	it("writes no cache row when a refresh finds the stored snapshot unchanged", async () => {
		await using db = await cacheDb();
		const options = {
			providerId: PROVIDER,
			staticModels: [],
			cacheDbPath: db.path,
			now: () => 5_000,
			fetchDynamicModels: async () => refreshSpecs("same", 500),
		};
		await resolveProviderModels(options, "online");
		const before = getModelCacheWriteStats();
		expect((await resolveProviderModels(options, "online")).models).toHaveLength(500);
		const after = getModelCacheWriteStats();
		expect(after.payloadWrites - before.payloadWrites).toBe(0);
		expect(after.refreshWrites - before.refreshWrites).toBe(0);
		expect(after.skippedWrites - before.skippedWrites).toBe(1);
	});

	it("reports what each refresh write did to the stored row", async () => {
		await using db = await cacheDb();
		const models = refreshModels("outcome", 50);
		expect(await db.writeAsync(1_000, models)).toBe("written");
		expect(await db.writeAsync(1_000, models)).toBe("skipped");
		expect(await db.writeAsync(2_000, models)).toBe("refreshed");
		expect(readModelCache(PROVIDER, TTL_MS, () => 2_000, db.path)?.updatedAt).toBe(2_000);
	});

	it("lands concurrent refresh writes of many providers", async () => {
		await using db = await cacheDb();
		const providers = Array.from({ length: 40 }, (_, index) => `batch-provider-${index}`);
		const outcomes = await Promise.all(
			providers.map(provider => db.writeAsync(1_000, refreshModels("batch", 25, provider), undefined, provider)),
		);
		expect(outcomes).toEqual(providers.map(() => "written"));
		for (const provider of providers) expect(db.cachedNames(provider)).toHaveLength(25);
	});

	it("supersedes an in-flight refresh with a later landed write, which a still-later aborted write keeps", async () => {
		await using db = await cacheDb();
		const latest = refreshModels("latest", 3);
		const controller = new AbortController();
		const pending = db.writeAsync(1_000, refreshModels("stale", 200));
		expect(db.write(2_000, latest)).toBe("written");
		const aborted = db.writeAsync(3_000, refreshModels("aborted", 3), controller.signal);
		controller.abort();

		expect(await aborted).toBe("aborted");
		expect(await pending).toBe("superseded");
		expect(db.cachedNames()).toEqual(names(latest));
	});

	it("lands a refresh write when a later write of the same provider aborts before landing", async () => {
		await using db = await cacheDb();
		const earlier = refreshModels("earlier", 3);
		const controller = new AbortController();
		const pending = db.writeAsync(1_000, earlier);
		const aborted = db.writeAsync(2_000, refreshModels("aborted", 3), controller.signal);
		controller.abort();

		expect(await aborted).toBe("aborted");
		expect(await pending).toBe("written");
		expect(db.cachedNames()).toEqual(names(earlier));
	});

	it("waits out another connection's write lock without blocking the event loop", async () => {
		await using db = await cacheDb();
		expect(db.write(1_000, refreshModels("seed", 1, "lock-seed"), "lock-seed")).toBe("written");
		const models = refreshModels("locked", 20);
		const blocker = new Database(db.path);
		try {
			blocker.run("BEGIN IMMEDIATE");
			let outcome: ModelCacheWriteOutcome | undefined;
			const write = db.writeAsync(1_000, models).then(result => {
				outcome = result;
				return result;
			});

			// The write attempt runs in the microtasks ahead of this turn; SQLite's
			// busy handler would hold the thread there for its whole timeout.
			const turnStart = performance.now();
			const { promise: turned, resolve: turn } = Promise.withResolvers<void>();
			setImmediate(turn);
			await turned;
			expect(performance.now() - turnStart).toBeLessThan(500);
			expect(outcome).toBeUndefined();

			blocker.run("COMMIT");
			expect(await write).toBe("written");
		} finally {
			if (blocker.inTransaction) blocker.run("ROLLBACK");
			blocker.close();
		}
		expect(db.cachedNames()).toEqual(names(models));
	});

	it("keeps the writer running when a queued write aborts while the writer yields a spent turn", async () => {
		await using db = await cacheDb();
		const controller = new AbortController();
		const aborted = db.writeAsync(1_000, refreshModels("aborted", 3), controller.signal);
		// Spend this turn's slice budget so the writer yields before its first transaction.
		Bun.sleepSync(20);
		// Microtasks only: the row queues and the writer parks on the immediate queue.
		for (let tick = 0; tick < 50; tick++) await Promise.resolve();
		controller.abort();

		expect(await aborted).toBe("aborted");
		const landed = refreshModels("landed", 2);
		expect(await db.writeAsync(2_000, landed)).toBe("written");
		expect(db.cachedNames()).toEqual(names(landed));
	});
});
