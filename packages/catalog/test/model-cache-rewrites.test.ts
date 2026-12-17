import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	areModelCacheRowsAbsent,
	getModelCacheWriteStats,
	hasAnyModelCacheRowsForProviders,
	readCacheForHeaderRestore,
	readModelCache,
	readModelCaches,
	retainModelCacheConnection,
	staticCatalogSources,
	writeModelCache,
} from "@oh-my-pi/pi-catalog/model-cache";
import { fingerprintStaticModels, resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { type GeneratedProvider, getBundledModels, getBundledProviders } from "@oh-my-pi/pi-catalog/models";
import { modelsDevCatalogFallback } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { VERSION } from "@oh-my-pi/pi-utils";
import { removeWithRetries } from "../../utils/src/temp";
import rules from "../src/compat/rules.json" with { type: "json" };

const TTL_MS = 24 * 60 * 60 * 1000;
const P = "rewrite-test";
const COLUMNS =
	"provider_id, version, materialization_policy, updated_at, authoritative, static_fingerprint, header_omitted_model_ids, unrestorable_header_model_ids, header_restore_version";

function spec(id: string, provider = P): ModelSpec<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://rewrite.example.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	};
}

const model = (id: string, provider = P): Model<"openai-completions"> => buildModel(spec(id, provider));

let tempDir = "";
let dbPath = "";

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-catalog-cache-rewrites-"));
	dbPath = path.join(tempDir, "models.db");
});

afterEach(async () => {
	await removeWithRetries(tempDir);
});

function write(updatedAt: number, ids: string[], authoritative = true, provider = P, target = dbPath) {
	return writeModelCache(
		provider,
		updatedAt,
		ids.map(id => model(id, provider)),
		authoritative,
		"fp",
		target,
	);
}

const read = (at: number, provider = P) => readModelCache(provider, TTL_MS, () => at, dbPath);
const readIds = (at: number, provider = P) => read(at, provider)?.models.map(m => m.id);
const payloadWrites = () => getModelCacheWriteStats().payloadWrites;

/** Run one statement on a separate connection, as an external writer would. */
function sql(query: string, ...params: SQLQueryBindings[]): void {
	const db = new Database(dbPath);
	try {
		db.run(query, params);
	} finally {
		db.close();
	}
}

function query<T>(target: string, statement: string): T[] {
	const db = new Database(target, { readonly: true });
	try {
		return db.query<T, []>(statement).all();
	} finally {
		db.close();
	}
}

interface PayloadRow {
	updated_at: number;
	authoritative: number;
	models: string;
}

function payloadRow(target: string, providerId: string): PayloadRow | null {
	return (
		query<PayloadRow>(
			target,
			`SELECT updated_at, authoritative, models FROM model_cache WHERE provider_id = '${providerId}'`,
		)[0] ?? null
	);
}

/** Serialized `models` payload for `ids`, as this binary writes it. */
function payloadFor(ids: string[]): string {
	const otherPath = path.join(tempDir, "payload-source.db");
	write(1_000, ids, true, P, otherPath);
	const row = payloadRow(otherPath, P);
	if (!row) throw new Error("expected payload row");
	return row.models;
}

/** Copy this build's row under `policy`, the way another build's `INSERT OR REPLACE` lands. */
function writeAsOtherBuild(policy: string, updatedAt: number): void {
	sql(
		`INSERT OR REPLACE INTO model_cache (${COLUMNS}, models)
		SELECT provider_id, version, ?, ?, authoritative, static_fingerprint,
			header_omitted_model_ids, unrestorable_header_model_ids, header_restore_version, ?
		FROM model_cache WHERE provider_id = '${P}' LIMIT 1`,
		policy,
		updatedAt,
		payloadFor(["other-build"]),
	);
}

const policyRows = () =>
	query<{ policy: string }>(
		dbPath,
		`SELECT materialization_policy AS policy FROM model_cache WHERE provider_id = '${P}' ORDER BY updated_at`,
	).map(row => row.policy);

