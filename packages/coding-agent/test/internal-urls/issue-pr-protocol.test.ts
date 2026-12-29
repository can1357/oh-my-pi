import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { parsePrUnifiedDiff, retainPrDiffGeneration } from "@oh-my-pi/pi-coding-agent/tools/gh-pr-diff";
import {
	getCached,
	getCachedGeneration,
	resetForTests as resetCacheForTests,
	resolveGithubCacheAuthKey,
} from "@oh-my-pi/pi-coding-agent/tools/github-cache";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { resourceText } from "../helpers/resource-text";

let tempDir: string;
let originalEnv: string | undefined;

let originalGhToken: string | undefined;
beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "issue-pr-protocol-"));
	originalEnv = process.env.OMP_GITHUB_CACHE_DB;
	process.env.OMP_GITHUB_CACHE_DB = path.join(tempDir, "github-cache.db");
	originalGhToken = process.env.GH_TOKEN;
	process.env.GH_TOKEN = "test-token";
	resetCacheForTests();
	InternalUrlRouter.resetForTests();
});

afterEach(async () => {
	resetCacheForTests();
	InternalUrlRouter.resetForTests();
	if (originalEnv === undefined) {
		delete process.env.OMP_GITHUB_CACHE_DB;
	} else {
		process.env.OMP_GITHUB_CACHE_DB = originalEnv;
	}
	if (originalGhToken === undefined) {
		delete process.env.GH_TOKEN;
	} else {
		process.env.GH_TOKEN = originalGhToken;
	}
	vi.restoreAllMocks();
	await removeWithRetries(tempDir);
});

function issuePayload(number: number, body: string, commentBodies: string[] = []) {
	return {
		number,
		title: `Issue #${number}`,
		state: "OPEN",
		stateReason: null,
		author: { login: "octocat" },
		body,
		createdAt: "2026-04-01T09:00:00Z",
		updatedAt: "2026-04-01T10:00:00Z",
		url: `https://github.com/owner/example/issues/${number}`,
		labels: [],
		comments: commentBodies.map((cb, idx) => ({
			author: { login: `user${idx}` },
			body: cb,
			createdAt: "2026-04-01T11:00:00Z",
			url: `https://github.com/owner/example/issues/${number}#issuecomment-${idx + 1}`,
			isMinimized: false,
		})),
	};
}

interface PrPayloadReview {
	author: { login: string };
	body: string;
	commit: { oid: string };
	state: string;
	submittedAt: string;
}

function prPayload(number: number, body: string) {
	const reviews: PrPayloadReview[] = [];
	return {
		number,
		title: `PR #${number}`,
		state: "OPEN",
		isDraft: false,
		baseRefName: "main",
		headRefName: "feature/x",
		author: { login: "octocat" },
		body,
		createdAt: "2026-04-01T09:00:00Z",
		updatedAt: "2026-04-01T10:00:00Z",
		url: `https://github.com/owner/example/pull/${number}`,
		labels: [],
		files: [],
		reviews,
		comments: [],
	};
}

function mockPr(number: number, payload = (_args: string[]) => prPayload(number, "pr body")) {
	return vi.spyOn(github, "json").mockImplementation(async (_cwd, args) => {
		if (args.includes(`/repos/owner/example/pulls/${number}/comments`)) return [] as never;
		return payload(args) as never;
	});
}

function requestedJsonFields(args: string[]): Set<string> {
	const jsonIndex = args.indexOf("--json");
	const fieldsArg = jsonIndex >= 0 ? args[jsonIndex + 1] : undefined;
	return new Set((fieldsArg ?? "").split(",").filter(Boolean));
}

