import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { UsageHistoryEntry, UsageReport } from "@oh-my-pi/pi-ai/usage";
import * as claudeUsage from "@oh-my-pi/pi-ai/usage/claude";
import { opencodeGoUsageProvider } from "@oh-my-pi/pi-ai/usage/opencode-go";

const HOUR = 3_600_000;
// Hour-aligned base so bucket boundaries in the tests are explicit.
const T0 = Math.floor(Date.parse("2026-06-12T10:00:00Z") / HOUR) * HOUR;

function entry(overrides: Partial<UsageHistoryEntry>): UsageHistoryEntry {
	return {
		recordedAt: T0,
		provider: "anthropic",
		accountKey: "oauth|account:account-1|email:a@example.com",
		email: "a@example.com",
		accountId: "account-1",
		limitId: "anthropic:5h",
		label: "5 Hour",
		windowLabel: "5 Hour",
		usedFraction: 0.1,
		status: "ok",
		resetsAt: T0 + 5 * HOUR,
		...overrides,
	};
}

describe("SqliteAuthCredentialStore client usage", () => {
	let db: Database;
	let store: SqliteAuthCredentialStore;

	beforeEach(() => {
		db = new Database(":memory:");
		store = new SqliteAuthCredentialStore(db);
	});

	afterEach(() => {
		store.close();
	});

	function recordRequestAt(minute: number, { client, account }: { client?: string; account?: string } = {}): void {
		store.recordClientUsage({
			installId: "install-1",
			client,
			entries: [
				{
					account,
					at: T0 + minute * 60_000,
					provider: "anthropic",
					model: "claude-opus-4-5",
					requests: 1,
					inputTokens: 10,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					costUsd: 0,
				},
			],
		});
	}

	it("keeps a continuously active client's older requests out of a recent summary", () => {
		// One request every 3 minutes for an hour: never idle for a whole 5-minute bucket.
		for (let minute = 0; minute <= 60; minute += 3) recordRequestAt(minute);

		expect(store.getClientUsageSummary(T0).clients[0]?.providers[0]?.requests).toBe(21);
		expect(store.getClientUsageSummary(T0 + 30 * 60_000).clients[0]?.providers[0]?.requests).toBe(11);
		// Requests sharing a 5-minute bucket still merge: 21 requests, 13 buckets.
		expect(db.query("SELECT COUNT(*) AS n FROM client_usage").get()).toEqual({ n: 13 });
	});

	it("keeps accounts and gateway clients apart within a bucket, and leaves the provider total whole", () => {
		const sources = [{}, { account: "account:a" }, { account: "account:b" }, { account: "account:a", client: "ci" }];
		for (const minute of [0, 1]) for (const source of sources) recordRequestAt(minute, source);

		const [total, ...others] = store.getClientUsageSummary(0).clients[0]?.providers ?? [];
		expect(others).toEqual([]);
		expect(total?.requests).toBe(8);
		expect(total?.sources).toHaveLength(sources.length);
		expect(total?.sources?.map(({ client, account, requests }) => ({ client, account, requests }))).toEqual(
			expect.arrayContaining(sources.map(source => ({ ...source, requests: 2 }))),
		);
		expect(db.query("SELECT COUNT(*) AS n FROM client_usage").get()).toEqual({ n: sources.length });
	});

	it("credits no client or account with what an older omp merges after a rollback", () => {
		const sam = { client: "sam", account: "account:a" };
		recordRequestAt(0, sam);
		// v19.8.14's merge: it picks the newest row without looking at the client or account.
		const mergeAsOlderOmp = (minute: number): void => {
			const { id } = db.query("SELECT id FROM client_usage ORDER BY recorded_at DESC LIMIT 1").get() as {
				id: number;
			};
			db.query(
				`UPDATE client_usage SET recorded_at = ?, requests = requests + ?, input_tokens = input_tokens + ?,
				output_tokens = output_tokens + ?, cache_read_tokens = cache_read_tokens + ?,
				cache_write_tokens = cache_write_tokens + ?, cost_usd = cost_usd + ? WHERE id = ?`,
			).run(T0 + minute * 60_000, 1, 99, 0, 0, 0, 0, id);
		};
		mergeAsOlderOmp(1);
		mergeAsOlderOmp(2);
		recordRequestAt(3, sam);

		const usage = store.getClientUsageSummary(0).clients[0]?.providers[0];
		expect(usage).toMatchObject({ requests: 4, inputTokens: 218 });
		expect(usage?.sources).toHaveLength(2);
		expect(usage?.sources).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ ...sam, requests: 2, inputTokens: 20 }),
				expect.objectContaining({ client: undefined, account: undefined, requests: 2, inputTokens: 198 }),
			]),
		);
	});

	it("keeps a provider total equal to its sources when a report lands during the read", () => {
		recordRequestAt(0, { account: "account:a" });
		const query = db.query.bind(db);
		vi.spyOn(db, "query").mockImplementation(((sql: string) => {
			const statement = query(sql);
			const all = statement.all.bind(statement);
			statement.all = (...args) => {
				const rows = all(...args);
				recordRequestAt(0, { account: "account:a" });
				return rows;
			};
			return statement;
		}) as typeof db.query);
		const usage = store.getClientUsageSummary(0).clients[0]?.providers[0];
		expect(usage?.sources).toMatchObject([{ requests: usage?.requests }]);
	});

	it("adds a late report to its own bucket without moving that bucket's time back", () => {
		for (const minute of [4, 5, 1]) recordRequestAt(minute);

		expect(store.getClientUsageSummary(T0 + 5 * 60_000).clients[0]?.providers[0]?.requests).toBe(1);
		expect(store.getClientUsageSummary(T0 + 4 * 60_000).clients[0]?.providers[0]?.requests).toBe(3);
	});
});

