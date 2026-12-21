import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getModelCacheWriteStats, readModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import type { Api, ModelSpec, Provider } from "@oh-my-pi/pi-catalog/types";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

function spec<TApi extends Api>(
	api: TApi,
	provider: Provider,
	id: string,
	overrides: Partial<ModelSpec<TApi>> = {},
): ModelSpec<TApi> {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl: "",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
		...overrides,
	} as ModelSpec<TApi>;
}

async function withTempDir<T>(body: (dir: string) => Promise<T>): Promise<T> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-catalog-retained-roster-"));
	try {
		return await body(dir);
	} finally {
		await removeWithRetries(dir);
	}
}

const NAMESPACE = "custom:endpoint";
const bundled = spec("openai-completions", "custom", "bundled-model", { contextWindow: 200_000 });
const listed = spec("openai-completions", "custom", "listed-model", { contextWindow: 90_000 });

/** An authoritative endpoint that lists `listed` while up, under a shared catalog that describes it otherwise. */
function endpoint(dir: string) {
	const state = { up: true, staticModels: [bundled] as ModelSpec<"openai-completions">[] };
	const options = () => ({
		providerId: "custom",
		cacheDbPath: path.join(dir, "models.db"),
		cacheProviderId: NAMESPACE,
		staticModels: state.staticModels,
		dynamicModelsAuthoritative: true,
		// The endpoint's description wins, as for a redirected manager: its rows outlive a
		// catalog upgrade, and its input and reasoning replace the catalog's.
		retainedRowsAuthoritative: true,
		dynamicInputAuthoritative: true,
		dynamicReasoningAuthoritative: true,
		fetchDynamicModels: async () => {
			if (!state.up) throw new Error("endpoint down");
			return [listed];
		},
		modelsDev: {
			additiveOnly: true,
			fetch: async () => [],
			map: () => [{ ...listed, name: "Shared catalog row", contextWindow: 500_000 }],
		},
	});
	const stored = () => readModelCache(NAMESPACE, 3_600_000, Date.now, path.join(dir, "models.db"));
	return { state, options, stored };
}

const ids = (models: readonly { id: string }[]) => models.map(model => model.id).sort();

test("a failed refresh keeps the endpoint's last roster and its description over the shared catalog", async () => {
	await withTempDir(async dir => {
		const { state, options, stored } = endpoint(dir);
		const listedOnce = await resolveProviderModels(options(), "online");
		expect(listedOnce.models.find(model => model.id === "listed-model")?.contextWindow).toBe(90_000);

		state.up = false;
		const failed = await resolveProviderModels(options(), "online");
		expect(failed).toMatchObject({ stale: true, retainedRoster: true });
		expect(ids(failed.models)).toEqual(["listed-model"]);
		// The endpoint's last answer still sits over the shared catalog, as a live answer does.
		expect(failed.models.find(model => model.id === "listed-model")?.contextWindow).toBe(90_000);
		expect(stored()).toMatchObject({ authoritative: false, payloadAuthoritative: true });
	});
});

test("a failed refresh across a catalog upgrade keeps the stored roster authoritative", async () => {
	await withTempDir(async dir => {
		const { state, options, stored } = endpoint(dir);
		await resolveProviderModels(options(), "online");

		// A new bundle changes the static catalog the stored roster was merged with.
		state.up = false;
		state.staticModels = [{ ...bundled, contextWindow: 300_000 }];
		const failed = await resolveProviderModels(options(), "online");
		expect(failed.retainedRoster).toBe(true);
		expect(stored()).toMatchObject({ authoritative: false, payloadAuthoritative: true });

		// So the next start, and the next failure, still offer only what the endpoint listed.
		for (const strategy of ["offline", "online"] as const) {
			const again = await resolveProviderModels(options(), strategy);
			expect(again.retainedRoster).toBe(true);
			expect(ids(again.models)).toEqual(["listed-model"]);
		}
	});
});

test("a failed refresh across a catalog upgrade keeps the endpoint's limits for a listed catalog id", async () => {
	await withTempDir(async dir => {
		const { state, options, stored } = endpoint(dir);
		const describedBundled = { ...bundled, contextWindow: 90_000 };
		const fetchDynamicModels = async () => {
			if (!state.up) throw new Error("endpoint down");
			return [describedBundled];
		};
		await resolveProviderModels({ ...options(), fetchDynamicModels }, "online");

		// The new bundle says 300K for the same id; the endpoint's last word was 90K.
		state.up = false;
		state.staticModels = [{ ...bundled, contextWindow: 300_000 }];
		const failed = await resolveProviderModels({ ...options(), fetchDynamicModels }, "online");
		expect(failed.models.find(model => model.id === "bundled-model")?.contextWindow).toBe(90_000);
		expect(stored()?.models.find(model => model.id === "bundled-model")?.contextWindow).toBe(90_000);
	});
});