function prPayloadWithRequestedFields(args: string[], number: number, body: string) {
	const payload = prPayload(number, body);
	const fields = requestedJsonFields(args);
	if (fields.has("reviews")) {
		payload.reviews = [
			{
				author: { login: "approver" },
				body: "Approved from the formal review flow.",
				commit: { oid: "1234567890abcdef1234567890abcdef12345678" },
				state: "APPROVED",
				submittedAt: "2026-04-01T12:00:00Z",
			},
		];
	}
	return payload;
}

interface DiffFileSpec {
	name: string;
	adds?: number;
	dels?: number;
	mode?: "modified" | "added" | "deleted";
	oldName?: string;
	binary?: boolean;
}

function pinDiff(rendered: string, fetchedAt: number, cacheAuthKey: string | undefined) {
	return retainPrDiffGeneration({
		repo: "owner/example",
		number: 77,
		fetchedAt,
		rendered,
		files: parsePrUnifiedDiff(rendered).files,
		cacheAuthKey,
	});
}

function makePrDiff(files: DiffFileSpec[]): string {
	return files
		.map(f => {
			const oldPath = f.oldName ?? f.name;
			const lines: string[] = [`diff --git a/${oldPath} b/${f.name}`];
			if (f.mode === "added") lines.push("new file mode 100644");
			if (f.mode === "deleted") lines.push("deleted file mode 100644");
			if (f.oldName) {
				lines.push(`rename from ${oldPath}`, `rename to ${f.name}`);
			}
			lines.push("index 0000000..1111111 100644");
			lines.push(`--- a/${oldPath}`);
			lines.push(`+++ b/${f.name}`);
			if (f.binary) {
				lines.push(`Binary files a/${oldPath} and b/${f.name} differ`);
			} else {
				lines.push("@@ -1,1 +1,1 @@");
				for (let i = 0; i < (f.dels ?? 0); i += 1) lines.push(`-old line ${i}`);
				for (let i = 0; i < (f.adds ?? 0); i += 1) lines.push(`+new line ${i}`);
			}
			return lines.join("\n");
		})
		.join("\n");
}

describe("issue:// protocol handler", () => {
	it("resolves issue://owner/repo/<n> through the shared cache", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue(issuePayload(42, "issue body", ["c1"]) as never);

		const router = InternalUrlRouter.instance();
		const first = await router.resolve("issue://owner/example/42");

		expect(first.contentType).toBe("text/markdown");
		expect(first.url).toBe("issue://owner/example/42");
		expect(first.content).toContain("# Issue #42: Issue #42");
		expect(first.immutable).toBe(true);
		expect(first.notes?.[0]).toBe("Fetched live");
		expect(spy).toHaveBeenCalledTimes(1);

		const second = await router.resolve("issue://owner/example/42");
		expect(second.content).toBe(first.content);
		expect(second.notes?.[0]).toMatch(/^Cached:/);
		// Same key, soft TTL hit — no additional gh invocation.
		expect(spy).toHaveBeenCalledTimes(1);
	});

	it("marks soft-expired issue fallback content as stale when live refresh fails", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue(issuePayload(43, "cached body") as never);
		const settings = Settings.isolated({
			"github.cache.softTtlSec": 0,
			"github.cache.hardTtlSec": 86400,
		});

		const router = InternalUrlRouter.instance();
		await router.resolve("issue://owner/example/43");
		await Bun.sleep(1);
		spy.mockImplementation(async () => {
			throw new Error("offline");
		});

		const resource = await router.resolve("issue://owner/example/43", { settings });
		expect(resourceText(resource).startsWith("> WARNING: Live GitHub refresh failed")).toBe(true);
		expect(resource.notes?.[0]).toMatch(/^WARNING: showing cached content/);
		expect(resource.content).toContain("cached body");
		expect(spy).toHaveBeenCalledTimes(2);
	});

	it("retries issue://owner/repo/<n> without stateReason when gh does not support it", async () => {
		const spy = vi.spyOn(github, "json").mockImplementation(async (_cwd, args) => {
			if (requestedJsonFields(args).has("stateReason")) {
				throw new Error('Unknown JSON field: "stateReason"');
			}
			return issuePayload(42, "issue body") as never;
		});

		const router = InternalUrlRouter.instance();
		const resource = await router.resolve("issue://owner/example/42");

		expect(resource.content).toContain("# Issue #42: Issue #42");
		expect(resource.content).not.toContain("State reason");
		expect(spy).toHaveBeenCalledTimes(2);
		expect(requestedJsonFields(spy.mock.calls[0]?.[1] as string[]).has("stateReason")).toBe(true);
		expect(requestedJsonFields(spy.mock.calls[1]?.[1] as string[]).has("stateReason")).toBe(false);
	});

	it("?comments=0 selects a separate cache row with comments suppressed", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue(issuePayload(9, "body9", ["visible comment"]) as never);

		const router = InternalUrlRouter.instance();
		const withComments = await router.resolve("issue://owner/example/9");
		const without = await router.resolve("issue://owner/example/9?comments=0");

		// Two distinct keys → two underlying fetches.
		expect(spy).toHaveBeenCalledTimes(2);
		expect(withComments.content).toContain("visible comment");
		expect(without.content).not.toContain("visible comment");
		// Note metadata reflects the toggle on the comments-off variant.
		expect(without.notes).toContain("Comments disabled");
	});

	it("rejects invalid issue:// URLs with a friendly message", async () => {
		const router = InternalUrlRouter.instance();
		// 4-or-more segments fall through to the catch-all "Invalid …" error.
		await expect(router.resolve("issue://owner/example/foo/bar")).rejects.toThrow(/Invalid issue:\/\/ URL/);
		// Non-numeric single segment fails the number check.
		await expect(router.resolve("issue://abc")).rejects.toThrow(/Invalid issue:\/\/ number/);
	});
});