describe("model cache write churn", () => {
	it("advances freshness of an unchanged refresh without rewriting the payload row", () => {
		const before = payloadWrites();
		write(1_000, ["a", "b"]);
		write(2_000, ["a", "b"]);
		expect(payloadWrites() - before).toBe(1);
		// The multi-MB record is untouched; freshness lives in the side row.
		expect(payloadRow(dbPath, P)?.updated_at).toBe(1_000);
		expect(readModelCache(P, TTL_MS, () => 2_500, dbPath)).toMatchObject({
			updatedAt: 2_000,
			fresh: true,
			authoritative: true,
		});

		// An identical repeat is a complete no-op.
		const skippedBefore = getModelCacheWriteStats().skippedWrites;
		write(2_000, ["a", "b"]);
		expect(getModelCacheWriteStats().skippedWrites - skippedBefore).toBe(1);
		expect(payloadWrites() - before).toBe(1);
	});

	it("flips authority without rewriting an unchanged payload", () => {
		write(1_000, ["a"]);
		const before = payloadWrites();
		write(2_000, ["a"], false);
		expect(payloadWrites()).toBe(before);
		// The side row carries freshness and retry authority only; the payload still
		// records that its models came from an authoritative discovery result.
		expect(read(2_000)).toMatchObject({ authoritative: false, updatedAt: 2_000, payloadAuthoritative: true });
		expect(payloadRow(dbPath, P)?.authoritative).toBe(1);
	});

	it("rewrites a changed payload and drops the stale freshness row", () => {
		write(1_000, ["a"]);
		write(2_000, ["a"]);
		const before = payloadWrites();
		write(3_000, ["a", "c"], false);
		expect(payloadWrites() - before).toBe(1);
		expect(read(3_000)).toMatchObject({ updatedAt: 3_000, authoritative: false });
		expect(readIds(3_000)).toEqual(["a", "c"]);
		expect(query(dbPath, "SELECT * FROM model_cache_freshness")).toEqual([]);
	});

	it("revalidates header provenance even when the model payload is unchanged", () => {
		write(1_000, ["a"]);
		const before = read(1_000);
		expect(before?.headerOmittedModelIds).toEqual([]);
		sql(`UPDATE model_cache SET header_omitted_model_ids = '["a"]'`);
		const after = read(1_000);
		expect(after?.models).toBe(before?.models);
		expect(after?.headerOmittedModelIds).toEqual(["a"]);
		sql("UPDATE model_cache SET header_omitted_model_ids = 'invalid'");
		expect(read(1_000)).toBeNull();
		expect(payloadRow(dbPath, P)).toBeNull();
	});

	it("an offline batch restores tenant headers privately and honors each manager's TTL", async () => {
		const source = model("shared-id");
		const headers = { "X-Tenant": "seed" };
		const options = {
			providerId: P,
			staticModels: [source],
			cacheDbPath: dbPath,
			now: () => 2_000,
			fetchDynamicModels: async () => null,
		};
		writeModelCache(
			"tenant-a",
			1_000,
			[{ ...source, headers }],
			true,
			fingerprintStaticModels(options.staticModels),
			dbPath,
			[],
			headers,
		);
		const batch = readModelCaches<"openai-completions">(["tenant-a", "tenant-b"], TTL_MS, options.now, dbPath);
		const resolveA = (cacheTtlMs: number, tenant: string) =>
			resolveProviderModels(
				{ ...options, cacheProviderId: "tenant-a", cacheTtlMs, restorableHeaderFallback: { "X-Tenant": tenant } },
				"offline",
				batch,
			);
		const stale = await resolveA(500, "a");
		const fresh = await resolveA(1_000, "b");
		const miss = await resolveProviderModels({ ...options, cacheProviderId: "tenant-b" }, "offline", batch);
		expect(stale.stale).toBe(true);
		expect(stale.models[0]?.headers).toEqual({ "X-Tenant": "a" });
		expect(fresh.stale).toBe(false);
		expect(fresh.models[0]?.headers).toEqual({ "X-Tenant": "b" });
		expect(batch.get("tenant-a")?.models[0].headers).toBeUndefined();
		expect(miss.source).toBe("bundled");
		expect(miss.models[0]?.headers).toBeUndefined();
	});

	it("does not parse or discard an unreadable payload when checking its presence", () => {
		write(1_000, ["a"]);
		sql("UPDATE model_cache SET models = 'invalid'");
		expect(areModelCacheRowsAbsent(["unrelated"], dbPath)).toBe(true);
		expect(areModelCacheRowsAbsent(["unrelated", P], dbPath)).toBe(false);
		expect(payloadRow(dbPath, P)?.models).toBe("invalid");
	});

	it("batch reads isolate corrupt rows, observe repairs and refresh side rows, and age preloaded entries", () => {
		using _connection = retainModelCacheConnection(dbPath);
		const load = (now: number) => readModelCaches(["absent", "good", "bad", "good"], 100, () => now, dbPath);
		for (const id of ["good", "bad"]) write(1_000, ["initial"], true, id);
		const first = load(1_000);
		expect(first.size).toBe(2);
		expect(first.get("good")?.fresh).toBe(true);

		sql("UPDATE model_cache SET header_omitted_model_ids = 'invalid' WHERE provider_id = 'bad'");
		sql("UPDATE model_cache SET models_hash = '' WHERE provider_id = 'good'");
		const stale = load(2_000);
		expect([...stale.keys()]).toEqual(["good"]);
		// The legacy writer left no hash. Its actual bytes still identify the parsed models.
		expect(stale.get("good")?.models).toBe(first.get("good")?.models);
		expect(stale.get("good")?.payloadIdentity).toBeUndefined();
		expect(stale.get("good")?.fresh).toBe(false);
		expect(payloadRow(dbPath, "bad")).toBeNull();
		sql("UPDATE model_cache SET models = '[]' WHERE provider_id = 'good'");
		expect(load(2_000).get("good")?.models).toEqual([]);

		write(2_000, ["recovered"], true, "bad");
		write(3_000, ["recovered"], false, "bad");
		write(3_000, ["new"], true, "absent");
		const recovered = load(3_000);
		expect(recovered.get("absent")?.models[0].id).toBe("new");
		expect(recovered.get("bad")).toMatchObject({ updatedAt: 3_000, authoritative: false, fresh: true });
		expect(recovered.get("bad")?.models[0].id).toBe("recovered");
	});

	it("does not reuse a retained connection's change counter after reopening the same path", () => {
		const freshAt = (now: number) => readModelCaches([P, "absent"], 100, () => now, dbPath).get(P);
		{
			using _connection = retainModelCacheConnection(dbPath);
			write(1_000, ["original"]);
			expect(freshAt(1_000)?.fresh).toBe(true);
			expect(freshAt(2_000)?.fresh).toBe(false);
		}
		sql("UPDATE model_cache SET models = '[]'");
		using _reopened = retainModelCacheConnection(dbPath);
		expect(freshAt(1_000)?.models).toEqual([]);
	});

	it("ignores a side row left behind by a payload another writer replaced", () => {
		write(1_000, ["a"]);
		write(5_000, ["a"]);
		// Simulate an older binary rewriting the payload without knowing the side table.
		sql("UPDATE model_cache SET updated_at = 3000, authoritative = 0");
		expect(read(3_000)).toMatchObject({ updatedAt: 3_000, authoritative: false });
	});

	it("re-reads a row an older binary replaced without recording its payload hash", () => {
		write(1_000, ["a"]);
		expect(readIds(1_000)).toEqual(["a"]);
		sql(
			`INSERT OR REPLACE INTO model_cache (${COLUMNS}, models) SELECT ${COLUMNS}, ? FROM model_cache WHERE provider_id = '${P}'`,
			payloadFor(["a", "legacy"]),
		);
		expect(readIds(1_000)).toEqual(["a", "legacy"]);
	});

	it("re-reads and rewrites a payload edited in place", () => {
		write(1_000, ["a"]);
		expect(readIds(1_000)).toEqual(["a"]);
		sql("UPDATE model_cache SET models = ?", payloadFor(["a", "edited"]));
		expect(readIds(1_000)).toEqual(["a", "edited"]);
		// Writing the original snapshot again must replace the edited row, not skip it as unchanged.
		write(1_000, ["a"]);
		expect(readIds(1_000)).toEqual(["a"]);
	});

	it("uses a plain snapshot offline until a compact refresh wins in every startup reader", () => {
		const legacyPolicy = `app-${VERSION}:builder-2:rules-${rules.version}-${rules.hash}`;
		const ids = [P, "absent"];
		expect(areModelCacheRowsAbsent([P], dbPath)).toBe(true);
		write(1_000, ["previous"]);
		sql("UPDATE model_cache SET materialization_policy = ?", legacyPolicy);
		expect(areModelCacheRowsAbsent(ids, dbPath)).toBe(false);
		expect(readIds(2_000)).toEqual(["previous"]);
		write(2_000, ["current-a", "current-b"]);
		expect(
			readModelCaches(ids, TTL_MS, () => 2_000, dbPath)
				.get(P)
				?.models.map(m => m.id),
		).toEqual(["current-a", "current-b"]);
		expect(staticCatalogSources(ids, TTL_MS, 2_000, dbPath)?.updatedAt.get(P)).toBe(2_000);
		expect(
			query(dbPath, `SELECT updated_at FROM model_cache WHERE materialization_policy = '${legacyPolicy}'`),
		).toEqual([{ updated_at: 1_000 }]);
		// An unreadable preferred version still shadows the previous plain payload.
		sql("UPDATE model_cache SET version = version + 1 WHERE materialization_policy != ?", legacyPolicy);
		expect(read(2_000)).toBeNull();
		expect(readModelCaches(ids, TTL_MS, () => 2_000, dbPath).size).toBe(0);
		expect(areModelCacheRowsAbsent(ids, dbPath)).toBe(true);
		expect(staticCatalogSources(ids, TTL_MS, 2_000, dbPath)?.members.size).toBe(0);
	});

	it("restores independently writable and enumerable compat records through chained references", () => {
		const rows = ["anchor", "sibling", "chained"].map(id =>
			buildModel({
				...spec(id),
				headers: { "X-Route": "fixture" },
				compat: { reasoningEffortMap: { high: "high-test" } },
			}),
		);
		writeModelCache(P, 1_000, rows, true, "fp", dbPath);
		sql(`UPDATE model_cache SET models = json_set(models,
			'$[0].compat.__proto__', json('[{"effort":"original"}]'), '$[2].compat', 1)`);
		const entry = readCacheForHeaderRestore<"openai-completions">(P, TTL_MS, () => 1_000, dbPath);
		if (!entry) throw new Error("missing compact models");
		const [anchor, sibling, chained] = entry.models;
		for (const row of [sibling, chained]) {
			expect(Object.keys(row.compat)).toEqual(Object.keys(anchor.compat));
			expect(JSON.stringify(row.compat)).toBe(JSON.stringify(anchor.compat));
			expect(Object.getPrototypeOf(row.compat)).toBe(Object.prototype);
		}
		const settings = (row: typeof anchor) => Reflect.get(row.compat, "__proto__") as { effort: string }[];
		anchor.compat.reasoningEffortMap.high = "anchor-only";
		sibling.compat.reasoningEffortMap.high = "sibling-only";
		settings(sibling)[0].effort = "sibling-only";
		settings(chained).push({ effort: "chained-only" });
		expect(chained.compat.reasoningEffortMap.high).toBe("high-test");
		expect(settings(anchor)).toEqual([{ effort: "original" }]);
		expect(settings(chained)[0].effort).toBe("original");
		expect(settings(sibling)).toEqual([{ effort: "sibling-only" }]);
	});

	it("rejects a compat reference with no preceding anchor and reloads a repaired row", () => {
		write(1_000, ["only"]);
		sql("UPDATE model_cache SET models = json_set(models, '$[0].compat', 0)");
		expect(read(1_000)).toBeNull();
		expect(payloadRow(dbPath, P)).toBeNull();
		write(2_000, ["repaired"]);
		expect(readIds(2_000)).toEqual(["repaired"]);
	});

	it("keeps this build's row when another app version writes the same provider", () => {
		write(1_000, ["a"]);
		writeAsOtherBuild("app-0.0.0:builder-1:rules-other", 2_000);
		expect(readIds(2_000)).toEqual(["a"]);
		// An unchanged rewrite by this build only advances freshness; the other build's row stays.
		const before = payloadWrites();
		write(3_000, ["a"]);
		expect(payloadWrites()).toBe(before);
		expect(policyRows()).toHaveLength(2);
	});

	it("prunes other builds' rows to the most recently written ones on a payload write", () => {
		write(1_000, ["a"]);
		for (let i = 1; i <= 4; i++) writeAsOtherBuild(`app-0.0.${i}:builder-1:rules-other`, 1_000 + i);
		write(9_000, ["a", "b"]);
		const rows = policyRows();
		expect(rows).toHaveLength(3);
		expect(rows.slice(0, 2)).toEqual(["app-0.0.3:builder-1:rules-other", "app-0.0.4:builder-1:rules-other"]);
		expect(readIds(9_000)).toEqual(["a", "b"]);
	});

	it("rekeys a provider-keyed table from an older build without losing its rows", () => {
		sql(`
			CREATE TABLE model_cache (
				provider_id TEXT PRIMARY KEY,
				version INTEGER NOT NULL,
				materialization_policy TEXT NOT NULL DEFAULT '',
				updated_at INTEGER NOT NULL,
				authoritative INTEGER NOT NULL DEFAULT 0,
				static_fingerprint TEXT NOT NULL DEFAULT '',
				header_omitted_model_ids TEXT NOT NULL DEFAULT '[]',
				unrestorable_header_model_ids TEXT NOT NULL DEFAULT '[]',
				header_restore_version INTEGER NOT NULL DEFAULT 0,
				models_hash TEXT NOT NULL DEFAULT '',
				models TEXT NOT NULL
			)
		`);
		sql(
			"INSERT INTO model_cache (provider_id, version, materialization_policy, updated_at, models) VALUES (?, 15, ?, 500, '[]')",
			P,
			"app-0.0.0:builder-1:rules-old",
		);
		write(1_000, ["a"]);
		expect(policyRows()).toEqual(["app-0.0.0:builder-1:rules-old", expect.stringMatching(/^app-/)]);
		// The older build's provider-keyed upsert now replaces only its own row.
		writeAsOtherBuild("app-0.0.0:builder-1:rules-old", 2_000);
		expect(readIds(2_000)).toEqual(["a"]);
		expect(policyRows()).toHaveLength(2);
	});

	it("does not re-persist an unchanged snapshot while discovery keeps failing", async () => {
		const provider = "failing-discovery-test";
		let online = true;
		let clock = 10_000;
		const options = {
			providerId: provider,
			staticModels: [spec("static-a", provider)],
			cacheDbPath: dbPath,
			now: () => clock,
			fetchDynamicModels: async () => {
				if (!online) throw new Error("offline");
				return [spec("dynamic-a", provider)];
			},
		};
		await resolveProviderModels(options, "online");
		online = false;
		clock += 60_000;
		await resolveProviderModels(options, "online");
		const before = payloadWrites();
		const row = payloadRow(dbPath, provider);
		for (let attempt = 0; attempt < 3; attempt++) {
			clock += 5 * 60_000;
			await resolveProviderModels(options, "online");
		}
		expect(payloadWrites()).toBe(before);
		expect(payloadRow(dbPath, provider)).toEqual(row);
		// Freshness still advances so the non-authoritative retry backoff holds.
		expect(read(clock, provider)).toMatchObject({ updatedAt: clock, authoritative: false });
		expect(readIds(clock, provider)?.sort()).toEqual(["dynamic-a", "static-a"]);
	});

	it("reads back every bundled provider snapshot it writes", () => {
		const rejected: string[] = [];
		for (const providerId of getBundledProviders()) {
			const models = getBundledModels(providerId as GeneratedProvider);
			writeModelCache(providerId, Date.now(), models, false, "fp", dbPath);
			const entry = readModelCache(providerId, TTL_MS, Date.now, dbPath);
			if (entry?.models.length !== models.length) rejected.push(providerId);
		}
		expect(rejected).toEqual([]);
	});

	it("keeps an offline fallback snapshot instead of writing and deleting it every startup", async () => {
		const offlineFetch: FetchImpl = async () => {
			throw new Error("offline");
		};
		const modelsDev = modelsDevCatalogFallback("azure", offlineFetch);
		if (!modelsDev) throw new Error("azure has no shared catalog fallback");
		const options = { providerId: "azure", modelsDev, cacheDbPath: dbPath };
		const bundled = getBundledModels("azure");
		expect(bundled.some(m => m.baseUrl === "")).toBe(true);

		await resolveProviderModels(options, "online");
		expect(readModelCache("azure", TTL_MS, Date.now, dbPath)?.models.length).toBe(bundled.length);
		const before = payloadWrites();
		await resolveProviderModels(options, "online");
		expect(payloadWrites()).toBe(before);
		expect(readModelCache("azure", TTL_MS, Date.now, dbPath)?.models.length).toBe(bundled.length);
	});
});