describe("SqliteAuthCredentialStore usage history", () => {
	let store: SqliteAuthCredentialStore;

	beforeEach(() => {
		store = new SqliteAuthCredentialStore(new Database(":memory:"));
	});

	afterEach(() => {
		store.close();
	});

	it("downsamples to one row per hour per series: same-bucket snapshots overwrite in place", () => {
		store.recordUsageSnapshots([entry({ recordedAt: T0, usedFraction: 0.1 })]);
		store.recordUsageSnapshots([entry({ recordedAt: T0 + 10 * 60_000, usedFraction: 0.5, status: "warning" })]);

		const sameBucket = store.listUsageHistory();
		expect(sameBucket).toHaveLength(1);
		expect(sameBucket[0]?.recordedAt).toBe(T0 + 10 * 60_000);
		expect(sameBucket[0]?.usedFraction).toBe(0.5);
		expect(sameBucket[0]?.status).toBe("warning");

		store.recordUsageSnapshots([entry({ recordedAt: T0 + HOUR + 60_000, usedFraction: 0.7 })]);
		const nextBucket = store.listUsageHistory();
		expect(nextBucket).toHaveLength(2);
		expect(nextBucket.map(row => row.usedFraction)).toEqual([0.5, 0.7]);
	});

	it("keeps independent series per account and per limit window", () => {
		store.recordUsageSnapshots([
			entry({ usedFraction: 0.2 }),
			entry({ limitId: "anthropic:7d", label: "7 Day", windowLabel: "7 Day", usedFraction: 0.4 }),
			entry({
				accountKey: "oauth|account:account-2|email:b@example.com",
				email: "b@example.com",
				usedFraction: 0.9,
			}),
		]);

		const rows = store.listUsageHistory();
		expect(rows).toHaveLength(3);
		expect(new Set(rows.map(row => `${row.accountKey}:${row.limitId}`)).size).toBe(3);
	});

	it("filters by provider and sinceMs, oldest first", () => {
		store.recordUsageSnapshots([
			entry({ recordedAt: T0 + 2 * HOUR, usedFraction: 0.6 }),
			entry({ provider: "openai-codex", limitId: "codex:5h", recordedAt: T0 }),
			entry({ recordedAt: T0, usedFraction: 0.2 }),
		]);

		expect(store.listUsageHistory({ provider: "openai-codex" })).toHaveLength(1);

		const anthropic = store.listUsageHistory({ provider: "anthropic" });
		expect(anthropic.map(row => row.recordedAt)).toEqual([T0, T0 + 2 * HOUR]);

		const recent = store.listUsageHistory({ sinceMs: T0 + HOUR });
		expect(recent).toHaveLength(1);
		expect(recent[0]?.usedFraction).toBe(0.6);
	});

	it("cleanExpiredCache purges expired cache rows but never usage history", () => {
		store.setCache("usage_cache:report:test", "{}", Math.floor(Date.now() / 1000) - 60);
		// Ancient row — must survive cleanup; there is no retention pruning.
		store.recordUsageSnapshots([entry({ recordedAt: T0 - 365 * 24 * HOUR })]);

		store.cleanExpiredCache();

		expect(store.getCache("usage_cache:report:test", { includeExpired: true })).toBeNull();
		expect(store.listUsageHistory()).toHaveLength(1);
	});
});

