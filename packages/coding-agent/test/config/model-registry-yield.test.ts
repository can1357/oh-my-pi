import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const PROVIDER = "bulk";
const BASE_URL = "http://bulk.test/v1";
const BULK_IDS = Array.from({ length: 3000 }, (_, index) => `bulk-model-${String(index).padStart(4, "0")}`);
const MODELS_YML = `providers:
  ${PROVIDER}:
    baseUrl: ${BASE_URL}
    api: openai-completions
    auth: none
    discovery:
      type: openai-models-list
`;

/** Serves every bulk id from `GET {baseUrl}/models`, the request openai-models-list discovery makes. */
async function fetchBulkModels(input: string | URL | Request): Promise<Response> {
	const url = input instanceof Request ? input.url : String(input);
	if (url !== `${BASE_URL}/models`) throw new Error(`unexpected discovery request: ${url}`);
	return Response.json({ data: BULK_IDS.map(id => ({ id, context_length: 65_536, max_output_tokens: 8_192 })) });
}

const modelKeys = (models: readonly Model<Api>[]) => models.map(model => `${model.provider}/${model.id}`);

describe("ModelRegistry sliced discovery merge", () => {
	const tempDirs: TempDir[] = [];
	const authStorages: AuthStorage[] = [];

	afterEach(async () => {
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		await Promise.all(tempDirs.splice(0).map(tempDir => tempDir.remove().catch(() => {})));
	});

	async function createRegistry(): Promise<ModelRegistry> {
		const tempDir = TempDir.createSync("model-registry-yield-");
		tempDirs.push(tempDir);
		const modelsPath = path.join(tempDir.path(), "models.yml");
		await Bun.write(modelsPath, MODELS_YML);
		const authStorage = await AuthStorage.create(":memory:");
		authStorages.push(authStorage);
		return new ModelRegistry(authStorage, modelsPath, {
			fetch: fetchBulkModels,
			settings: Settings.isolated({}),
			cacheDbPath: ":memory:",
		});
	}

	/**
	 * Runs one online discovery with `performance.now` advancing `stepMs` per reading (0.25ms spends a
	 * merge slice's budget every few dozen rows; 0 never does). Counts event-loop turns taken after the
	 * fetch reported done but before its rows are findable, calling `onMergeTurn` in each.
	 */
	async function discoverBulk(registry: ModelRegistry, stepMs: number, onMergeTurn?: () => void): Promise<number> {
		let clock = 0;
		const clockSpy = spyOn(performance, "now").mockImplementation(() => (clock += stepMs));
		let pending = true;
		let mergeTurns = 0;
		const turn = () => {
			if (!pending) return;
			const fetched = registry.getProviderDiscoveryState(PROVIDER)?.status === "ok";
			if (fetched && registry.find(PROVIDER, BULK_IDS[0]) === undefined) {
				mergeTurns++;
				onMergeTurn?.();
			}
			setImmediate(turn);
		};
		setImmediate(turn);
		try {
			await registry.refreshDiscoverableProviders([PROVIDER], "online");
		} finally {
			pending = false;
			clockSpy.mockRestore();
		}
		return mergeTurns;
	}

	test("merges thousands of models across turns into the unsliced catalog, serving the old one meanwhile", async () => {
		const unslicedRegistry = await createRegistry();
		unslicedRegistry.getAll("all");
		const unslicedMergeTurns = await discoverBulk(unslicedRegistry, 0);

		const slicedRegistry = await createRegistry();
		const beforeKeys = modelKeys(slicedRegistry.getAll());
		expect(beforeKeys.some(key => key.startsWith(`${PROVIDER}/`))).toBe(false);
		slicedRegistry.getAll("all");
		const pendingReads: Model<Api>[][] = [];
		const slicedMergeTurns = await discoverBulk(slicedRegistry, 0.25, () =>
			pendingReads.push(slicedRegistry.getAll()),
		);

		expect(slicedMergeTurns).toBeGreaterThanOrEqual(3);
		expect(slicedMergeTurns).toBeGreaterThan(unslicedMergeTurns);
		for (const read of pendingReads) expect(modelKeys(read)).toEqual(beforeKeys);

		const unsliced = unslicedRegistry.getAll("all");
		const sliced = slicedRegistry.getAll("all");
		expect(unsliced.filter(model => model.provider === PROVIDER)).toHaveLength(BULK_IDS.length);
		// The JSON form holds every data field of every row.
		expect(JSON.parse(JSON.stringify(sliced))).toEqual(JSON.parse(JSON.stringify(unsliced)));
	}, 60_000);
});