describe("pr:// protocol handler", () => {
	it("resolves pr://owner/repo/<n> through the shared cache", async () => {
		const spy = mockPr(77);

		const router = InternalUrlRouter.instance();
		const first = await router.resolve("pr://owner/example/77");

		expect(first.contentType).toBe("text/markdown");
		expect(first.content).toContain("# Pull Request #77: PR #77");
		expect(first.immutable).toBe(true);
		expect(first.notes).toContain("Diff: pr://owner/example/77/diff");
		// First call hits gh twice (view JSON + review-comments page).
		expect(spy).toHaveBeenCalledTimes(2);

		const second = await router.resolve("pr://owner/example/77");
		expect(second.content).toBe(first.content);
		expect(second.notes?.[0]).toMatch(/^Cached:/);
		// Second call is a soft-TTL hit — no further gh invocations.
		expect(spy).toHaveBeenCalledTimes(2);
	});

	it("requests and renders formal reviews when comments are enabled", async () => {
		mockPr(78, args => prPayloadWithRequestedFields(args, 78, "pr body"));

		const router = InternalUrlRouter.instance();
		const resource = await router.resolve("pr://owner/example/78");

		expect(resource.content).toContain("## Reviews (1)");
		expect(resource.content).toContain("### @approver - 2026-04-01T12:00:00Z [APPROVED]");
		expect(resource.content).toContain("Approved from the formal review flow.");
	});

	it("rejects invalid pr:// URLs with a friendly message", async () => {
		const router = InternalUrlRouter.instance();
		await expect(router.resolve("pr://owner/example/foo/bar")).rejects.toThrow(/Invalid pr:\/\/ URL/);
		await expect(router.resolve("pr://owner/example/abc")).rejects.toThrow(/Invalid pr:\/\/ number/);
	});

	it.each(["pr://owner//77", "pr://owner/repo/77/diff//2", "pr://owner/../77/diff", "issue://owner/./repo/1"])(
		"rejects unsafe path segments in %s",
		async url => {
			await expect(InternalUrlRouter.instance().resolve(url)).rejects.toThrow(
				/Invalid (pr|issue):\/\/ URL: empty or unsafe path segment/,
			);
		},
	);

	it.each(["pr://owner/repo%2Fsub/123", "pr://ghe%2Fowner/repo/123", "pr://123/diff/2/3"])(
		"rejects %s instead of reading another repository",
		async url => {
			await expect(InternalUrlRouter.instance().resolve(url)).rejects.toThrow(/Invalid pr:\/\/ URL/);
		},
	);

	it.each(["ghe.example.com", "ghe"])("routes a host prefix to %s regardless of dots", async host => {
		const spy = mockPr(77);
		const resource = await InternalUrlRouter.instance().resolve(`pr://${host}/owner/example/77`);
		const viewArgs = spy.mock.calls[0][1];
		const apiArgs = spy.mock.calls[1][1];
		expect(viewArgs[viewArgs.indexOf("--repo") + 1]).toBe(`${host}/owner/example`);
		expect(apiArgs).toContain("/repos/owner/example/pulls/77/comments");
		expect(apiArgs[apiArgs.indexOf("--hostname") + 1]).toBe(host);
		expect(resource.notes).toContain(`Diff: pr://${host}/owner/example/77/diff`);
	});

	it("keeps the bare diff form out of the host-prefix branch", async () => {
		const spy = vi.spyOn(github, "text").mockResolvedValue(makePrDiff([{ name: "a.ts", adds: 1, dels: 0 }]));
		vi.spyOn(github, "json").mockResolvedValue({ baseRefOid: "base-a", headRefOid: "head-a" } as never);

		const router = InternalUrlRouter.instance();
		const resource = await router.resolve("pr://owner/example/77/diff/1");

		// `owner` is not a host here: the diff slice belongs to owner/example#77.
		const diffArgs = spy.mock.calls[0]?.[1] as string[];
		expect(diffArgs[diffArgs.indexOf("--repo") + 1]).toBe("owner/example");
		expect(resource.content).toContain("a.ts");
	});

	it("shares one cache row with the bare form while still pinning github.com", async () => {
		const spy = mockPr(79);

		const router = InternalUrlRouter.instance();
		const prefixed = await router.resolve("pr://github.com/owner/example/79");
		// An explicit host reaches `gh`, which would otherwise resolve a
		// host-less --repo against GH_HOST.
		const viewArgs = spy.mock.calls[0]?.[1] as string[];
		expect(viewArgs[viewArgs.indexOf("--repo") + 1]).toBe("github.com/owner/example");

		const bare = await router.resolve("pr://owner/example/79");
		// Both spellings key the same row, so the bare form is a cache hit.
		expect(spy).toHaveBeenCalledTimes(2);
		expect(prefixed.notes?.[0]).toBe("Fetched live");
		expect(bare.notes?.[0]).toMatch(/^Cached:/);
	});

	it("keeps github.com rows separate from the host GH_HOST names", async () => {
		const spy = mockPr(81);

		const saved = process.env.GH_HOST;
		process.env.GH_HOST = "ghe.example.com";
		try {
			const router = InternalUrlRouter.instance();
			await router.resolve("pr://owner/example/81");
			// The bare form above belongs to ghe.example.com, so github.com's #81
			// is a different pull request and must be fetched, not served from it.
			const explicit = await router.resolve("pr://github.com/owner/example/81");
			expect(explicit.notes?.[0]).toBe("Fetched live");
			expect(spy).toHaveBeenCalledTimes(4);
		} finally {
			if (saved === undefined) {
				delete process.env.GH_HOST;
			} else {
				process.env.GH_HOST = saved;
			}
		}
	});

	it("rejects a host-prefixed URL that names no repository", async () => {
		const router = InternalUrlRouter.instance();
		await expect(InternalUrlRouter.instance().resolve("pr://ghe.example.com/owner")).rejects.toThrow(
			/Invalid pr:\/\/ URL/,
		);
		await expect(router.resolve("issue://ghe.example.com")).rejects.toThrow(/Invalid issue:\/\/ URL/);
	});
});

