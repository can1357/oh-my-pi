import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AuthStorage, REMOTE_REFRESH_SENTINEL, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import {
	AUTH_BROKER_CAPABILITIES_HEADER,
	AUTH_BROKER_CAPABILITY_CODEX_METER_BLOCK_SCOPES,
	AUTH_BROKER_VERSION_HEADER,
	AuthBrokerClient,
	type SnapshotResponse,
	type SnapshotStreamEvent,
	RemoteAuthCredentialStore,
} from "@oh-my-pi/pi-ai/auth-broker";
import { AuthBrokerError } from "@oh-my-pi/pi-ai/error";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { googleAiUltraUsageProvider } from "@oh-my-pi/pi-ai/usage/google-ai-ultra";
import * as utils from "@oh-my-pi/pi-utils";
import { logger, VERSION } from "@oh-my-pi/pi-utils";
import { removeWithRetries } from "../../utils/src/temp";
import {
	BROKER_TOKEN,
	type BrokerFixture,
	fetchSnapshotOk,
	isolateAnthropicEnv,
	mintOAuthCredential,
	startBrokerFixture,
	waitUntil,
} from "./helpers/tai9";

const AUTH = { Authorization: `Bearer ${BROKER_TOKEN}` };
const CODEX_KEY = "openai-codex:oauth";
type Block = NonNullable<SnapshotResponse["credentials"][number]["blocks"]>[number];
type StreamEvent<K extends SnapshotStreamEvent["kind"]> = Extract<SnapshotStreamEvent, { kind: K }>;

function fetchVia(editHeaders: (headers: Headers) => void): typeof fetch {
	return Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			editHeaders(headers);
			return fetch(input, { ...init, headers });
		},
		{ preconnect: fetch.preconnect },
	);
}

const legacyFetch = () => fetchVia(headers => headers.delete(AUTH_BROKER_CAPABILITIES_HEADER));
const rotatedToken = () => ({
	...mintOAuthCredential("a", Date.now() + 120_000),
	access: "access-rotated",
	refresh: "refresh-rotated",
});

function withDb<T>(dbPath: string, fn: (db: Database) => T): T {
	const db = new Database(dbPath);
	try {
		return fn(db);
	} finally {
		db.close();
	}
}

function rawCodexBlocks(dbPath: string, credentialId: number) {
	return withDb(dbPath, db =>
		db
			.query<{ block_scope: string; blocked_until_ms: number; updated_at: number }, [number, string]>(
				"SELECT block_scope, blocked_until_ms, updated_at FROM auth_credential_blocks WHERE credential_id = ? AND provider_key = ? ORDER BY block_scope",
			)
			.all(credentialId, CODEX_KEY),
	);
}

function blockCodex(storage: AuthStorage, credentialId: number, blockScope: string, blockedUntilMs: number): void {
	storage.blocks.upsert({ credentialId, providerKey: CODEX_KEY, blockScope, blockedUntilMs });
}

/** Codex login with a `chat` block and a later `spark` block. */
async function seedCodexBlocks(storage: AuthStorage) {
	const [credential] = await storage.credentials.upsert("openai-codex", mintOAuthCredential("codex"));
	if (!credential) throw new Error("expected Codex credential");
	const seeded = { id: credential.id, chat: Date.now() + 60_000, spark: Date.now() + 120_000 };
	blockCodex(storage, seeded.id, "chat", seeded.chat);
	blockCodex(storage, seeded.id, "spark", seeded.spark);
	return seeded;
}

const codexBlock = (blockScope: string, blockedUntilMs: number, updatedAtMs: number) => ({
	providerKey: CODEX_KEY,
	blockScope,
	blockedUntilMs,
	updatedAtMs,
});
const blocksOf = (snapshot: Pick<SnapshotResponse, "credentials">, id: number) =>
	snapshot.credentials.find(entry => entry.id === id)?.blocks ?? [];
const scopes = (blocks: Block[]) => blocks.map(block => [block.blockScope, block.blockedUntilMs]);
const maxUpdatedAt = (blocks: Block[]) => Math.max(...blocks.map(block => block.updatedAtMs ?? 0));

async function withStream(
	client: AuthBrokerClient,
	fn: (iter: AsyncGenerator<SnapshotStreamEvent>) => Promise<void>,
): Promise<void> {
	const controller = new AbortController();
	const iter = client.openSnapshotStream({ signal: controller.signal });
	try {
		await fn(iter);
	} finally {
		controller.abort();
		await iter.return(undefined).catch(() => {});
	}
}

