/**
 * Cache-layer tests for `github-cache` (storage + TTL semantics) and for the
 * `getOrFetchIssue` / `getOrFetchPr` wrappers wired into `gh.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getOrFetchIssue, getOrFetchPr } from "@oh-my-pi/pi-coding-agent/tools/gh";
import { getOrFetchPrDiff, parsePrUnifiedDiff } from "@oh-my-pi/pi-coding-agent/tools/gh-pr-diff";
import { Database } from "bun:sqlite";
import {
	type CacheLookupOptions,
	type FreshResult,
	type PutCachedInput,
	getCached,
	getCachedGeneration,
	getOrFetchView,
	getRetainedGeneration,
	invalidateAllForRepo,
	openDb,
	putCached,
	resetForTests as resetCacheForTests,
	resolveGitlabCacheAuthKey,
	retainCachedGeneration,
} from "@oh-my-pi/pi-coding-agent/tools/github-cache";
import { ToolAbortError, throwIfAborted } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import { removeWithRetries, untilAborted } from "@oh-my-pi/pi-utils";

const TEST_REPO = "owner/example";
const TEST_AUTH_KEY = "test-auth";
const DAY_SEC = 86_400;

let tempDir: string;
let originalEnv: string | undefined;

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-cache-"));
	originalEnv = process.env.OMP_GITHUB_CACHE_DB;
	process.env.OMP_GITHUB_CACHE_DB = path.join(tempDir, "github-cache.db");
	resetCacheForTests();
});

afterEach(async () => {
	resetCacheForTests();
	if (originalEnv === undefined) delete process.env.OMP_GITHUB_CACHE_DB;
	else process.env.OMP_GITHUB_CACHE_DB = originalEnv;
	vi.restoreAllMocks();
	await removeWithRetries(tempDir);
});

type Key = Pick<PutCachedInput, "repo" | "kind" | "number" | "includeComments">;
const issueKey = (number: number): Key => ({ repo: TEST_REPO, kind: "issue", number, includeComments: true });
const diffKey = (number: number): Key => ({ repo: TEST_REPO, kind: "pr-diff", number, includeComments: false });

function put(key: Key, row: Partial<PutCachedInput> = {}): void {
	putCached({ ...key, payload: {}, rendered: "cached", ...row });
}

function fetcher(rendered = "live", payload: unknown = {}) {
	return vi.fn(async () => ({ rendered, sourceUrl: undefined, payload }));
}

/**
 * A fetchFresh that counts its calls and answers only once `open()` runs; given a signal, it
 * rejects with ToolAbortError when that signal aborts first.
 */
function gatedFetcher(rendered = "live", payload: unknown = {}) {
	const gate = Promise.withResolvers<void>();
	const fetchFresh = vi.fn(async (signal?: AbortSignal): Promise<FreshResult<unknown>> => {
		try {
			await untilAborted(signal, gate.promise);
		} catch (err) {
			throwIfAborted(signal);
			throw err;
		}
		return { rendered, sourceUrl: undefined, payload };
	});
	return { fetchFresh, open: gate.resolve };
}

function view(key: Key, options: Partial<CacheLookupOptions<unknown>> = {}) {
	return getOrFetchView<unknown>({ ...key, fetchFresh: fetcher(), ...options });
}

const ttl = (softTtlSec: number, hardTtlSec = DAY_SEC) =>
	Settings.isolated({ "github.cache.softTtlSec": softTtlSec, "github.cache.hardTtlSec": hardTtlSec });

const rowCount = (table: string) =>
	(openDb()?.query(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number } | undefined)?.c;

function issuePayload(number: number, body: string) {
	return {
		number,
		title: `Issue #${number}`,
		state: "OPEN",
		stateReason: null,
		author: { login: "octocat" },
		body,
		createdAt: "2026-04-01T09:00:00Z",
		updatedAt: "2026-04-01T10:00:00Z",
		url: `https://github.com/${TEST_REPO}/issues/${number}`,
		labels: [],
		comments: [],
	};
}

/** Creates a pre-migration cache database from `sql`, then reopens it through the cache layer. */
function legacyDb(sql: string): void {
	const legacy = new Database(process.env.OMP_GITHUB_CACHE_DB!);
	legacy.run(sql);
	legacy.close();
	resetCacheForTests();
}