describe("pr://.../diff family", () => {
	const diffText = makePrDiff([
		{ name: "src/one.ts", adds: 3, dels: 1 },
		{ name: "src/two.ts", adds: 2, dels: 0, mode: "added" },
	]);

	let currentRevision = { baseRefOid: "base-a", headRefOid: "head-a" };

	beforeEach(() => {
		currentRevision = { baseRefOid: "base-a", headRefOid: "head-a" };
		vi.spyOn(github, "json").mockImplementation(async () => ({ ...currentRevision }) as never);
	});

	it("pr://owner/repo/<n>/diff lists and serves full and per-file diffs from one cached fetch", async () => {
		const textSpy = vi.spyOn(github, "text").mockResolvedValue(diffText);

		const router = InternalUrlRouter.instance();
		const resource = await router.resolve("pr://owner/example/77/diff");

		expect(resource.contentType).toBe("text/markdown");
		expect(resource.content).toContain("# Pull Request Diff: owner/example#77 (2 files)");
		expect(resource.content).toContain("1. src/one.ts  +3 -1  [modified]");
		expect(resource.content).toContain("pr://owner/example/77/diff/1");
		expect(resource.content).toContain("2. src/two.ts  +2 -0  [added]");
		expect(resource.content).toContain("pr://owner/example/77/diff/2");
		expect(resource.notes?.[0]).toBe("Fetched live");

		const all = await router.resolve("pr://owner/example/77/diff/all");
		expect(all.contentType).toBe("text/plain");
		expect(all.content).toBe(diffText);

		const first = await router.resolve("pr://owner/example/77/diff/1");
		expect(first.contentType).toBe("text/plain");
		expect(resourceText(first).startsWith("diff --git a/src/one.ts b/src/one.ts")).toBe(true);
		expect(first.content).not.toContain("src/two.ts");
		expect(first.notes).toEqual(
			expect.arrayContaining(["Showing file 1/2: src/one.ts", "Read all: pr://owner/example/77/diff/all"]),
		);

		const second = await router.resolve("pr://owner/example/77/diff/2");
		expect(resourceText(second).startsWith("diff --git a/src/two.ts b/src/two.ts")).toBe(true);
		expect(second.content).not.toContain("src/one.ts");
		expect(textSpy).toHaveBeenCalledTimes(1);
	});

	it("pr://owner/repo/<n>/diff renders an empty-file body when the PR has no changes", async () => {
		vi.spyOn(github, "text").mockResolvedValue("");

		const router = InternalUrlRouter.instance();
		const resource = await router.resolve("pr://owner/example/77/diff");
		expect(resource.content).toContain("# Pull Request Diff: owner/example#77 (0 files)");
		expect(resource.content).toContain("_No file changes._");
	});

	it("refreshes the live PR diff for base or head changes without replacing the pinned patch", async () => {
		const oldDiff = makePrDiff([{ name: "src/old.ts", adds: 1, dels: 0 }]);
		const newDiff = makePrDiff([{ name: "src/new.ts", adds: 4, dels: 0 }]);
		const textSpy = vi.spyOn(github, "text").mockResolvedValue(oldDiff);
		const router = InternalUrlRouter.instance();

		const first = await router.resolve("pr://owner/example/77/diff/1");
		expect(first.content).toContain("src/old.ts");
		expect(textSpy).toHaveBeenCalledTimes(1);

		const authKey = resolveGithubCacheAuthKey();
		expect(authKey).toBeDefined();
		const stored = getCached("owner/example", "pr-diff", 77, false, authKey);
		expect(stored).not.toBeNull();
		const fetchedAt = stored!.fetchedAt;
		pinDiff(stored!.rendered, fetchedAt, authKey);
		currentRevision.baseRefOid = "base-b";
		textSpy.mockResolvedValue(diffText);
		expect((await router.resolve("pr://owner/example/77/diff/1")).content).toContain("src/one.ts");

		currentRevision.headRefOid = "head-b";
		textSpy.mockResolvedValue(newDiff);
		const live = await router.resolve("pr://owner/example/77/diff/1");
		expect(live.content).toContain("src/new.ts");
		expect(textSpy).toHaveBeenCalledTimes(3);

		const pinned = await router.resolve(`pr://owner/example/77/diff/1?at=${fetchedAt}`);
		expect(pinned.content).toContain("src/old.ts");
		expect(pinned.notes).toContain("Pinned snapshot");

		await expect(router.resolve("pr://owner/example/77/diff/1?at=1")).rejects.toThrow(/not available/);
		await expect(router.resolve("pr://owner/example/77/diff/1?at=nope")).rejects.toThrow(
			/Invalid pr:\/\/ diff snapshot/,
		);
		expect(textSpy).toHaveBeenCalledTimes(3);
	});

	it("rejects a pinned diff past the hard TTL and drops that generation", async () => {
		const oldDiff = makePrDiff([{ name: "src/old.ts", adds: 1, dels: 0 }]);
		const textSpy = vi.spyOn(github, "text").mockResolvedValue(oldDiff);
		const settings = Settings.isolated({
			"github.cache.softTtlSec": 60,
			"github.cache.hardTtlSec": 10,
		});
		const router = InternalUrlRouter.instance();
		const fetchedAt = Date.now();
		const authKey = resolveGithubCacheAuthKey();
		expect(authKey).toBeDefined();
		pinDiff(oldDiff, fetchedAt, authKey);

		vi.spyOn(Date, "now").mockReturnValue(fetchedAt + 60_000);
		await expect(router.resolve(`pr://owner/example/77/diff/1?at=${fetchedAt}`, { settings })).rejects.toThrow(
			/not available/,
		);
		expect(getCachedGeneration("owner/example", "pr-diff", 77, false, fetchedAt, authKey)).toBeNull();
		expect(textSpy).not.toHaveBeenCalled();
	});

	it("does not serve a pinned diff when the GitHub cache is disabled", async () => {
		const oldDiff = makePrDiff([{ name: "src/old.ts", adds: 1, dels: 0 }]);
		const textSpy = vi.spyOn(github, "text").mockResolvedValue(oldDiff);
		const router = InternalUrlRouter.instance();
		await router.resolve("pr://owner/example/77/diff/1");
		const authKey = resolveGithubCacheAuthKey();
		const stored = getCached("owner/example", "pr-diff", 77, false, authKey);
		expect(stored).not.toBeNull();
		pinDiff(stored!.rendered, stored!.fetchedAt, authKey);
		const settings = Settings.isolated({ "github.cache.enabled": false });

		await expect(
			router.resolve(`pr://owner/example/77/diff/1?at=${stored!.fetchedAt}`, { settings }),
		).rejects.toThrow(/not available/);
		expect(getCachedGeneration("owner/example", "pr-diff", 77, false, stored!.fetchedAt, authKey)?.rendered).toBe(
			oldDiff,
		);
		expect(textSpy).toHaveBeenCalledTimes(1);
	});

	it("rejects out-of-range and non-decimal diff indices with friendly errors", async () => {
		vi.spyOn(github, "text").mockResolvedValue(diffText);

		const router = InternalUrlRouter.instance();
		await expect(router.resolve("pr://owner/example/77/diff/9")).rejects.toThrow(/out of range/);
		await expect(router.resolve("pr://owner/example/77/diff/foo")).rejects.toThrow(/Invalid pr:\/\/ diff sub-path/);
	});
});