describe("AuthStorage usage history recording", () => {
	let store: SqliteAuthCredentialStore;
	let storage: AuthStorage;

	beforeEach(async () => {
		store = new SqliteAuthCredentialStore(new Database(":memory:"));
		await store.upsertAuthCredential("anthropic", {
			type: "oauth",
			access: "oat-1",
			refresh: "refresh-1",
			expires: Date.now() + HOUR,
			accountId: "account-1",
			email: "a@example.com",
		});
		// Restrict the resolver to anthropic so AuthStorage doesn't fan out real
		// network fetches for providers with *_API_KEY env vars on the test host.
		storage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
		});
		await storage.credentials.reload();
	});

	afterEach(() => {
		storage.close();
		vi.restoreAllMocks();
	});

	it("appends one row per limit on a fresh fetch, attributed to the credential", async () => {
		const fetchedAt = Date.now();
		const report: UsageReport = {
			provider: "anthropic",
			fetchedAt,
			limits: [
				{
					id: "anthropic:5h",
					label: "5 Hour",
					scope: { provider: "anthropic", windowId: "5h" },
					window: { id: "5h", label: "5 Hour", resetsAt: fetchedAt + 5 * HOUR },
					amount: { usedFraction: 0.42, unit: "percent" },
					status: "ok",
				},
				{
					id: "anthropic:7d",
					label: "7 Day",
					scope: { provider: "anthropic", windowId: "7d" },
					window: { id: "7d", label: "7 Day" },
					amount: { used: 84, limit: 100, unit: "percent" },
					status: "warning",
				},
			],
			metadata: { email: "a@example.com" },
		};
		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => report);

		await storage.usage.reports();

		const rows = storage.usage.history();
		expect(rows).toHaveLength(2);

		const fiveHour = rows.find(row => row.limitId === "anthropic:5h");
		expect(fiveHour?.provider).toBe("anthropic");
		expect(fiveHour?.usedFraction).toBe(0.42);
		expect(fiveHour?.email).toBe("a@example.com");
		expect(fiveHour?.windowLabel).toBe("5 Hour");
		expect(fiveHour?.resetsAt).toBe(fetchedAt + 5 * HOUR);
		expect(fiveHour?.recordedAt).toBe(fetchedAt);
		// Stable identity key derived from the credential, not the report.
		expect(fiveHour?.accountKey).toContain("email:a@example.com");

		// used/limit fallback resolves a fraction even without usedFraction.
		const sevenDay = rows.find(row => row.limitId === "anthropic:7d");
		expect(sevenDay?.usedFraction).toBeCloseTo(0.84);
		expect(sevenDay?.status).toBe("warning");
	});
});