const LEGACY_COLUMNS = `number INTEGER NOT NULL, include_comments INTEGER NOT NULL, fetched_at INTEGER NOT NULL,
	payload TEXT NOT NULL, rendered TEXT NOT NULL, source_url TEXT,
	PRIMARY KEY (auth_key, repo, kind, number, include_comments)`;

describe("github-cache db layer", () => {
	it("overwrites a row instead of creating duplicates, and keys rows by auth identity", () => {
		put(issueKey(7), { rendered: "rendered-v1", fetchedAt: 1000 });
		put(issueKey(7), { rendered: "rendered-v2", fetchedAt: 2000 });
		expect(getCached(TEST_REPO, "issue", 7, true)).toMatchObject({ rendered: "rendered-v2", fetchedAt: 2000 });
		expect(rowCount("github_view_cache")).toBe(1);

		put(issueKey(12), { authKey: "identity-a", rendered: "from-a" });
		put(issueKey(12), { authKey: "identity-b", rendered: "from-b" });
		expect(getCached(TEST_REPO, "issue", 12, true, "identity-a")?.rendered).toBe("from-a");
		expect(getCached(TEST_REPO, "issue", 12, true, "identity-b")?.rendered).toBe("from-b");
	});

	// Windows has no POSIX directory mode bits to preserve (stat reports 0o666 regardless).
	it.skipIf(process.platform === "win32")("does not chmod an existing cache parent directory", async () => {
		const parent = path.join(tempDir, "caller-owned-parent");
		await fs.mkdir(parent, { recursive: true, mode: 0o755 });
		await fs.chmod(parent, 0o755);
		process.env.OMP_GITHUB_CACHE_DB = path.join(parent, "github-cache.db");
		resetCacheForTests();
		expect(openDb()).not.toBeNull();
		expect((await fs.stat(parent)).mode & 0o777).toBe(0o755);
	});

	it("migrates a v3 cache whose kind CHECK predates mr-diff rows", () => {
		legacyDb(`
			CREATE TABLE github_view_cache (
				auth_key TEXT NOT NULL, repo TEXT NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('issue','pr','pr-diff')),
				${LEGACY_COLUMNS}
			);
			PRAGMA user_version = 3;
		`);
		const key: Key = { repo: "gitlab.com/g/p", kind: "mr-diff", number: 1, includeComments: false };
		put(key, { rendered: "mr-diff-body" });
		expect(getCached("gitlab.com/g/p", "mr-diff", 1, false)?.rendered).toBe("mr-diff-body");
	});

	it("adds revision to a v5 live cache without changing existing cache rows or PR pins", () => {
		legacyDb(`
			CREATE TABLE github_view_cache (
				auth_key TEXT NOT NULL, repo TEXT NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('issue','pr','pr-diff','mr','mr-diff','gl-issue')),
				${LEGACY_COLUMNS}
			);
			CREATE TABLE github_view_cache_generation (
				auth_key TEXT NOT NULL, repo TEXT NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('issue','pr','pr-diff')),
				number INTEGER NOT NULL, include_comments INTEGER NOT NULL,
				fetched_at INTEGER NOT NULL, retained_at INTEGER NOT NULL,
				payload TEXT NOT NULL, rendered TEXT NOT NULL, source_url TEXT,
				PRIMARY KEY (auth_key, repo, kind, number, include_comments, fetched_at)
			);
			INSERT INTO github_view_cache VALUES (
				'test-auth', 'owner/example', 'pr-diff', 321, 0, 12345, '{"files":[]}', 'live-pr-diff', NULL
			);
			INSERT INTO github_view_cache_generation VALUES (
				'test-auth', 'owner/example', 'pr-diff', 321, 0, 12345, 12346, '{"files":[]}', 'pinned-pr-diff', NULL
			);
			PRAGMA user_version = 5;
		`);
		const live = getCached(TEST_REPO, "pr-diff", 321, false, TEST_AUTH_KEY);
		expect(live).toMatchObject({ rendered: "live-pr-diff", fetchedAt: 12345 });
		expect(live?.revision).toBeUndefined();
		expect(getCachedGeneration(TEST_REPO, "pr-diff", 321, false, 12345, TEST_AUTH_KEY)?.rendered).toBe(
			"pinned-pr-diff",
		);
	});

	it("preserves rows across openDb() and honors the configured hard TTL via per-lookup sweep", async () => {
		const fourteenDaysAgo = Date.now() - 14 * DAY_SEC * 1000;
		const key = { ...issueKey(314), authKey: TEST_AUTH_KEY };
		// Closed, so the short revalidation window for open issues does not apply.
		put(key, { payload: { ...issuePayload(314, "old-body"), state: "CLOSED" }, fetchedAt: fourteenDaysAgo });

		// Opening the DB must not evict with the 7-day default.
		resetCacheForTests();
		expect(openDb()).not.toBeNull();
		expect(getCached(TEST_REPO, "issue", 314, true, TEST_AUTH_KEY)?.rendered).toBe("cached");

		// A 30-day soft and hard TTL keeps the row fresh without changing its timestamp.
		const noopFetch = fetcher("should-not-run");
		const lenient = await view(key, { fetchFresh: noopFetch, settings: ttl(30 * DAY_SEC, 30 * DAY_SEC) });
		expect(lenient.status).toBe("fresh");
		expect(noopFetch).not.toHaveBeenCalled();
		expect(getCached(TEST_REPO, "issue", 314, true, TEST_AUTH_KEY)?.fetchedAt).toBe(fourteenDaysAgo);

		// Reset so the throttled sweep runs again under the stricter configuration.
		resetCacheForTests();
		const refreshFetch = fetcher("refreshed-content");
		const strict = await view(key, { fetchFresh: refreshFetch, settings: ttl(DAY_SEC, DAY_SEC) });
		expect(strict.status).toBe("miss");
		expect(refreshFetch).toHaveBeenCalledTimes(1);
		const after = getCached(TEST_REPO, "issue", 314, true, TEST_AUTH_KEY);
		expect(after?.rendered).toBe("refreshed-content");
		expect(after?.fetchedAt).not.toBe(fourteenDaysAgo);
	});
});