async function firstSnapshot(iter: AsyncGenerator<SnapshotStreamEvent>): Promise<StreamEvent<"snapshot">> {
	const first = await iter.next();
	if (first.done || first.value.kind !== "snapshot") throw new Error("expected snapshot frame");
	return first.value;
}

async function nextEvent<K extends SnapshotStreamEvent["kind"]>(
	iter: AsyncGenerator<SnapshotStreamEvent>,
	kind: K,
	predicate: (event: StreamEvent<K>) => boolean = () => true,
): Promise<StreamEvent<K>> {
	for (let res = await iter.next(); !res.done; res = await iter.next()) {
		if (res.value.kind === kind && predicate(res.value as StreamEvent<K>)) return res.value as StreamEvent<K>;
	}
	throw new Error(`stream ended before a matching ${kind} frame`);
}

describe("auth-broker wire surface", () => {
	let tempDir = "";
	let fx: BrokerFixture;
	isolateAnthropicEnv();

	beforeEach(async () => {
		fx = await startBrokerFixture();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fx.close();
		if (tempDir) await removeWithRetries(tempDir);
		tempDir = "";
	});

	test.each([
		["GET", "/v1/healthz", false, 200],
		["GET", "/v1/snapshot", false, 401],
		["GET", "/v1/snapshot/stream", false, 401],
		["GET", "/v1/usage/history", false, 401],
		["POST", "/v1/usage/observed", false, 401],
		["GET", "/v1/nope", true, 404],
	])("%s %s (authorized: %p) answers %d", async (method, pathname, authorized, status) => {
		const res = await fetch(`${fx.handle.url}${pathname}`, { method, headers: authorized ? AUTH : {} });
		expect(res.status).toBe(status);
	});

	test("GET /v1/snapshot orders tied credential blocks by updatedAtMs", async () => {
		const id = fx.storage.credentials.snapshot().credentials[0]!.id;
		const block = {
			credentialId: id,
			providerKey: "anthropic:oauth",
			blockScope: "",
			blockedUntilMs: Date.now() + 60_000,
		};
		// SQLite's primary key cannot hold this tie, so only the server's sort decides the wire
		// order; it must match the client store's canonical order (oldest update first).
		vi.spyOn(fx.storage.blocks, "list").mockReturnValue([
			{ ...block, updatedAtMs: 2_000 },
			{ ...block, updatedAtMs: 1_000 },
		]);
		const { snapshot } = await fetchSnapshotOk(fx.client());
		expect(blocksOf(snapshot, id).map(entry => entry.updatedAtMs)).toEqual([1_000, 2_000]);
	});

	test("preserves an HTTP rejection when the caller aborts while reading its body", async () => {
		const caller = new AbortController();
		const client = new AuthBrokerClient({
			url: "http://broker.invalid",
			token: BROKER_TOKEN,
			maxRetries: 0,
			fetchImpl: (async (_input, init) => {
				const signal = init?.signal;
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("forbidden"));
						signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
					},
					// Asked for more only once the client has read the first chunk.
					pull() {
						caller.abort();
					},
				});
				return new Response(body, { status: 401 });
			}) as typeof fetch,
		});
		const error = await client.fetchSnapshot({ signal: caller.signal }).catch((e: unknown) => e);
		expect(caller.signal.aborted).toBe(true);
		expect(error).toBeInstanceOf(AuthBrokerError);
		expect(error).toMatchObject({ status: 401 });
	});

	test("GET /v1/usage forwards an encoded provider filter and keeps aggregate requests unfiltered", async () => {
		const reports = vi.spyOn(fx.storage.usage, "reports").mockResolvedValue([]);
		const client = fx.client();
		await client.fetchUsage({ provider: "custom/provider + alias" });
		await client.fetchUsage();
		expect(reports.mock.calls.map(call => call[0]?.provider)).toEqual(["custom/provider + alias", undefined]);
	});

	test("GET /v1/usage neither probes nor shares the host's device-bound allowance", async () => {
		const provider = googleAiUltraUsageProvider.id;
		await fx.storage.credentials.upsert(provider, mintOAuthCredential("host", Date.now() + 3_600_000));
		let probes = 0;
		fx.storage.usage.setProvider(provider, {
			...googleAiUltraUsageProvider,
			async fetchUsage() {
				probes++;
				return { provider, fetchedAt: Date.now(), limits: [], metadata: { accountId: "account-host" } };
			},
		});
		const client = fx.client();
		expect((await client.fetchUsage({ provider })).reports).toEqual([]);
		expect(probes).toBe(0);
		expect(await fx.storage.usage.reports({ provider })).toHaveLength(1);
		expect((await client.fetchUsage({ provider })).reports).toEqual([]);
		expect(probes).toBe(1);
	});

	test("GET /v1/usage outlives the base timeout for a serialized account batch", async () => {
		vi.useFakeTimers();
		const response = Promise.withResolvers<Response>();
		let usageSignal: AbortSignal | undefined;
		const client = new AuthBrokerClient({
			url: "http://broker.invalid",
			token: BROKER_TOKEN,
			timeoutMs: 10_000,
			maxRetries: 0,
			fetchImpl: (async (_input, init) => {
				usageSignal = init?.signal ?? undefined;
				return response.promise;
			}) as typeof fetch,
		});
		try {
			const usage = client.fetchUsage({ maxAccountsPerProvider: 3 });
			await Promise.resolve();
			const baseTimeout = AbortSignal.timeout(10_000);
			vi.advanceTimersByTime(10_001);
			await Promise.resolve();
			expect(baseTimeout.aborted).toBe(true);
			expect(usageSignal?.aborted).toBe(false);
			const generatedAt = Date.now();
			response.resolve(Response.json({ generatedAt, reports: [] }));
			expect(await usage).toEqual({ generatedAt, reports: [] });
		} finally {
			vi.useRealTimers();
		}
	});

	test("GET /v1/snapshot redacts refresh tokens, sets generation headers, and long-polls until a change", async () => {
		const res = await fetch(`${fx.handle.url}/v1/snapshot`, { headers: AUTH });
		const body = (await res.json()) as SnapshotResponse;
		expect(body).toMatchObject({
			refresher: { enabled: false },
			credentials: [{ provider: "anthropic", credential: { access: "access-a", refresh: REMOTE_REFRESH_SENTINEL } }],
		});
		expect(body.generation).toBeGreaterThan(0);
		expect([res.headers.get("etag"), res.headers.get("cache-control"), res.headers.get("vary")]).toEqual([
			`"${body.generation}"`,
			"no-store",
			AUTH_BROKER_CAPABILITIES_HEADER,
		]);
		const raw = await fetch(`${fx.handle.url}/v1/snapshot?wait=10`, {
			headers: { ...AUTH, "If-None-Match": `"${body.generation}"` },
		});
		expect([raw.status, raw.headers.get("vary")]).toEqual([304, AUTH_BROKER_CAPABILITIES_HEADER]);

		const capabilities: Array<string | null> = [];
		const client = fx.client({ fetchImpl: fetchVia(h => capabilities.push(h.get(AUTH_BROKER_CAPABILITIES_HEADER))) });
		const unchanged = await client.fetchSnapshot({ ifGenerationGt: body.generation, waitMs: 10 });
		expect(unchanged).toMatchObject({ status: 304, generation: body.generation });
		const pending = fetchSnapshotOk(client, { ifGenerationGt: body.generation, waitMs: 1000 });
		// Real delay: the change must land while the long-poll is parked on the live server.
		await Bun.sleep(10);
		await fx.storage.credentials.upsert("anthropic", mintOAuthCredential("b"));
		const changed = await pending;
		expect(changed.generation).toBeGreaterThan(body.generation);
		expect(changed.snapshot.credentials).toContainEqual(
			expect.objectContaining({ credential: expect.objectContaining({ access: "access-b" }) }),
		);
		expect(capabilities).toEqual(Array(2).fill(AUTH_BROKER_CAPABILITY_CODEX_METER_BLOCK_SCOPES));
	});

	test("POST /v1/credential/:id/refresh persists the rotated token; /disable soft-deletes the credential", async () => {
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockResolvedValue(rotatedToken());
		const client = fx.client();
		const id = (await fetchSnapshotOk(client)).snapshot.credentials[0].id;
		const { entry } = await client.refreshCredential(id);
		expect(entry).toMatchObject({ id, credential: { access: "access-rotated", refresh: REMOTE_REFRESH_SENTINEL } });
		// The SQLite row holds the real refresh token, not the sentinel.
		expect(fx.store.getOAuth("anthropic")).toMatchObject({ access: "access-rotated", refresh: "refresh-rotated" });

		expect(await client.disableCredential(id, "revoked by user")).toMatchObject({ ok: true });
		expect((await fetchSnapshotOk(client)).snapshot.credentials).toHaveLength(0);
		await expect(client.refreshCredential(id)).rejects.toThrow();
	});

	test("logs the socket peer, never header-supplied peers or unknown paths, unless proxy headers are trusted", async () => {
		const events: logger.LogEvent[] = [];
		const dispose = logger.registerLogSink(event => {
			if (/^auth-broker (request unauthorized|usage history served)$/.test(event.message)) events.push(event);
		});
		const spoofed = { "x-forwarded-for": "leaked-secret", "x-real-ip": "leaked-secret" };
		const get = async (pathname: string, headers: Record<string, string>) =>
			(await fetch(`${fx.handle.url}${pathname}`, { headers: { ...spoofed, ...headers } })).status;
		try {
			expect(await get("/v1/leaked-secret", { Authorization: "Bearer wrong" })).toBe(401);
			expect(await get("/v1/usage/history", { Authorization: "Bearer wrong" })).toBe(401);
			expect(await get("/v1/usage/history", AUTH)).toBe(200);
			await fx.restart({ trustProxyHeaders: true });
			expect(await get("/v1/usage/history", { ...AUTH, "x-forwarded-for": "203.0.113.7, 10.0.0.1" })).toBe(200);
			expect(events.map(event => [event.message, event.context?.path, event.context?.peer])).toEqual([
				["auth-broker request unauthorized", "<unrouted>", "127.0.0.1"],
				["auth-broker request unauthorized", "/v1/usage/history", "127.0.0.1"],
				["auth-broker usage history served", undefined, "127.0.0.1"],
				["auth-broker usage history served", undefined, "203.0.113.7"],
			]);
			expect(JSON.stringify(events.slice(0, 3))).not.toContain("leaked-secret");
		} finally {
			dispose();
		}
	});

	describe("file-backed store with external connections", () => {
		let dbPath = "";
		beforeEach(async () => {
			await fx.close();
			tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "auth-broker-wire-"));
			dbPath = path.join(tempDir, "agent.db");
			const store = await SqliteAuthCredentialStore.open(dbPath);
			await store.saveOAuth("anthropic", mintOAuthCredential("a"));
			fx = await startBrokerFixture({ store });
		});

		test.each([false, true])(
			"ignores external commits outside auth tables (local auth write too: %p)",
			async local => {
				withDb(dbPath, db => db.run("CREATE TABLE unrelated (v TEXT); INSERT INTO unrelated VALUES ('changed');"));
				if (local) await fx.storage.credentials.upsert("unit-local", { type: "api_key", key: "local-key" });
				const generation = fx.storage.credentials.generation;
				expect(await fx.storage.credentials.poll()).toBe(false);
				expect(fx.storage.credentials.generation).toBe(generation);
			},
		);

		test("preserves a pending external auth commit while acknowledging local changes", async () => {
			const generation = fx.storage.credentials.generation;
			withDb(dbPath, db =>
				db.run("UPDATE auth_credentials SET updated_at = updated_at + 1 WHERE provider = 'anthropic'"),
			);
			fx.store.acknowledgeLocalChanges();
			expect(await fx.storage.credentials.poll()).toBe(true);
			expect(fx.storage.credentials.generation).toBeGreaterThan(generation);
		});

		test("projects Codex meter blocks for legacy clients and observes writes from another connection", async () => {
			const codex = await seedCodexBlocks(fx.storage);
			const sparkSec = Math.floor(Date.now() / 1000) - 20;
			const chatSec = sparkSec + 10;
			withDb(dbPath, db => {
				const touch = db.prepare(
					"UPDATE auth_credential_blocks SET updated_at = ? WHERE credential_id = ? AND provider_key = ? AND block_scope = ?",
				);
				touch.run(chatSec, codex.id, CODEX_KEY, "chat");
				touch.run(sparkSec, codex.id, CODEX_KEY, "spark");
			});
			await fx.storage.credentials.poll();
			expect(rawCodexBlocks(dbPath, codex.id)).toEqual([
				{ block_scope: "chat", blocked_until_ms: codex.chat, updated_at: chatSec },
				{ block_scope: "shared", blocked_until_ms: codex.spark, updated_at: chatSec },
				{ block_scope: "spark", blocked_until_ms: codex.spark, updated_at: sparkSec },
			]);

			// Real server poll: fake timers do not drive Bun's HTTP stream lifecycle.
			await fx.restart({ externalChangePollMs: 10 });
			const current = await fetchSnapshotOk(fx.client());
			expect(blocksOf(current.snapshot, codex.id)).toEqual([
				codexBlock("chat", codex.chat, chatSec * 1000),
				codexBlock("spark", codex.spark, sparkSec * 1000),
			]);
			const legacyClient = fx.client({ fetchImpl: legacyFetch() });
			const legacy = await fetchSnapshotOk(legacyClient);
			expect(blocksOf(legacy.snapshot, codex.id)).toEqual([codexBlock("shared", codex.spark, chatSec * 1000)]);
			// The projection is wire-only: storage keeps the scoped rows.
			const stored = fx.storage.blocks.list([codex.id]).map(block => block.blockScope);
			expect(stored.sort()).toEqual(["chat", "spark"]);

			// A legacy writer on another connection upserts the shared row; the legacy long-poll wakes.
			const pending = fetchSnapshotOk(legacyClient, { ifGenerationGt: legacy.generation, waitMs: 1000 });
			const sharedUntil = codex.spark + 60_000;
			withDb(dbPath, db =>
				db
					.prepare(
						"UPDATE auth_credential_blocks SET blocked_until_ms = ?, updated_at = ? WHERE credential_id = ? AND block_scope = 'shared'",
					)
					.run(sharedUntil, Math.floor(Date.now() / 1000), codex.id),
			);

			expect(scopes(blocksOf((await pending).snapshot, codex.id))).toEqual([["shared", sharedUntil]]);
		});
	});

	test("GET /v1/usage/history serves recorded snapshots with sinceMs/provider filters", async () => {
		const hourMs = 60 * 60 * 1000;
		const now = Date.now();
		const anthropic = {
			provider: "anthropic",
			accountKey: "acct-a",
			email: "a@example.com",
			limitId: "5h",
			label: "Claude 5 Hour",
			windowLabel: "5h",
		};
		// Hours apart so the store's per-bucket dedupe keeps distinct rows.
		fx.store.recordUsageSnapshots!([
			{ ...anthropic, recordedAt: now - 3 * hourMs, usedFraction: 0.2, status: "ok" },
			{ ...anthropic, recordedAt: now - hourMs, usedFraction: 0.9, status: "warning" },
			{
				recordedAt: now - hourMs,
				provider: "openai-codex",
				accountKey: "b",
				limitId: "w",
				label: "W",
				usedFraction: 0.5,
			},
		]);
		const client = fx.client();
		const all = await client.fetchUsageHistory();
		expect(all.entries).toHaveLength(3);
		expect(all.entries[0].recordedAt).toBeLessThanOrEqual(all.entries[1].recordedAt);
		const recent = await client.fetchUsageHistory({ sinceMs: now - 2 * hourMs });
		expect(recent.entries.map(e => e.usedFraction).sort()).toEqual([0.5, 0.9]);
		const anthropicOnly = await client.fetchUsageHistory({ provider: "anthropic" });
		expect(anthropicOnly.entries).toMatchObject([
			{ provider: "anthropic", usedFraction: 0.2 },
			{ ...anthropic, usedFraction: 0.9, status: "warning" },
		]);
	});

	test("POST /v1/usage/observed persists per-client usage served by GET /v1/usage/clients", async () => {
		const client = fx.client();
		const now = Date.now();
		const entry = {
			at: now,
			provider: "anthropic",
			model: "claude-x",
			requests: 2,
			inputTokens: 1000,
			outputTokens: 400,
			cacheReadTokens: 50,
			cacheWriteTokens: 25,
			costUsd: 3.25,
		};
		const codex = { ...entry, provider: "openai-codex", model: "gpt-y" };
		const ack = await client.reportClientUsage({ installId: "install-1", hostname: "mbp.local", entries: [entry] });
		expect(ack.ok).toBe(true);
		await client.reportClientUsage({ installId: "install-2", entries: [{ ...codex, requests: 1, costUsd: 0 }] });
		// App-labeled usage gets its own (install, app, provider) row, not the unlabeled bucket.
		await client.reportClientUsage({
			installId: "install-2",
			app: "robomp",
			entries: [{ ...codex, requests: 4, costUsd: 1.5 }],
		});

		const { clients } = await client.fetchClientUsageSummary();
		expect(clients).toHaveLength(2);
		const first = clients.find(c => c.installId === "install-1");
		expect(first?.hostname).toBe("mbp.local");
		expect(first?.lastSeen).toBeGreaterThan(0);
		const aggregate = { ...entry, at: undefined, model: undefined };
		expect(first?.providers).toEqual([aggregate]);
		const second = clients.find(c => c.installId === "install-2");
		expect(second?.hostname).toBeUndefined();
		expect(second?.providers.map(p => [p.app, p.provider, p.requests, p.costUsd]).sort()).toEqual([
			[undefined, "openai-codex", 1, 0],
			["robomp", "openai-codex", 4, 1.5],
		]);

		const future = await client.fetchClientUsageSummary({ sinceMs: now + 60_000 });
		expect(future.clients.every(c => c.providers.length === 0)).toBe(true);

		const post = (body: unknown) =>
			fetch(`${fx.handle.url}/v1/usage/observed`, {
				method: "POST",
				headers: { ...AUTH, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		expect((await post({ installId: "x", entries: [{ at: "not-a-number" }] })).status).toBe(400);
		// Fields a newer client adds are ignored, not a reason to drop its usage.
		expect((await post({ installId: "install-3", sessionId: "newer-client", entries: [entry] })).status).toBe(200);
		const afterNewer = await client.fetchClientUsageSummary();
		expect(afterNewer.clients.find(c => c.installId === "install-3")?.providers[0]).toMatchObject({ requests: 2 });
	});

	test("versions travel both ways: a differing broker warns once, the reporter's own version is recorded", async () => {
		await fx.close();
		const db = new Database(":memory:");
		fx = await startBrokerFixture({ store: new SqliteAuthCredentialStore(db), version: VERSION });
		const warn = vi.spyOn(logger, "warn");
		const skewWarnings = () => warn.mock.calls.filter(([, context]) => context?.brokerVersion !== undefined);
		// The store names its own reports by install id; a fixed one keeps the test off the real `~/.omp/install-id`.
		const installId = "00000000-0000-4000-8000-000000000001";
		vi.spyOn(utils, "getInstallId").mockReturnValue(installId);
		const current = fx.client();
		await current.healthz();
		await current.fetchSnapshot();
		expect(skewWarnings()).toEqual([]);

		await fx.restart({ version: "0.0.1" });
		const skewed = fx.client();
		await skewed.healthz();
		await skewed.fetchSnapshot();
		expect(skewWarnings()).toEqual([
			[expect.any(String), { url: fx.handle.url, brokerVersion: "0.0.1", clientVersion: VERSION }],
		]);

		const entry = {
			at: Date.now(),
			provider: "anthropic",
			model: "claude-x",
			requests: 1,
			inputTokens: 10,
			outputTokens: 5,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			costUsd: 0,
		};
		// A gateway relays its callers' usage over its own connection, a same-host
		// caller's under the gateway's own install id; only the sender's own usage
		// may stamp the sender's version.
		const remote = new RemoteAuthCredentialStore({ client: skewed, observedUsageFlushMs: 10 });
		const caller = { installId, hostname: os.hostname(), app: "omp" };
		// The store flushes on its own timer over real HTTP and exposes no flush
		// promise, so wait for the broker row to reach the expected request count.
		const row = () =>
			db
				.query(
					"SELECT c.version, SUM(u.requests) requests FROM clients c JOIN client_usage u USING (install_id) WHERE c.install_id = ?",
				)
				.get(installId) as { version: string | null; requests: number | null };
		try {
			remote.recordObservedUsage([entry], caller);
			await waitUntil(() => row().requests === 1);
			expect(row()).toEqual({ version: null, requests: 1 });
			remote.recordObservedUsage([entry]);
			await waitUntil(() => row().requests === 2);
			expect(row()).toEqual({ version: VERSION, requests: 2 });
			remote.recordObservedUsage([entry], caller);
			await waitUntil(() => row().requests === 3);
			expect(row()).toEqual({ version: VERSION, requests: 3 });
		} finally {
			remote.close();
		}
	});

	test("SSE stream sends the initial snapshot, then a redacted entry frame on refresh", async () => {
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockResolvedValue(rotatedToken());
		await withStream(fx.client(), async iter => {
			const initial = await firstSnapshot(iter);
			expect(initial.credentials).toMatchObject([
				{ provider: "anthropic", credential: { refresh: REMOTE_REFRESH_SENTINEL } },
			]);
			const id = initial.credentials[0].id;
			await fx.storage.oauth.refresh(id);
			const refreshed = await nextEvent(iter, "entry", event => event.entry.id === id);
			expect(refreshed.entry.credential).toMatchObject({
				access: "access-rotated",
				refresh: REMOTE_REFRESH_SENTINEL,
			});
		});
	});

	test("SSE stream projects Codex meter blocks only for clients without the capability", async () => {
		const codex = await seedCodexBlocks(fx.storage);
		const isCodex = (event: StreamEvent<"entry">) => event.entry.id === codex.id;
		await withStream(fx.client(), current =>
			withStream(fx.client({ fetchImpl: legacyFetch() }), async legacy => {
				const [currentInitial, legacyInitial] = await Promise.all([firstSnapshot(current), firstSnapshot(legacy)]);
				const initialBlocks = blocksOf(currentInitial, codex.id);
				expect(scopes(initialBlocks)).toEqual([
					["chat", codex.chat],
					["spark", codex.spark],
				]);
				expect(blocksOf(legacyInitial, codex.id)).toEqual([
					codexBlock("shared", codex.spark, maxUpdatedAt(initialBlocks)),
				]);

				const chatUntil = codex.spark + 60_000;
				blockCodex(fx.storage, codex.id, "chat", chatUntil);
				const [currentDelta, legacyDelta] = await Promise.all([
					nextEvent(current, "entry", isCodex),
					nextEvent(legacy, "entry", isCodex),
				]);
				const deltaBlocks = currentDelta.entry.blocks ?? [];
				expect(scopes(deltaBlocks)).toEqual([
					["chat", chatUntil],
					["spark", codex.spark],
				]);
				expect(legacyDelta.entry.blocks).toEqual([codexBlock("shared", chatUntil, maxUpdatedAt(deltaBlocks))]);
			}),
		);
	});

	test("SSE stream keepalive comment arrives on cadence", async () => {
		await fx.restart({ streamKeepaliveMs: 25 });
		const res = await fetch(`${fx.handle.url}/v1/snapshot/stream`, {
			headers: { ...AUTH, Accept: "text/event-stream" },
		});
		expect(res.headers.get("content-type")).toContain("text/event-stream");
		expect(res.headers.get("vary")).toBe(AUTH_BROKER_CAPABILITIES_HEADER);
		const reader = (res.body as ReadableStream<Uint8Array>).getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			while (!buffer.includes(": keepalive\n\n")) {
				const { value, done } = await reader.read();
				if (done) throw new Error("stream ended before a keepalive");
				buffer += decoder.decode(value, { stream: true });
			}
		} finally {
			await reader.cancel().catch(() => {});
		}
	});

	test.each([
		[
			"a non-SSE 200 as an error",
			() => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
			(error: unknown) => expect(error).toMatchObject({ message: expect.stringMatching(/non-SSE/) }),
		],
		[
			"an SSE response without an initial snapshot as an error",
			() => new Response(": keepalive\n\n", { status: 200, headers: { "Content-Type": "text/event-stream" } }),
			(error: unknown) => expect(error).toMatchObject({ message: expect.stringMatching(/initial snapshot/) }),
		],
	])("openSnapshotStream treats %s", async (_name, respond, check) => {
		const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: respond });
		try {
			const client = new AuthBrokerClient({ url: `http://127.0.0.1:${server.port}`, token: BROKER_TOKEN });
			check(
				await client
					.openSnapshotStream()
					.next()
					.catch((e: unknown) => e),
			);
		} finally {
			server.stop(true);
		}
	});

	test("names accounts in the usage summary only for a caller that asks", async () => {
		const usage = {
			requests: 1,
			inputTokens: 1,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			costUsd: 0,
		};
		fx.storage.usage.recordClient({
			installId: "laptop",
			entries: [
				{ at: Date.now(), provider: "anthropic", model: "claude-x", account: "email:dev@example.com", ...usage },
			],
		});
		// The request of an `omp usage clients --redact` that predates accounts and would print them as they came.
		const legacy = await fetch(`${fx.handle.url}/v1/usage/clients?sinceMs=0`, { headers: AUTH });
		const { clients } = (await legacy.json()) as { clients: Array<{ providers: unknown[] }> };
		expect(clients[0]?.providers).toEqual([{ provider: "anthropic", ...usage }]);
		const asked = await fx.client().fetchClientUsageSummary({ sources: true });
		expect(asked.clients[0]?.providers[0]?.sources).toMatchObject([
			{ account: "email:dev@example.com", requests: 1 },
		]);
	});

	test("sends a gateway client's name only to a broker new enough to stamp its version", async () => {
		// Releases before 19.0 stamp no version and answer 400 to a report key they do not know.
		let upgraded = false;
		let posts = 0;
		const accepted: unknown[] = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				posts += 1;
				const report = (await request.json()) as { client?: string };
				if (!upgraded && "client" in report) return new Response("client must be removed", { status: 400 });
				accepted.push(report.client);
				return Response.json({ ok: true }, { headers: upgraded ? { [AUTH_BROKER_VERSION_HEADER]: VERSION } : {} });
			},
		});
		const client = new AuthBrokerClient({ url: `http://127.0.0.1:${server.port}`, token: BROKER_TOKEN });
		const report = { installId: "laptop", client: "ci", entries: [] };
		await client.reportClientUsage(report);
		upgraded = true;
		await client.reportClientUsage(report); // the upgraded broker's first answer names its version
		await client.reportClientUsage(report);
		upgraded = false; // rolled back: the report it now refuses still lands, without the name
		await client.reportClientUsage(report);
		await client.reportClientUsage(report);
		expect(accepted).toEqual([undefined, undefined, "ci", undefined, undefined]);
		expect(posts).toBe(6); // only the first report after the rollback was refused
	});

	// #19236: a pooled connection that got a proxy's 403 after a DNS blip kept being reused, so every
	// retry failed until the process restarted. It is dropped; its replacement is pooled again.
	test("drops the connection that answered a proxy error and pools its replacement", async () => {
		const ports: number[] = [];
		let reject = true;
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, srv) {
				ports.push(srv.requestIP(request)!.port);
				if (reject) return new Response("Forbidden", { status: 403 });
				return Response.json({ ok: true, version: "test", generation: 0 });
			},
		});
		const client = new AuthBrokerClient({ url: `http://127.0.0.1:${server.port}`, token: BROKER_TOKEN });
		await expect(client.healthz()).rejects.toMatchObject({ status: 403 });
		reject = false;
		await client.healthz(); // still rides the stale connection, which closes after it
		await client.healthz();
		await client.healthz();
		expect(ports[2]).not.toBe(ports[0]);
		expect(ports[3]).toBe(ports[2]);
	});
});

