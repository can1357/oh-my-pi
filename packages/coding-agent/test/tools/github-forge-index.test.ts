import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	clearAll,
	getCached,
	getForgeIndexFreshnessSync,
	getOrFetchView,
	invalidateAllForNumber,
	invalidateAllForRepo,
	invalidatePullRequestsForRepo,
	openDb,
	putCached,
	readForgeIndexSync,
	resetForTests as resetCacheForTests,
	upsertForgeIndex,
} from "@oh-my-pi/pi-coding-agent/tools/github-cache";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { parseMentionQuery } from "../../src/autocomplete/mentions/parse";
import { GithubMentionPart } from "../../src/autocomplete/mentions/sources/forge";
import * as ghCommon from "../../src/tools/gh-common";
import * as githubCache from "../../src/tools/github-cache";
import { github } from "../../src/utils/github";

const TEST_REPO = "Owner/Example";
const OTHER_REPO = "Owner/Other";

let tempDir: string;
let originalEnv: string | undefined;

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-forge-index-"));
	originalEnv = process.env.OMP_GITHUB_CACHE_DB;
	process.env.OMP_GITHUB_CACHE_DB = path.join(tempDir, "github-cache.db");
	resetCacheForTests();
});

afterEach(async () => {
	vi.restoreAllMocks();
	resetCacheForTests();
	if (originalEnv === undefined) delete process.env.OMP_GITHUB_CACHE_DB;
	else process.env.OMP_GITHUB_CACHE_DB = originalEnv;
	await removeWithRetries(tempDir);
});

/** A forge index entry; title, state and author default to plain values. */
function entry(
	kind: "pr" | "issue",
	number: number,
	updatedAt: string,
	fields: { title?: string; state?: string; author?: string } = {},
) {
	return { kind, number, title: `${kind} ${number}`, state: "OPEN", author: "octocat", updatedAt, ...fields };
}

const keys = (repo: string, authKey?: string | null) =>
	readForgeIndexSync(repo, authKey).map(e => `${e.kind}#${e.number}`);

describe("github_forge_index storage helpers", () => {
	it("returns empty array and null freshness when no rows exist or authKey is null", () => {
		expect(readForgeIndexSync(TEST_REPO)).toEqual([]);
		expect(getForgeIndexFreshnessSync(TEST_REPO)).toBeNull();

		upsertForgeIndex(TEST_REPO, [entry("pr", 1, "2026-04-01T10:00:00Z")], null);
		expect(readForgeIndexSync(TEST_REPO, null)).toEqual([]);
		expect(getForgeIndexFreshnessSync(TEST_REPO, null)).toBeNull();
		expect(readForgeIndexSync(TEST_REPO)).toEqual([]);
	});

	it("upserts, deduplicates, normalizes repo names, isolates auth keys, and sorts newest first", () => {
		const before = Date.now();
		upsertForgeIndex(
			"github.com/Owner/Example",
			[
				entry("issue", 10, "2026-04-01T08:00:00Z"),
				entry("pr", 25, "2026-04-02T12:00:00Z"),
				// Same timestamp, higher number.
				entry("pr", 30, "2026-04-02T12:00:00Z"),
			],
			"auth-a",
		);
		const after = Date.now();
		// Overwrite the existing entry for #10.
		const updated = entry("issue", 10, "2026-04-03T00:00:00Z", {
			title: "Updated issue title",
			state: "CLOSED",
			author: "alice",
		});
		upsertForgeIndex("owner/example", [updated], "auth-a");

		expect(keys("OWNER/EXAMPLE", "auth-a")).toEqual(["issue#10", "pr#30", "pr#25"]);
		expect(readForgeIndexSync(TEST_REPO, "auth-a")[0]).toMatchObject({ ...updated, state: "closed" });
		const freshness = getForgeIndexFreshnessSync("owner/example", "auth-a")!;
		expect(freshness).toBeGreaterThanOrEqual(before);
		expect(freshness).toBeLessThanOrEqual(after + 50);
		// A different auth key sees an empty index.
		expect(readForgeIndexSync(TEST_REPO, "auth-b")).toEqual([]);
		expect(getForgeIndexFreshnessSync(TEST_REPO, "auth-b")).toBeNull();
	});

	it("caps readForgeIndexSync at 200 rows", () => {
		const second = (i: number) => `${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`;
		upsertForgeIndex(
			TEST_REPO,
			Array.from({ length: 220 }, (_, i) => entry("issue", i + 1, `2026-04-01T00:${second(i)}Z`)),
		);
		const entries = readForgeIndexSync(TEST_REPO);
		expect(entries).toHaveLength(200);
		expect(entries[0]?.number).toBe(220);
	});
});