describe("resolveGitlabCacheAuthKey", () => {
	const ENV_KEYS = ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN", "GLAB_CONFIG_DIR"] as const;
	const saved: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

	beforeEach(() => {
		for (const key of ENV_KEYS) {
			saved[key] = process.env[key];
			delete process.env[key];
		}
		// Empty config dir: no glab config.yml credential material.
		process.env.GLAB_CONFIG_DIR = tempDir;
	});

	afterEach(() => {
		for (const key of ENV_KEYS) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	});

	it("separates GitLab tokens and bypasses caching without credentials", () => {
		expect(resolveGitlabCacheAuthKey("gitlab.com")).toBeUndefined();
		process.env.GITLAB_TOKEN = "token-a";
		const keyA = resolveGitlabCacheAuthKey("gitlab.com");
		process.env.GITLAB_TOKEN = "token-b";
		const keyB = resolveGitlabCacheAuthKey("gitlab.com");
		expect(keyA).toBeDefined();
		expect(keyB).toBeDefined();
		expect(keyA).not.toBe(keyB);
	});
});

describe("getOrFetchView (TTL semantics)", () => {
	it.each([
		{
			name: "serves a row within the soft TTL",
			settings: undefined,
			ageMs: 60_000,
			status: "fresh",
			rendered: "cached",
			fetches: 0,
		},
		{
			name: "refreshes a row past the soft TTL synchronously",
			settings: ttl(60),
			ageMs: 300_000,
			status: "refreshed",
			rendered: "live",
			fetches: 1,
		},
		{
			name: "falls back to the stale row when that refresh fails",
			settings: ttl(60),
			ageMs: 300_000,
			status: "stale",
			rendered: "cached",
			fetches: 1,
			fails: true,
		},
		{
			name: "treats a row past the hard TTL as a miss",
			settings: ttl(60, 120),
			ageMs: 1_000_000,
			status: "miss",
			rendered: "live",
			fetches: 1,
		},
		{
			name: "does not serve a soft-fresh row past a shorter hard TTL",
			settings: ttl(300, 10),
			ageMs: 20_000,
			status: "miss",
			rendered: "live",
			fetches: 1,
		},
		{
			name: "bypasses the cache when github.cache.enabled = false",
			settings: Settings.isolated({ "github.cache.enabled": false }),
			ageMs: 0,
			status: "disabled",
			rendered: "live",
			fetches: 1,
		},
	])("$name", async ({ settings, ageMs, status, rendered, fetches, fails }) => {
		put(issueKey(42), { fetchedAt: Date.now() - ageMs });
		const fetchFresh = fails
			? vi.fn(async (): Promise<{ rendered: string; sourceUrl: undefined; payload: unknown }> => {
					throw new Error("offline");
				})
			: fetcher("live", { refreshed: true });
		const result = await view(issueKey(42), { fetchFresh, settings });
		expect(result.status).toBe(status);
		expect(result.rendered).toBe(rendered);
		expect(fetchFresh).toHaveBeenCalledTimes(fetches);
		if (status === "refreshed") {
			expect(getCached(TEST_REPO, "issue", 42, true)).toMatchObject({
				rendered: "live",
				payload: { refreshed: true },
			});
		}
	});

	it("revalidates an open PR within the soft TTL but serves a merged one from cache", async () => {
		const key: Key = { repo: TEST_REPO, kind: "pr", number: 60, includeComments: true };
		for (const state of ["OPEN", "MERGED"]) {
			put(key, { payload: { number: 60, state }, fetchedAt: Date.now() - 60_000 });
			const result = await view(key, { fetchFresh: fetcher("live", { number: 60, state: "MERGED" }) });
			expect({ state, rendered: result.rendered }).toEqual({
				state,
				rendered: state === "OPEN" ? "live" : "cached",
			});
		}
	});

	it("propagates aborts during a soft-expired synchronous refresh", async () => {
		const controller = new AbortController();
		controller.abort();
		const fetchFresh = vi.fn(async () => {
			throwIfAborted(controller.signal);
			return { rendered: "never", sourceUrl: undefined, payload: {} };
		});
		put(issueKey(53), { fetchedAt: Date.now() - 300_000 });
		await expect(view(issueKey(53), { fetchFresh, settings: ttl(60) })).rejects.toThrow(ToolAbortError);
		expect(fetchFresh).toHaveBeenCalledTimes(1);
	});

	it("reuses a diff row only when the live revision matches, regardless of soft TTL", async () => {
		const fetchRevision = vi.fn(async () => "base-a/head-a");
		const fetchFresh = fetcher("live-diff");
		put(diffKey(52), { rendered: "cached-diff", revision: "base-a/head-a", fetchedAt: Date.now() - 300_000 });
		const result = await view(diffKey(52), { fetchRevision, fetchFresh, settings: ttl(60) });
		expect(result).toMatchObject({ status: "fresh", rendered: "cached-diff" });
		expect(fetchRevision).toHaveBeenCalledTimes(1);
		expect(fetchFresh).not.toHaveBeenCalled();
	});

	it("rejects a diff when its revision changes during the live fetch", async () => {
		const fetchRevision = vi
			.fn<() => Promise<string | undefined>>()
			.mockResolvedValueOnce("base-b/head-b")
			.mockResolvedValueOnce("base-c/head-c");
		const fetchFresh = fetcher("live-diff");
		put(diffKey(54), { rendered: "old-diff", revision: "base-a/head-a" });
		await expect(view(diffKey(54), { fetchRevision, fetchFresh })).rejects.toThrow(
			/revision changed while fetching/i,
		);
		expect(fetchFresh).toHaveBeenCalledTimes(1);
		expect(getCached(TEST_REPO, "pr-diff", 54, false)?.rendered).toBe("old-diff");
	});

	it.each([
		{ name: "the revision is unavailable", probe: () => async () => undefined },
		{
			name: "the revision probe fails",
			probe: () => async () => {
				throw new Error("HTTP 502");
			},
		},
		{
			name: "the revision probe fails after the fetch",
			probe: () =>
				vi
					.fn<() => Promise<string | undefined>>()
					.mockResolvedValueOnce("base-b/head-b")
					.mockRejectedValueOnce(new Error("HTTP 502")),
		},
	])("fetches live without caching when $name", async ({ probe }) => {
		const fetchFresh = fetcher("live-diff");
		put(diffKey(55), { rendered: "unchecked-diff", revision: "base-a/head-a" });
		expect((await view(diffKey(55), { fetchRevision: probe(), fetchFresh })).rendered).toBe("live-diff");
		expect(fetchFresh).toHaveBeenCalledTimes(1);
		expect(getCached(TEST_REPO, "pr-diff", 55, false)?.rendered).toBe("unchecked-diff");
	});

	it("propagates an aborted revision probe", async () => {
		const fetchFresh = fetcher("live-diff");
		const fetchRevision = async () => {
			throw new ToolAbortError();
		};
		await expect(view(diffKey(57), { fetchRevision, fetchFresh })).rejects.toBeInstanceOf(ToolAbortError);
		expect(fetchFresh).not.toHaveBeenCalled();
	});

	it("does not retain generations for live diff writes or reads", async () => {
		const revision = "base-a/head-a";
		const firstAt = Date.now() - 300_000;
		put(diffKey(88), { rendered: "same-diff", revision, fetchedAt: firstAt });
		put(diffKey(88), { rendered: "same-diff", revision, fetchedAt: firstAt + 1_000 });
		const result = await view(diffKey(88), {
			fetchRevision: async () => revision,
			fetchFresh: fetcher("should-not-run"),
			settings: ttl(60),
		});
		expect(result).toMatchObject({ status: "fresh", rendered: "same-diff" });
		expect(rowCount("github_view_cache_generation")).toBe(0);
	});

	it("keeps a published generation when a different diff reuses its timestamp", () => {
		const fetchedAt = Date.now();
		const retain = (rendered: string) =>
			retainCachedGeneration({ ...diffKey(91), payload: { files: [] }, rendered, fetchedAt });
		expect(retain("first-diff")).toBe(fetchedAt);
		expect(retain("second-diff")).toBe(fetchedAt + 1);
		expect(retain("first-diff")).toBe(fetchedAt);
		expect(getCachedGeneration(TEST_REPO, "pr-diff", 91, false, fetchedAt)?.rendered).toBe("first-diff");
		expect(getCachedGeneration(TEST_REPO, "pr-diff", 91, false, fetchedAt + 1)?.rendered).toBe("second-diff");
	});

	it("counts pinned retention from when the generation was retained, not fetched", () => {
		const settings = Settings.isolated({ "github.cache.hardTtlSec": 3600 });
		const now = Date.now();
		// A stale live row /review pins near the end of its hard TTL.
		const fetchedAt = now - 3500_000;
		expect(
			retainCachedGeneration({ ...diffKey(92), payload: { files: [] }, rendered: "pinned-diff", fetchedAt }),
		).toBe(fetchedAt);
		const retained = () => getRetainedGeneration(TEST_REPO, "pr-diff", 92, false, fetchedAt, undefined, settings);

		vi.spyOn(Date, "now").mockReturnValue(now + 600_000);
		expect(retained()?.rendered).toBe("pinned-diff");
		vi.spyOn(Date, "now").mockReturnValue(now + 3700_000);
		expect(retained()).toBeNull();
		expect(getCachedGeneration(TEST_REPO, "pr-diff", 92, false, fetchedAt)).toBeNull();
	});

	it("does not let a diff fetch started before invalidation overwrite the post-invalidation row", async () => {
		const oldRefresh = Promise.withResolvers<{ rendered: string; sourceUrl: undefined; payload: unknown }>();
		const started = Promise.withResolvers<void>();
		const oldLookup = view(diffKey(54), {
			settings: ttl(60),
			fetchRevision: async () => "base-a/head-a",
			fetchFresh: () => {
				started.resolve();
				return oldRefresh.promise;
			},
		});
		await started.promise;
		invalidateAllForRepo(TEST_REPO);
		const next = await view(diffKey(54), {
			settings: ttl(60),
			fetchRevision: async () => "base-b/head-b",
			fetchFresh: fetcher("head B"),
		});
		expect(next.rendered).toBe("head B");
		oldRefresh.resolve({ rendered: "head A", sourceUrl: undefined, payload: {} });
		await oldLookup;
		expect(getCached(TEST_REPO, "pr-diff", 54, false)).toMatchObject({
			rendered: "head B",
			revision: "base-b/head-b",
		});
	});
});