describe("OpenCode Go usage via the upstream endpoint", () => {
	const provider = "opencode-go";
	const payload = {
		rolling: { status: "ok", percent: 12, resetsAt: "2026-08-12T15:09:04.847Z" },
		weekly: { status: "ok", percent: 8, resetsAt: "2026-08-17T00:00:00.847Z" },
		monthly: { status: "rate-limited", percent: 100, resetsAt: "2026-08-19T00:31:53.847Z" },
	};
	const endpoint = "https://opencode.ai/zen/go/v1/usage";
	let store: SqliteAuthCredentialStore;
	let storage: AuthStorage | undefined;
	let respond: () => Response;
	const calls: { url: string; authorization: string | null }[] = [];
	const fetchUsage: FetchImpl = async (input, init) => {
		calls.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
		return respond();
	};

	beforeEach(() => {
		respond = () => Response.json({ usage: payload });
		calls.length = 0;
	});
	afterEach(() => {
		setSystemTime();
		storage?.close();
		storage = undefined;
	});

	async function open(key = "opencode-go-key", failureBackoffMs?: number): Promise<AuthStorage> {
		store = new SqliteAuthCredentialStore(new Database(":memory:"));
		const usage =
			failureBackoffMs === undefined ? opencodeGoUsageProvider : { ...opencodeGoUsageProvider, failureBackoffMs };
		storage = new AuthStorage(store, {
			usageProviderResolver: name => (name === provider ? usage : undefined),
			configValueResolver: async config => (config === "ref:opencode" ? "sk-resolved-secret" : config),
			usageFetch: fetchUsage as typeof fetch,
		});
		await storage.credentials.reload();
		await storage.credentials.set(provider, { type: "api_key", key });
		return storage;
	}

	async function getReport(auth: AuthStorage): Promise<UsageReport | undefined> {
		return (await auth.usage.reports())?.find(report => report.provider === provider);
	}

	it("parses endpoint quotas and records each limit in history", async () => {
		const report = await getReport(await open());
		expect(calls).toEqual([{ url: endpoint, authorization: "Bearer opencode-go-key" }]);
		expect(report?.limits.map(limit => [limit.id, limit.scope.windowId, limit.amount.used, limit.status])).toEqual([
			["rolling-5h", "5h", 12, "ok"],
			["weekly", "7d", 8, "ok"],
			["monthly", "monthly", 100, "exhausted"],
		]);
		expect(report?.limits.find(limit => limit.id === "monthly")?.window?.resetsAt).toBe(
			Date.parse(payload.monthly.resetsAt),
		);
		expect(store.listUsageHistory({ provider }).map(row => [row.limitId, row.usedFraction])).toEqual([
			["rolling-5h", 0.12],
			["weekly", 0.08],
			["monthly", 1],
		]);
	});

	it.each([
		{ baseUrl: "https://opencode.ai/inference/go/v1", expected: endpoint },
		{ baseUrl: "https://opencode.ai/inference/google/v1beta", expected: endpoint },
		{ baseUrl: "https://opencode.ai/inference/systemone", expected: endpoint },
		{ baseUrl: "https://gateway.example/opencode/v1", expected: "https://gateway.example/opencode/v1/usage" },
	])("queries the account endpoint for $baseUrl", async ({ baseUrl, expected }) => {
		await opencodeGoUsageProvider.fetchUsage(
			{ provider, credential: { type: "api_key", apiKey: "k" }, baseUrl },
			{ fetch: fetchUsage },
		);
		expect(calls).toEqual([{ url: expected, authorization: "Bearer k" }]);
	});

	it("resolves a stored key reference before sending the Authorization header (#8337)", async () => {
		const report = await getReport(await open("ref:opencode"));
		expect(calls).toEqual([{ url: endpoint, authorization: "Bearer sk-resolved-secret" }]);
		expect(report?.limits.map(limit => limit.id)).toEqual(["rolling-5h", "weekly", "monthly"]);
	});

	it.each([
		{ failure: "unauthorized", retained: false },
		{ failure: "a partial payload", retained: true },
	])("updates last-good usage after $failure", async ({ retained }) => {
		const auth = await open();
		const now = Date.now();
		setSystemTime(new Date(now));
		const fresh = await getReport(auth);
		expect(fresh?.limits.map(limit => limit.id)).toEqual(["rolling-5h", "weekly", "monthly"]);
		const [row] = auth.credentials.list(provider);
		expect(auth.usage.authRejection(provider, row.id)).toBeUndefined();

		respond = retained
			? () => Response.json({ usage: { ...payload, rolling: { status: "ok", percent: "abc" } } })
			: () =>
					Response.json({ type: "error", error: { type: "AuthError", message: "Unauthorized" } }, { status: 401 });
		setSystemTime(new Date(now + 10 * 60_000));
		const after = await getReport(auth);
		expect(calls).toHaveLength(2);
		if (retained) expect(after?.limits).toEqual(fresh?.limits);
		else {
			expect(after).toBeUndefined();
			expect(auth.usage.authRejection(provider, row.id)).toBe(401);
		}
	});

	it("expires last-good usage 24h after the last success even when failures re-cache it", async () => {
		const auth = await open(undefined, 5 * 60_000);
		const now = Date.now();
		setSystemTime(new Date(now));
		const fresh = await getReport(auth);
		expect(fresh?.limits.map(limit => limit.id)).toEqual(["rolling-5h", "weekly", "monthly"]);

		respond = () => new Response("unavailable", { status: 503 });
		for (const elapsed of [10 * 60_000, 12 * HOUR, 23 * HOUR, 24 * HOUR - 60_000]) {
			setSystemTime(new Date(now + elapsed));
			expect((await getReport(auth))?.limits).toEqual(fresh?.limits);
		}
		setSystemTime(new Date(now + 24 * HOUR + 1_000));
		expect(await getReport(auth)).toBeUndefined();
	});
});