test("a migrated id in a retained roster takes the new catalog row with the endpoint's description", async () => {
	await withTempDir(async dir => {
		const { state, options } = endpoint(dir);
		const describedBundled = { ...bundled, contextWindow: 90_000, maxTokens: 900, input: ["text" as const] };
		const migrating = () => ({
			...options(),
			dropCachedModelIdsOnStaticMismatch: ["bundled-model"],
			fetchDynamicModels: async () => {
				if (!state.up) throw new Error("endpoint down");
				return [describedBundled];
			},
		});
		await resolveProviderModels(migrating(), "online");

		state.up = false;
		state.staticModels = [
			{ ...bundled, contextWindow: 300_000, maxTokens: 30_000, input: ["text", "image"], reasoning: true },
		];
		const failed = await resolveProviderModels(migrating(), "online");
		expect(failed.retainedRoster).toBe(true);
		expect(failed.models.find(model => model.id === "bundled-model")).toMatchObject({
			contextWindow: 90_000,
			maxTokens: 900,
			input: ["text"],
			reasoning: false,
		});
	});
});

test("a migrated id in a retained roster keeps the endpoint's effort ladder and its off-switch", async () => {
	await withTempDir(async dir => {
		const { state, options } = endpoint(dir);
		const laddered = {
			...bundled,
			reasoning: true,
			thinking: { mode: "effort" as const, efforts: [Effort.Low, Effort.High], defaultLevel: Effort.High },
			compat: { supportsReasoningEffort: true, reasoningDisableMode: "none-effort" as const },
		};
		const migrating = () => ({
			...options(),
			dropCachedModelIdsOnStaticMismatch: ["bundled-model"],
			fetchDynamicModels: async () => {
				if (!state.up) throw new Error("endpoint down");
				return [laddered];
			},
		});
		await resolveProviderModels(migrating(), "online");

		state.up = false;
		state.staticModels = [{ ...bundled, contextWindow: 300_000, reasoning: true }];
		const failed = await resolveProviderModels(migrating(), "online");
		const row = failed.models.find(model => model.id === "bundled-model");
		expect(row?.thinking).toMatchObject({ efforts: [Effort.Low, Effort.High], defaultLevel: Effort.High });
		expect(row?.compat).toMatchObject({ supportsReasoningEffort: true, reasoningDisableMode: "none-effort" });
	});
});

/** Resolves once `count` rows wait for the cache writer, checking at each turn of the event loop. */
async function untilQueued(count: number): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (getModelCacheWriteStats().queuedWrites < count) {
		if (Date.now() > deadline) throw new Error(`fewer than ${count} cache writes ever queued`);
		await new Promise(resolve => setImmediate(resolve));
	}
}

test("a failed refresh's two cache writes never replace a newer list another refresh stores between them", async () => {
	await withTempDir(async dir => {
		const { state, options, stored } = endpoint(dir);
		await resolveProviderModels(options(), "online");
		// A catalog upgrade makes the failed refresh rewrite the retained roster, so its first write queues.
		state.up = false;
		state.staticModels = [{ ...bundled, contextWindow: 300_000 }];
		// Another connection holds the write lock, so the rows wait in the writer's queue, in this order:
		// the failed refresh's first write, then the newer list. Releasing the lock lands both, and only
		// then does the failed refresh issue its second write.
		const lock = new Database(path.join(dir, "models.db"));
		try {
			lock.run("BEGIN IMMEDIATE");
			const queuedBefore = getModelCacheWriteStats().queuedWrites;
			const failed = resolveProviderModels(options(), "online");
			await untilQueued(queuedBefore + 1);
			const newer = spec("openai-completions", "custom", "newer-model", { contextWindow: 70_000 });
			const succeeded = resolveProviderModels({ ...options(), fetchDynamicModels: async () => [newer] }, "online");
			await untilQueued(queuedBefore + 2);
			lock.run("COMMIT");
			await Promise.all([failed, succeeded]);
		} finally {
			lock.close();
		}
		expect(ids(stored()?.models ?? [])).toEqual(["newer-model"]);
	});
});