describe("getOrFetchView (concurrent lookups)", () => {
	const CALLS = 50;
	const REVISION = "base-a:head-a";
	const fetchRevision = async () => REVISION;
	// Each call joins the shared lookup in the microtask drain after the calls start (its revision probe and the
	// cache read after it run as promise work), so `Bun.sleep(5)`, a timer, fires only after every call has joined.

	it("runs one fetch for 50 concurrent misses of one row", async () => {
		const { fetchFresh, open } = gatedFetcher("live-diff");
		const calls = Array.from({ length: CALLS }, () =>
			view(diffKey(101), { authKey: TEST_AUTH_KEY, fetchRevision, fetchFresh }),
		);
		await Bun.sleep(5);
		open();
		const results = await Promise.all(calls);
		expect(fetchFresh).toHaveBeenCalledTimes(1);
		for (const result of results) expect(result).toMatchObject({ status: "miss", rendered: "live-diff" });
	});

	it("an aborted call ends alone while the shared fetch goes on", async () => {
		const { fetchFresh, open } = gatedFetcher("live-diff");
		const controllers = Array.from({ length: CALLS }, () => new AbortController());
		const calls = controllers.map(controller =>
			view(diffKey(102), { authKey: TEST_AUTH_KEY, fetchRevision, fetchFresh, signal: controller.signal }),
		);
		await Bun.sleep(5);
		controllers[0]!.abort();
		open();
		const [first, ...rest] = await Promise.allSettled(calls);
		expect(fetchFresh).toHaveBeenCalledTimes(1);
		expect(fetchFresh.mock.calls[0]?.[0]?.aborted).toBe(false);
		expect(first?.status).toBe("rejected");
		expect((first as PromiseRejectedResult).reason).toBeInstanceOf(ToolAbortError);
		expect(rest).toHaveLength(CALLS - 1);
		for (const result of rest) {
			expect(result).toMatchObject({ status: "fulfilled", value: { status: "miss", rendered: "live-diff" } });
		}
	});

	it("two aborted waiters abort the shared fetch, store nothing, and the next call fetches again", async () => {
		const gate = Promise.withResolvers<void>();
		// Ignores its signal, as a fetch that cannot stop would, and answers once the gate opens.
		const fetchFresh = vi.fn(async (_signal?: AbortSignal): Promise<FreshResult<unknown>> => {
			await gate.promise;
			return { rendered: "live-diff", sourceUrl: undefined, payload: {} };
		});
		const options = { authKey: TEST_AUTH_KEY, fetchRevision, fetchFresh };
		const controllers = [new AbortController(), new AbortController()];
		const calls = controllers.map(controller => view(diffKey(111), { ...options, signal: controller.signal }));
		await Bun.sleep(5);
		for (const controller of controllers) controller.abort();
		for (const result of await Promise.allSettled(calls)) {
			expect(result.status).toBe("rejected");
			expect((result as PromiseRejectedResult).reason).toBeInstanceOf(ToolAbortError);
		}
		expect(fetchFresh).toHaveBeenCalledTimes(1);
		expect(fetchFresh.mock.calls[0]?.[0]?.aborted).toBe(true);

		// The orphaned fetch answers after both waiters left and must not fill the row. Nothing exposes its promise,
		// so a timer, which fires after its promise work, lets it settle.
		gate.resolve();
		await Bun.sleep(5);
		expect(getCached(TEST_REPO, "pr-diff", 111, false, TEST_AUTH_KEY)).toBeNull();

		expect(await view(diffKey(111), options)).toMatchObject({ status: "miss", rendered: "live-diff" });
		expect(fetchFresh).toHaveBeenCalledTimes(2);
	});

	it("an already aborted call starts no fetch", async () => {
		const fetchFresh = fetcher("live-diff");
		const options = { authKey: TEST_AUTH_KEY, fetchRevision, fetchFresh };
		const aborted = view(diffKey(110), { ...options, signal: AbortSignal.abort() });
		await expect(aborted).rejects.toBeInstanceOf(ToolAbortError);
		expect(fetchFresh).not.toHaveBeenCalled();

		expect(await view(diffKey(110), options)).toMatchObject({ status: "miss", rendered: "live-diff" });
		expect(fetchFresh).toHaveBeenCalledTimes(1);
	});

	it("a failed shared fetch fails every waiter, and the next call fetches again", async () => {
		const gate = Promise.withResolvers<void>();
		const failure = new Error("HTTP 502 from GitHub");
		const fetchFresh = vi
			.fn(async (): Promise<FreshResult<unknown>> => ({ rendered: "live-diff", sourceUrl: undefined, payload: {} }))
			.mockImplementationOnce(async () => {
				await gate.promise;
				throw failure;
			});
		const lookup = () => view(diffKey(103), { authKey: TEST_AUTH_KEY, fetchRevision, fetchFresh });
		const calls = Array.from({ length: CALLS }, lookup);
		await Bun.sleep(5);
		gate.resolve();
		const results = await Promise.allSettled(calls);
		expect(fetchFresh).toHaveBeenCalledTimes(1);
		for (const result of results) expect(result).toEqual({ status: "rejected", reason: failure });

		expect(await lookup()).toMatchObject({ status: "miss", rendered: "live-diff" });
		expect(fetchFresh).toHaveBeenCalledTimes(2);
	});

	it("concurrent misses of two rows run one fetch per row", async () => {
		const authKeys = [TEST_AUTH_KEY, "other-auth"];
		const fetches = authKeys.map(authKey => gatedFetcher(`diff for ${authKey}`));
		const calls = Array.from({ length: CALLS }, (_, index) => {
			const { fetchFresh } = fetches[index % 2]!;
			return view(diffKey(104), { authKey: authKeys[index % 2], fetchRevision, fetchFresh });
		});
		await Bun.sleep(5);
		for (const { open } of fetches) open();
		const results = await Promise.all(calls);
		for (const { fetchFresh } of fetches) expect(fetchFresh).toHaveBeenCalledTimes(1);
		results.forEach((result, index) => expect(result.rendered).toBe(`diff for ${authKeys[index % 2]}`));
	});

	it("concurrent refreshes of one stored row run one fetch", async () => {
		put(diffKey(105), { authKey: TEST_AUTH_KEY, rendered: "old-diff", revision: "rev-old" });
		const { fetchFresh, open } = gatedFetcher("new-diff");
		const calls = Array.from({ length: CALLS }, () =>
			view(diffKey(105), { authKey: TEST_AUTH_KEY, fetchRevision: async () => "rev-new", fetchFresh }),
		);
		await Bun.sleep(5);
		open();
		const results = await Promise.all(calls);
		expect(fetchFresh).toHaveBeenCalledTimes(1);
		for (const result of results) expect(result).toMatchObject({ status: "refreshed", rendered: "new-diff" });
	});

	it("concurrent warm reads of one row share one decoded copy", async () => {
		put(diffKey(106), {
			authKey: TEST_AUTH_KEY,
			rendered: "stored-diff",
			payload: { unified: "", files: [] },
			revision: REVISION,
		});
		const { fetchFresh, open } = gatedFetcher("should-not-run");
		const calls = Array.from({ length: CALLS }, () =>
			view(diffKey(106), { authKey: TEST_AUTH_KEY, fetchRevision, fetchFresh }),
		);
		await Bun.sleep(5);
		open();
		const results = await Promise.all(calls);
		expect(fetchFresh).not.toHaveBeenCalled();
		for (const result of results) {
			expect(result).toMatchObject({ status: "fresh", rendered: "stored-diff" });
			expect(result.payload).toBe(results[0]!.payload);
		}
	});

	it("a warm read sees a row another connection rewrote while a copy is held", async () => {
		const key = issueKey(107);
		const lookup = () => view(key, { authKey: TEST_AUTH_KEY, fetchFresh: fetcher("should-not-run") });
		put(key, {
			authKey: TEST_AUTH_KEY,
			rendered: "first",
			payload: { body: "first" },
			fetchedAt: Date.now() - 1000,
		});
		const held = await lookup();
		expect((await lookup()).payload).toBe(held.payload);

		const other = new Database(process.env.OMP_GITHUB_CACHE_DB!);
		other
			.query(
				"INSERT OR REPLACE INTO github_view_cache (auth_key, repo, kind, number, include_comments, fetched_at, payload, rendered, source_url, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				TEST_AUTH_KEY,
				TEST_REPO,
				"issue",
				107,
				1,
				Date.now(),
				JSON.stringify({ body: "second" }),
				"second",
				null,
				null,
			);
		other.close();

		expect(await lookup()).toMatchObject({ status: "fresh", rendered: "second", payload: { body: "second" } });
		expect(held).toMatchObject({ rendered: "first", payload: { body: "first" } });
	});

	it("a held warm result keeps its decoded copy across a collection", async () => {
		const key = issueKey(108);
		put(key, { authKey: TEST_AUTH_KEY, rendered: "stored", payload: { body: "stored" } });
		const fetchFresh = vi.fn(async (): Promise<FreshResult<unknown>> => {
			throw new Error("a warm read must not fetch");
		});
		const lookup = () => view(key, { authKey: TEST_AUTH_KEY, fetchFresh });
		const first = await lookup();
		// A WeakRef target lives until the current task ends, and fake timers cannot end a task: yield one.
		await Bun.sleep(0);
		Bun.gc(true);
		const second = await lookup();
		expect(fetchFresh).not.toHaveBeenCalled();
		expect(second.payload).toBe(first.payload);
		expect(first).toMatchObject({ status: "fresh", rendered: "stored" });
	});

	it("a held pr:// diff result keeps its decoded copy across a collection", async () => {
		const diff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
		put(diffKey(109), {
			authKey: TEST_AUTH_KEY,
			rendered: diff,
			payload: { unified: "", files: parsePrUnifiedDiff(diff).files },
			revision: "base-sha:head-sha",
		});
		vi.spyOn(github, "json").mockResolvedValue({ baseRefOid: "base-sha", headRefOid: "head-sha" } as never);
		const fetchDiff = vi.spyOn(github, "text").mockRejectedValue(new Error("a warm read must not fetch"));
		const lookup = () =>
			getOrFetchPrDiff({ cwd: "/tmp/test", repo: TEST_REPO, number: 109, cacheAuthKey: TEST_AUTH_KEY });
		const first = await lookup();
		// Ends the task, as above, so the collection can clear what only a WeakRef holds.
		await Bun.sleep(0);
		Bun.gc(true);
		const second = await lookup();
		expect(fetchDiff).not.toHaveBeenCalled();
		expect(second.payload.files).toBe(first.payload.files);
		expect(first).toMatchObject({ status: "fresh", payload: { unified: diff } });
	});
});