describe("opportunistic indexing on github_view_cache writes", () => {
	it("populates github_forge_index when putCached and getOrFetchView store PRs and issues without dropping view cache", async () => {
		const issueFetchedAt = Date.now() - 1000;
		const issue = { number: 42, title: "Fix palette focus", state: "OPEN", updatedAt: "2026-05-01T10:00:00Z" };
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 42,
			includeComments: true,
			payload: { ...issue, author: { login: "alice" } },
			rendered: "# Issue #42",
			fetchedAt: issueFetchedAt,
			authKey: "auth-1",
		});
		const pr = {
			number: 99,
			title: "Unified @ mention palette",
			state: "OPEN",
			isDraft: true,
			author: "bob",
			updatedAt: "2026-05-02T12:00:00Z",
		};
		upsertForgeIndex(TEST_REPO, [entry("pr", 99, pr.updatedAt, { state: "draft" })], "auth-1");
		await getOrFetchView({
			repo: TEST_REPO,
			kind: "pr",
			number: 99,
			includeComments: false,
			authKey: "auth-1",
			fetchFresh: async () => ({
				rendered: "# PR #99",
				sourceUrl: "https://github.com/owner/example/pull/99",
				payload: pr,
			}),
		});
		// Non-pr/issue kinds do not insert into github_forge_index.
		putCached({
			repo: TEST_REPO,
			kind: "pr-diff",
			number: 99,
			includeComments: false,
			payload: { title: "Should be ignored", files: [] },
			rendered: "diff",
			fetchedAt: Date.now(),
			authKey: "auth-1",
		});

		// Existing github_view_cache rows remain intact.
		expect(getCached(TEST_REPO, "issue", 42, true, "auth-1")?.rendered).toBe("# Issue #42");
		const entries = readForgeIndexSync(TEST_REPO, "auth-1");
		expect(entries).toHaveLength(2);
		expect(getCached(TEST_REPO, "pr", 99, false, "auth-1")?.payload).toMatchObject({ state: "OPEN", isDraft: true });
		expect(entries[0]).toMatchObject({
			kind: "pr",
			number: 99,
			title: pr.title,
			state: "draft",
			author: pr.author,
			updatedAt: pr.updatedAt,
		});
		expect(entries[1]).toMatchObject({
			kind: "issue",
			...issue,
			state: "open",
			author: "alice",
			fetchedAt: issueFetchedAt,
		});
	});

	it("ranks viewed and legacy open issues ahead of a newer closed match in bare and typed mentions", async () => {
		vi.spyOn(vcs, "git").mockReturnValue({} as never);
		vi.spyOn(github, "available").mockReturnValue(true);
		const run = vi.spyOn(github, "run").mockRejectedValue(new Error("Unexpected gh invocation"));
		vi.spyOn(ghCommon, "tryResolveCurrentRepo").mockResolvedValue(TEST_REPO);
		vi.spyOn(githubCache, "resolveGithubCacheAuthKey").mockReturnValue("key");
		upsertForgeIndex(TEST_REPO, [entry("issue", 1, "2026-05-01", { state: "OPEN" })], "key");
		for (const payload of [
			entry("issue", 2, "2026-05-02", { state: "OPEN" }),
			entry("issue", 3, "2026-05-03", { state: "CLOSED" }),
		]) {
			putCached({
				repo: TEST_REPO,
				kind: "issue",
				number: payload.number,
				includeComments: false,
				payload,
				rendered: payload.title,
				authKey: "key",
			});
		}

		const part = new GithubMentionPart(() => tempDir);
		const bare = await part.queryAsync(parseMentionQuery("@git:issue:")!, new AbortController().signal, () => {});
		const typed = part.querySync(parseMentionQuery("@git:issue:issue")!);
		const expected = ["issue://2", "issue://1", "issue://3"];
		expect(bare?.items.map(item => item.insertText)).toEqual(expected);
		expect(typed.items.map(item => item.insertText)).toEqual(expected);
		expect(run).not.toHaveBeenCalled();
	});
});

describe("github_forge_index invalidation and eviction", () => {
	it("clears matching entries on invalidatePullRequestsForRepo, invalidateAllForRepo, and clearAll", () => {
		const at = "2026-05-01T00:00:00Z";
		upsertForgeIndex(TEST_REPO, [entry("pr", 1, at), entry("issue", 2, at)]);
		upsertForgeIndex(OTHER_REPO, [entry("pr", 3, at)]);

		invalidatePullRequestsForRepo(TEST_REPO);
		expect(keys(TEST_REPO)).toEqual(["issue#2"]);
		expect(keys(OTHER_REPO)).toEqual(["pr#3"]);
		invalidateAllForRepo(TEST_REPO);
		expect(keys(TEST_REPO)).toEqual([]);
		expect(keys(OTHER_REPO)).toEqual(["pr#3"]);
		clearAll();
		expect(keys(OTHER_REPO)).toEqual([]);
	});

	it("drops a renamed item's autocomplete entry on invalidateAllForNumber, scoped to its repo", () => {
		const at = "2026-05-01T00:00:00Z";
		upsertForgeIndex(TEST_REPO, [entry("pr", 1, at), entry("pr", 2, at)]);
		upsertForgeIndex(OTHER_REPO, [entry("pr", 1, at)]);

		invalidateAllForNumber(1, "github.com/owner/example");
		expect(keys(TEST_REPO)).toEqual(["pr#2"]);
		expect(keys(OTHER_REPO)).toEqual(["pr#1"]);
		invalidateAllForNumber(1);
		expect(keys(OTHER_REPO)).toEqual([]);
	});

	it("evicts expired github_forge_index rows during hard TTL sweep", async () => {
		openDb()!
			.query(
				"INSERT INTO github_forge_index (auth_key, repo, kind, number, title, state, author, updated_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				"default",
				"owner/example",
				"issue",
				7,
				"Stale issue",
				"OPEN",
				"a",
				"2026-01-01T00:00:00Z",
				Date.now() - 600_000,
			);
		expect(readForgeIndexSync(TEST_REPO)).toHaveLength(1);

		await getOrFetchView({
			repo: OTHER_REPO,
			kind: "issue",
			number: 1,
			includeComments: false,
			settings: Settings.isolated({
				"github.cache.enabled": true,
				"github.cache.softTtlSec": 60,
				"github.cache.hardTtlSec": 120,
			}),
			fetchFresh: async () => ({
				rendered: "ok",
				sourceUrl: undefined,
				payload: { title: "Fresh", state: "OPEN", author: { login: "b" }, updatedAt: "2026-05-01T00:00:00Z" },
			}),
		});

		expect(readForgeIndexSync(TEST_REPO)).toEqual([]);
		expect(readForgeIndexSync(OTHER_REPO)).toHaveLength(1);
	});
});