describe("issue://.../diff rejection", () => {
	it("issue://owner/example/9/diff rejects with 'Invalid issue:// URL'", async () => {
		const router = InternalUrlRouter.instance();
		await expect(router.resolve("issue://owner/example/9/diff")).rejects.toThrow(/Invalid issue:\/\/ URL/);
	});

	it("issue://<N>/diff short form rejects with the same 'no diff' error (not a repo lookup)", async () => {
		// Regression: previously fell through to the `host && parts.length === 1`
		// branch and was misparsed as a repo named `<N>/diff`, producing a
		// confusing GraphQL "Could not resolve to a Repository" error instead.
		const router = InternalUrlRouter.instance();
		await expect(router.resolve("issue://9/diff")).rejects.toThrow(/Issue views do not have a diff/);
		await expect(router.resolve("issue://9/diff/all")).rejects.toThrow(/Issue views do not have a diff/);
		await expect(router.resolve("issue://9/diff/3")).rejects.toThrow(/Issue views do not have a diff/);
	});
});

describe("issue:// / pr:// listing", () => {
	it("issue://owner/repo issues a live `gh issue list` and renders entries", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue([
			{
				number: 1,
				title: "Hello",
				state: "OPEN",
				author: { login: "alice" },
				labels: [{ name: "bug" }],
				createdAt: "2026-04-01T08:00:00Z",
				updatedAt: "2026-04-01T09:00:00Z",
				url: "https://github.com/owner/example/issues/1",
			},
		] as never);

		const router = InternalUrlRouter.instance();
		const resource = await router.resolve("issue://owner/example");

		expect(resource.contentType).toBe("text/markdown");
		expect(resource.content).toContain("# Issues in owner/example");
		expect(resource.content).toContain("#1");
		expect(resource.content).toContain("Hello");
		expect(resource.content).toContain("labels: bug");
		expect(resource.content).toContain("issue://owner/example/1");
		expect(resource.notes?.[0]).toContain("Live listing for owner/example");

		expect(spy).toHaveBeenCalledTimes(1);
		const args = spy.mock.calls[0]?.[1] as string[];
		expect(args[0]).toBe("issue");
		expect(args[1]).toBe("list");
		expect(args).toEqual(expect.arrayContaining(["--repo", "owner/example"]));
		expect(args).toEqual(expect.arrayContaining(["--state", "open"]));
		expect(requestedJsonFields(args).has("stateReason")).toBe(false);
	});

	it("pr://owner/repo passes state and limit query params through to gh", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue([] as never);

		const router = InternalUrlRouter.instance();
		const resource = await router.resolve("pr://owner/example?state=merged&limit=5&author=alice&label=bug");

		expect(resource.content).toContain("# Pull Requests in owner/example (merged, up to 5)");
		expect(resource.content).toContain("_No matches._");

		const args = spy.mock.calls[0]?.[1] as string[];
		expect(args).toEqual(expect.arrayContaining(["--state", "merged"]));
		expect(args).toEqual(expect.arrayContaining(["--limit", "6"]));
		expect(args).toEqual(expect.arrayContaining(["--author", "alice"]));
		expect(args).toEqual(expect.arrayContaining(["--label", "bug"]));
	});

	it("invalid state errors instead of silently falling back to 'open'", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue([] as never);

		const router = InternalUrlRouter.instance();
		await expect(router.resolve("issue://owner/example?state=banana")).rejects.toThrow(
			/Invalid issue:\/\/ list state 'banana'/,
		);
		await expect(router.resolve("pr://owner/example?limit=abc")).rejects.toThrow(/Invalid pr:\/\/ list limit 'abc'/);
		expect(spy).not.toHaveBeenCalled();
	});

	it("rejects page/offset instead of returning the first page again (regression #17536)", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue([] as never);

		const router = InternalUrlRouter.instance();
		await expect(router.resolve("pr://owner/example?limit=100&page=2")).rejects.toThrow(
			/Unsupported pr:\/\/ list parameter 'page'.*do not paginate/,
		);
		await expect(router.resolve("issue://owner/example?offset=100")).rejects.toThrow(
			/Unsupported issue:\/\/ list parameter 'offset'/,
		);
		expect(spy).not.toHaveBeenCalled();
	});

	it("says the list is truncated only when more matches exist than the limit", async () => {
		const item = (number: number) => ({
			number,
			title: `PR ${number}`,
			state: "OPEN",
			author: { login: "alice" },
			labels: [],
			createdAt: "2026-04-01T08:00:00Z",
			updatedAt: "2026-04-01T09:00:00Z",
			url: `https://github.com/owner/example/pull/${number}`,
		});
		const spy = vi.spyOn(github, "json").mockResolvedValueOnce([item(1), item(2), item(3)] as never);

		const router = InternalUrlRouter.instance();
		const truncated = await router.resolve("pr://owner/example?limit=2");
		expect(truncated.content).toContain("pr://owner/example/2");
		expect(truncated.content).not.toContain("pr://owner/example/3");
		expect(truncated.content).toContain("More than 2 matches; list truncated.");

		spy.mockResolvedValueOnce([item(1), item(2)] as never);
		const complete = await router.resolve("pr://owner/example?limit=2");
		expect(complete.content).toContain("pr://owner/example/2");
		expect(complete.content).not.toContain("truncated");
	});

	it("treats `diff` as a repository name in repo-scoped listing URLs", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue([] as never);

		const router = InternalUrlRouter.instance();
		await router.resolve("issue://owner/diff");
		await router.resolve("pr://owner/diff");

		const issueArgs = spy.mock.calls[0]?.[1] as string[];
		const prArgs = spy.mock.calls[1]?.[1] as string[];
		expect(issueArgs.slice(0, 2)).toEqual(["issue", "list"]);
		expect(prArgs.slice(0, 2)).toEqual(["pr", "list"]);
		expect(issueArgs).toEqual(expect.arrayContaining(["--repo", "owner/diff"]));
		expect(prArgs).toEqual(expect.arrayContaining(["--repo", "owner/diff"]));
	});

	it("issue:// (no repo, no session) surfaces a friendly resolution error", async () => {
		// resolveDefaultRepoMemoized calls `gh repo view`; intercept it.
		vi.spyOn(github, "text").mockRejectedValue(new Error("not a git repository"));
		const router = InternalUrlRouter.instance();
		await expect(router.resolve("issue://")).rejects.toThrow(/could not resolve a default repo/);
	});
});