describe("gh-wired wrappers", () => {
	const issue = (options: { issue: string; repo?: string; includeComments?: boolean }) =>
		getOrFetchIssue({ cwd: "/tmp/test", repo: TEST_REPO, cacheAuthKey: TEST_AUTH_KEY, ...options });

	it("getOrFetchIssue serves a second call from cache, keyed by comments and by a URL identifier", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue(issuePayload(7, "body") as never);
		const first = await issue({ issue: "7", includeComments: false });
		expect(first.status).toBe("miss");
		const second = await issue({ issue: "7", includeComments: false });
		expect(second.status).toBe("fresh");
		expect(second.rendered).toBe(first.rendered);
		expect(spy).toHaveBeenCalledTimes(1);

		// Comments-on is a different key; a full issue URL reads the same row as number + repo.
		await issue({ issue: `https://github.com/${TEST_REPO}/issues/7`, repo: undefined });
		expect(spy).toHaveBeenCalledTimes(2);
		await issue({ issue: "7", includeComments: true });
		await issue({ issue: "7", includeComments: false });
		expect(spy).toHaveBeenCalledTimes(2);
		expect(getCached(TEST_REPO, "issue", 7, true, TEST_AUTH_KEY)?.rendered).toContain("Issue #7");
	});

	it("getOrFetchPr caches a PR view by (repo, number)", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue({
			number: 77,
			title: "PR #77",
			state: "OPEN",
			isDraft: false,
			baseRefName: "main",
			headRefName: "feature/x",
			author: { login: "octocat" },
			body: "pr-body",
			createdAt: "2026-04-01T09:00:00Z",
			updatedAt: "2026-04-01T10:00:00Z",
			url: `https://github.com/${TEST_REPO}/pull/77`,
			labels: [],
			files: [],
			reviews: [],
			comments: [],
		} as never);
		const pr = () =>
			getOrFetchPr({
				cwd: "/tmp/test",
				repo: TEST_REPO,
				number: 77,
				includeComments: false,
				cacheAuthKey: TEST_AUTH_KEY,
			});
		const first = await pr();
		expect(first.status).toBe("miss");
		const second = await pr();
		expect(second.status).toBe("fresh");
		expect(second.rendered).toBe(first.rendered);
		expect(spy).toHaveBeenCalledTimes(1);
	});
});

describe("GitLab cache isolation and open-state soft TTL", () => {
	it("uses 15s soft TTL for 'opened' MRs and isolates project paths when GH_HOST is set", async () => {
		const prevGhHost = process.env.GH_HOST;
		process.env.GH_HOST = "gitlab.example.com";
		try {
			const settings = Settings.isolated({ "github.cache.softTtlSec": 300 });
			const project = "gitlab.example.com/acme/api";
			const key: Key = { repo: project, kind: "mr", number: 4, includeComments: true };
			const now = Date.now();
			put(key, { payload: { state: "opened" }, fetchedAt: now - 10_000 });
			expect(getCached(project, "mr", 4, true)?.repo).toBe(project);

			const fetchFresh = fetcher("refreshed", { state: "opened" });
			expect((await view(key, { settings, now, fetchFresh })).status).toBe("fresh");
			expect(fetchFresh).toHaveBeenCalledTimes(0);
			expect((await view(key, { settings, now: now + 10_000, fetchFresh })).status).toBe("refreshed");
			expect(fetchFresh).toHaveBeenCalledTimes(1);
		} finally {
			if (prevGhHost === undefined) delete process.env.GH_HOST;
			else process.env.GH_HOST = prevGhHost;
		}
	});
});