// A physically corrupt models.db must not permanently disable the model cache.
// On an unrecoverable SQLITE_CORRUPT/NOTADB failure the shared cache quarantines
// the broken file, recreates a fresh database, and retries the operation once.
describe("model cache corruption self-heal", () => {
	const quarantined = async () => (await fs.readdir(tempDir)).filter(name => name.startsWith("models.db.corrupt-"));
	const ext = "runtime-ext";

	it("quarantines a SQLITE_CORRUPT cache and persists the authoritative catalog", async () => {
		write(Date.now(), ["bootstrap"], true, ext);
		// Fold the WAL in, then clobber every byte after the 100-byte header — a
		// valid header over garbage pages yields SQLITE_CORRUPT.
		sql("PRAGMA wal_checkpoint(TRUNCATE)");
		await removeWithRetries(`${dbPath}-wal`);
		await removeWithRetries(`${dbPath}-shm`);
		const buf = await fs.readFile(dbPath);
		buf.fill(0xff, 100);
		await fs.writeFile(dbPath, buf);

		// A read of the corrupt file must not throw and must self-heal to an empty cache.
		expect(readModelCache(ext, TTL_MS, Date.now, dbPath)).toBeNull();
		expect((await quarantined()).length).toBeGreaterThan(0);
		// The live catalog now persists into the recreated database and a later read sees it.
		write(Date.now(), ["discovered-a", "discovered-b"], true, ext);
		expect(readIds(Date.now(), ext)).toEqual(["discovered-a", "discovered-b"]);
	});

	it("recreates a SQLITE_NOTADB cache on write so discovery can persist, never quarantining a healthy one", async () => {
		write(Date.now(), ["bootstrap"], true, ext);
		expect(readIds(Date.now(), ext)).toEqual(["bootstrap"]);
		expect(await quarantined()).toEqual([]);
		await fs.writeFile(dbPath, Buffer.from("not a database".repeat(64)));

		write(Date.now(), ["discovered"], true, ext);
		expect((await quarantined()).length).toBeGreaterThan(0);
		expect(readIds(Date.now(), ext)).toEqual(["discovered"]);
	});

	it("reports whether exact or credential-scoped prefix rows exist without creating a missing db", async () => {
		const missingPath = path.join(path.dirname(dbPath), "does-not-exist.db");
		expect(hasAnyModelCacheRowsForProviders(["openrouter", "litellm"], missingPath)).toBe(false);
		expect(await Bun.file(missingPath).exists()).toBe(false);

		write(1_000, ["a"], true, "anthropic");
		expect(hasAnyModelCacheRowsForProviders(["openrouter", "litellm"], dbPath)).toBe(false);

		write(1_000, ["b"], true, "openrouter:pseudo-api:abc123");
		expect(hasAnyModelCacheRowsForProviders(["litellm"], dbPath)).toBe(false);
		expect(hasAnyModelCacheRowsForProviders(["openrouter", "litellm"], dbPath)).toBe(true);
		expect(hasAnyModelCacheRowsForProviders(["openrouter"], dbPath)).toBe(true);
		expect(hasAnyModelCacheRowsForProviders(["open"], dbPath)).toBe(false);
	});
});