test("pre-app broker DBs gain the client_usage app and version columns; legacy rows stay queryable", () => {
	// The pre-app schema as older brokers created it: `CREATE TABLE IF NOT EXISTS` skips it, so the
	// ALTER-based migration must add the column without losing the recorded row.
	const legacy = new Database(":memory:");
	legacy.run(`
		CREATE TABLE clients (install_id TEXT PRIMARY KEY, hostname TEXT, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);
		CREATE TABLE client_usage (
			id INTEGER PRIMARY KEY AUTOINCREMENT, recorded_at INTEGER NOT NULL, install_id TEXT NOT NULL,
			provider TEXT NOT NULL, model TEXT NOT NULL, requests INTEGER NOT NULL, input_tokens INTEGER NOT NULL,
			output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL, cache_write_tokens INTEGER NOT NULL,
			cost_usd REAL NOT NULL DEFAULT 0
		);
	`);
	const now = Date.now();
	legacy.run("INSERT INTO clients VALUES (?, ?, ?, ?)", ["legacy-install", "legacy-host", now, now]);
	legacy.run("INSERT INTO client_usage VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
		now,
		"legacy-install",
		"anthropic",
		"claude-x",
		5,
		100,
		50,
		10,
		5,
		2.5,
	]);
	const migrated = new SqliteAuthCredentialStore(legacy);
	try {
		const entry = {
			at: now,
			provider: "anthropic",
			model: "claude-x",
			requests: 1,
			inputTokens: 10,
			outputTokens: 5,
		};
		migrated.recordClientUsage({
			installId: "legacy-install",
			app: "robomp",
			version: "18.0.0",
			entries: [{ ...entry, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.1 }],
		});
		const client = migrated.getClientUsageSummary(0).clients.find(c => c.installId === "legacy-install");
		expect(client?.providers.map(p => [p.app, p.provider, p.requests, p.inputTokens]).sort()).toEqual([
			[undefined, "anthropic", 5, 100],
			["robomp", "anthropic", 1, 10],
		]);
		expect(legacy.query("SELECT version FROM clients WHERE install_id = 'legacy-install'").get()).toEqual({
			version: "18.0.0",
		});
	} finally {
		migrated.close();
	}
});