describe("GitHub URLs without a repository", () => {
	it.each([
		["issue://", "# Issues in owner/example"],
		["issue://42?comments=0", "Issue from the child checkout"],
		["pr://77?comments=0", "Pull request from the child checkout"],
		["pr://77/diff", "Pull Request Diff: owner/example#77"],
	])("resolves %s in the session's active child checkout", async (url, expected) => {
		const repoDir = path.join(tempDir, "repo");
		vi.spyOn(github, "text").mockImplementation(async (cwd, args) => {
			if (args[0] === "repo" && cwd === repoDir) return "https://github.com/owner/example";
			if (args[0] === "pr" && args[1] === "diff" && args.includes("owner/example")) {
				return makePrDiff([{ name: "child.ts", adds: 1 }]);
			}
			throw new Error("not a git repository");
		});
		vi.spyOn(github, "json").mockImplementation(async (_cwd, args) => {
			if (!args.includes("owner/example")) throw new Error("not a git repository");
			if (args[1] === "list") return [] as never;
			if (args[0] === "issue") return issuePayload(42, "Issue from the child checkout") as never;
			return {
				...prPayload(77, "Pull request from the child checkout"),
				baseRefOid: "base-a",
				headRefOid: "head-a",
			} as never;
		});

		const result = await InternalUrlRouter.instance().resolve(url, { cwd: tempDir, activeRepoRoot: repoDir });
		expect(result.content).toContain(expected);
	});
});
