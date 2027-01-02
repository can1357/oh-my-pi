import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import {
	GitProtocolHandler,
	InternalUrlRouter,
	listGitTags,
	parseInternalUrl,
	type ResolveContext,
} from "@oh-my-pi/pi-coding-agent/internal-urls";
import { getInternalUrlSuggestions } from "@oh-my-pi/pi-coding-agent/internal-urls/completion";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import { ShellFsFileType, ShellFsOp } from "@oh-my-pi/pi-natives";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

function git(cwd: string, ...args: string[]): string {
	const proc = Bun.spawnSync(["git", ...args], {
		cwd,
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test Author",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test Author",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	if (proc.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`);
	}
	return proc.stdout.toString("utf8").trim();
}

let tempDir: string;
let repoDir: string;
let nonGitDir: string;
let initialSha: string;
let mainSecondSha: string;
let featureSha: string;

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "git-protocol-"));
	repoDir = path.join(tempDir, "repo");
	nonGitDir = path.join(tempDir, "plain");
	await fs.mkdir(repoDir, { recursive: true });
	await fs.mkdir(nonGitDir, { recursive: true });

	git(repoDir, "init", "-b", "main");
	await Bun.write(path.join(repoDir, "README.md"), "# Demo\nhello\n");
	git(repoDir, "add", "README.md");
	git(repoDir, "commit", "-m", "Initial commit");
	initialSha = git(repoDir, "rev-parse", "HEAD");

	// Create lightweight, nested, and annotated tags.
	git(repoDir, "tag", "v0.1");
	git(repoDir, "tag", "v0.2");
	git(repoDir, "tag", "release/v1.0");
	git(repoDir, "tag", "-a", "v0.15", "-m", "Annotated v0.15");

	// Feature branch with a slash in its name.
	git(repoDir, "checkout", "-b", "feat/unified-selector");
	await Bun.write(path.join(repoDir, "feature.ts"), "export const feature = 1;\n");
	git(repoDir, "add", "feature.ts");
	git(repoDir, "commit", "-m", "Add unified selector");
	featureSha = git(repoDir, "rev-parse", "HEAD");

	// Return to main and add a commit so main and feat/unified-selector diverge.
	git(repoDir, "checkout", "main");
	await Bun.write(path.join(repoDir, "README.md"), "# Demo\nhello world\n");
	git(repoDir, "add", "README.md");
	git(repoDir, "commit", "-m", "Update README on main");
	mainSecondSha = git(repoDir, "rev-parse", "HEAD");

	// Point origin/HEAD at origin/main so defaultBranch() resolves "main".
	git(repoDir, "update-ref", "refs/remotes/origin/main", mainSecondSha);
	git(repoDir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
});

afterEach(async () => {
	vi.restoreAllMocks();
	InternalUrlRouter.resetForTests();
	await removeWithRetries(tempDir);
});

describe("listGitTags", () => {
	it("reads loose, nested, and packed tags with deduplication and version-friendly ordering", async () => {
		const repo = vcs.requireGit(repoDir);
		// Pack existing refs (creates packed-refs with comments and ^ peeled lines for annotated v0.15).
		git(repoDir, "pack-refs", "--all");
		// Mix fresh loose tags (including a numeric tie) with a loose override of a packed tag.
		git(repoDir, "tag", "v0.16");
		git(repoDir, "tag", "v0.02");
		await Bun.write(path.join(repo.info().commonDir, "refs", "tags", "v0.15"), `${initialSha}\n`);

		const tags = await listGitTags(repo);
		expect(tags).toEqual(["v0.16", "v0.15", "v0.2", "v0.02", "v0.1", "release/v1.0"]);
	});

	it("falls back to repo.tagsAt('HEAD') for reftable repositories", async () => {
		const fakeRepo = {
			info: () => ({
				repoRoot: repoDir,
				gitEntryPath: path.join(repoDir, ".git"),
				gitDir: path.join(repoDir, ".git"),
				commonDir: path.join(repoDir, ".git"),
				headPath: path.join(repoDir, ".git", "HEAD"),
				isReftable: true,
			}),
			tagsAt: async (rev: string) => (rev === "HEAD" ? ["v0.2", "v0.10"] : []),
		} as unknown as VcsGitRepo;

		const tags = await listGitTags(fakeRepo);
		expect(tags).toEqual(["v0.10", "v0.2"]);
	});
});

describe("GitProtocolHandler", () => {
	const handler = new GitProtocolHandler();
	const resolve = (url: string, cwd = repoDir) => InternalUrlRouter.instance().resolve(url, { cwd });

	it("shares a show repository and pending revision across concurrent reads in one context", async () => {
		const repo = vcs.requireGit(repoDir);
		const open = vi.spyOn(vcs, "git").mockReturnValue(repo);
		const ref = vi.spyOn(repo, "resolveRef");
		const readDir = vi.spyOn(repo, "readTreeDir");
		const context = { cwd: repoDir, skipDirectoryListing: true, snapshot: true };
		const root = parseInternalUrl("git://show/HEAD:");
		const file = parseInternalUrl("git://show/HEAD:README.md");
		const [directory, blob, entries] = await Promise.all([
			handler.resolve(root, context),
			handler.resolve(file, context),
			handler.readDirectory(root, context),
		]);
		expect(directory).toMatchObject({ isDirectory: true, content: "", size: 0 });
		expect(blob.content).toBe("# Demo\nhello world\n");
		expect(entries).toEqual([{ name: "README.md", fileType: ShellFsFileType.File }]);
		expect((await handler.resolve(file, context)).content).toBe(blob.content);
		expect(open).toHaveBeenCalledTimes(1);
		expect(ref).toHaveBeenCalledTimes(1);
		expect(readDir).toHaveBeenCalledTimes(1);
		const listing = await handler.resolve(root, { cwd: repoDir });
		expect(listing.content).toContain("README.md");
		expect(readDir).toHaveBeenCalledTimes(2);
		const liveDirectory = await handler.resolve(root, { cwd: repoDir, skipDirectoryListing: true });
		expect(liveDirectory).toMatchObject({ isDirectory: true, content: "", size: 0 });
		expect(readDir).toHaveBeenCalledTimes(2);
	});

	it("pins HEAD in a snapshot context and sees new commits in live or fresh contexts", async () => {
		const discover = vcs.git;
		// Route context-free discovery into this test's repository without changing process.cwd().
		const open = vi.spyOn(vcs, "git").mockImplementation(() => discover(repoDir));
		const context = { cwd: repoDir, snapshot: true };
		const liveContext = { cwd: repoDir };
		const file = parseInternalUrl("git://show/HEAD:README.md");
		const previous = "# Demo\nhello world\n";
		expect((await handler.resolve(file, context)).content).toBe(previous);
		expect((await handler.resolve(file, liveContext)).content).toBe(previous);
		expect((await handler.resolve(file)).content).toBe(previous);
		await Bun.write(path.join(repoDir, "README.md"), "new commit\n");
		git(repoDir, "add", "README.md");
		git(repoDir, "commit", "-m", "Advance HEAD");
		expect((await handler.resolve(file, context)).content).toBe(previous);
		expect((await handler.resolve(file, liveContext)).content).toBe("new commit\n");
		expect((await handler.resolve(file, { cwd: repoDir, snapshot: true })).content).toBe("new commit\n");
		expect((await handler.resolve(file)).content).toBe("new commit\n");
		expect(open).toHaveBeenCalledTimes(6);
		await handler.resolve(parseInternalUrl("git://status"), context);
		expect(open).toHaveBeenCalledTimes(7);
	});

	it("retries missing and aborted show revisions in the same context", async () => {
		const repo = vcs.requireGit(repoDir);
		const open = vi.spyOn(vcs, "git").mockReturnValueOnce(null).mockReturnValue(repo);
		const ref = vi
			.spyOn(repo, "resolveRef")
			.mockResolvedValueOnce(null)
			.mockRejectedValueOnce(new DOMException("Aborted", "AbortError"));
		const context: ResolveContext = { cwd: repoDir, snapshot: true };
		const file = parseInternalUrl("git://show/HEAD:README.md");
		await expect(handler.resolve(file, context)).rejects.toThrow("requires a git repository");
		await expect(handler.resolve(file, context)).rejects.toThrow("Git revision not found: HEAD");
		await expect(handler.resolve(file, context)).rejects.toThrow("Aborted");
		expect((await handler.resolve(file, context)).content).toBe("# Demo\nhello world\n");
		expect(open).toHaveBeenCalledTimes(2);
		expect(ref).toHaveBeenCalledTimes(3);
	});

	it("resolves git://diff routes: uncommitted, staged vs unstaged split, and branch since base", async () => {
		const clean = await resolve("git://diff");
		expect(clean.content).toContain("No changes.");

		git(repoDir, "checkout", "feat/unified-selector");
		const branch = await resolve("git://diff/main");
		// Only the branch's own change since the merge base, not main's later README edit.
		expect(branch.content).toContain("feature.ts");
		expect(branch.content).not.toContain("README.md");
		git(repoDir, "checkout", "main");

		await Bun.write(path.join(repoDir, "README.md"), "# Demo\nstaged edit\n");
		git(repoDir, "add", "README.md");
		await Bun.write(path.join(repoDir, "README.md"), "# Demo\nstaged edit\nunstaged edit\n");

		const all = await resolve("git://diff");
		expect(all.content).toContain("+staged edit");
		expect(all.content).toContain("+unstaged edit");

		const staged = await resolve("git://diff/staged");
		expect(staged.content).toContain("+staged edit");
		expect(staged.content).not.toContain("+unstaged edit");

		const unstaged = await resolve("git://diff/unstaged");
		expect(unstaged.content).toContain("+unstaged edit");
		expect(unstaged.content).not.toContain("+staged edit");
	});

	it("resolves bare git:// to HEAD, local branches, tags, and recent commits", async () => {
		const res = await resolve("git://");
		expect(res.contentType).toBe("text/markdown");
		expect(res.immutable).toBe(false);
		expect(res.content).toContain("`main`");
		expect(res.content).toContain("`feat/unified-selector`");
		expect(res.content).toContain("`v0.15`");
		expect(res.content).toContain("`release/v1.0`");
		expect(res.content).toContain("Update README on main");
		expect(res.content).toContain("Initial commit");
	});

	it("does not discover a child on read when the session has no active checkout", async () => {
		const router = InternalUrlRouter.instance();
		await expect(router.resolve("git://", { cwd: tempDir, settings: Settings.isolated() })).rejects.toThrow(
			`git:// requires a git repository (not found from '${tempDir}')`,
		);

		const overview = await router.resolve("git://", { cwd: tempDir, activeRepoRoot: repoDir });
		expect(overview.content).toContain("Update README on main");
	});

	it("keeps reading commits in the session's child checkout until the prompt is rebuilt", async () => {
		await using kit = new LeanSessionKit("pi-git-url-");
		const session = await kit.start({
			cwd: tempDir,
			toolNames: ["read"],
			restrictToolNames: true,
			rules: [],
		});
		git(nonGitDir, "init");
		const read = session.getToolByName("read")!;
		const patch = await read.execute("read-child-commit", { path: `git://commit/${featureSha}` });
		expect(patch.content.map(block => (block.type === "text" ? block.text : "")).join("\n")).toContain(
			"+export const feature = 1;",
		);
		await session.proposeHeadRefresh();
		await expect(read.execute("read-after-rebuild", { path: "git://branch/main" })).rejects.toThrow(
			"git:// requires a git repository",
		);
	});

	it("resolves git://commit/<sha> with metadata, stats, patch, and immutability for 40-char SHAs", async () => {
		const fullRes = await resolve(`git://commit/${featureSha}`);
		expect(fullRes.immutable).toBe(true);
		expect(fullRes.content).toContain(featureSha);
		expect(fullRes.content).toContain("Test Author <test@example.com>");
		expect(fullRes.content).toContain("Add unified selector");
		expect(fullRes.content).toContain("`feature.ts` (+1 -0)");
		expect(fullRes.content).toContain("+export const feature = 1;");

		const headRes = await resolve("git://commit/HEAD");
		expect(headRes.immutable).toBe(false);
		expect(headRes.content).toContain(mainSecondSha);
		expect(headRes.content).toContain("Update README on main");
	});

	it("resolves git://branch/<name> with slashed branch names, ahead/behind counts, and recent commits", async () => {
		const res = await resolve("git://branch/feat/unified-selector");
		expect(res.immutable).toBe(false);
		expect(res.content).toContain("# Branch `feat/unified-selector`");
		expect(res.content).toContain("Compared to `main`: 1 ahead, 1 behind");
		expect(res.content).toContain(featureSha);
		expect(res.content).toContain("Add unified selector");

		expect((await resolve("git://branch/feat%2Funified-selector")).content).toBe(res.content);

		const mainRes = await resolve("git://branch/main");
		expect(mainRes.content).toContain("Status: current HEAD branch");
		expect(mainRes.content).toContain("Update README on main");
	});

	it("resolves git://tag/<name> for annotated, lightweight, and nested tags", async () => {
		const annotated = await resolve("git://tag/v0.15");
		expect(annotated.immutable).toBe(false);
		expect(annotated.content).toContain("# Tag `v0.15`");
		expect(annotated.content).toContain(initialSha);
		expect(annotated.content).toContain("Initial commit");
		expect(annotated.content).toContain("`v0.15`");
		expect(annotated.content).toContain("`release/v1.0`");

		const nested = await resolve("git://tag/release/v1.0");
		expect(nested.content).toContain("# Tag `release/v1.0`");
		expect(nested.content).toContain(initialSha);
	});

	it("falls back to resolving unknown host as a general git revision", async () => {
		const byHead = await resolve("git://HEAD");
		expect(byHead.immutable).toBe(false);
		expect(byHead.content).toContain(mainSecondSha);

		const bySha = await resolve(`git://${initialSha}`);
		expect(bySha.immutable).toBe(true);
		expect(bySha.content).toContain("Initial commit");
	});

	it("reads files with selectors, directories, and images at a revision through git://show", async () => {
		git(repoDir, "checkout", "feat/unified-selector");
		await fs.mkdir(path.join(repoDir, "nested"));
		await Bun.write(path.join(repoDir, "nested/x#1.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
		git(repoDir, "add", "nested");
		git(repoDir, "commit", "-m", "Add image");
		git(repoDir, "checkout", "main");

		const session: ToolSession = {
			cwd: repoDir,
			hasUI: false,
			hasEditTool: true,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "edit.mode": "hashline", "images.noAutoResize": true }),
		};
		const read = new ReadTool(session);

		// feature.ts exists only on the branch; a revision has no edit path, so no hashline anchors.
		const lineResult = await read.execute("show-line", { path: "git://show/feat/unified-selector:feature.ts:1" });
		const line = lineResult.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(line).toContain("export const feature = 1;");
		expect(line).not.toMatch(/#[0-9A-Z]{4}/);

		const root = await resolve("git://show/feat/unified-selector:");
		expect(root.content).toContain("nested/");
		expect(root.content).toContain("feature.ts");

		const image = await read.execute("show-image", { path: "git://show/feat/unified-selector:nested/x%231.png" });
		expect(image.content.some(block => block.type === "image")).toBe(true);
	});

	describe("git show JSON selectors", () => {
		const fixture = '{"items":[1,2,3],"label":"paper receipt"}';
		const uri = "git://show/main:nested/data.json";
		let read: ReadTool;

		beforeEach(async () => {
			await Bun.write(path.join(repoDir, "nested/data.json"), fixture);
			git(repoDir, "add", "nested/data.json");
			git(repoDir, "commit", "-m", "Add JSON fixture");
			read = new ReadTool({
				cwd: repoDir,
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: Settings.isolated(),
			});
		});

		it.each([
			["q=keys", JSON.stringify(["items", "label"], null, 2)],
			["query=.label&raw=true", "paper receipt"],
		])("applies ?%s to the committed file under its URL identity", async (query, expected) => {
			const target = `${uri}?${query}`;
			const result = await read.execute("show-json", { path: target });
			expect(result.content).toEqual([{ type: "text", text: expected }]);
			expect(result.details?.meta?.source).toEqual({ type: "internal", value: target });
		});

		it("reports invalid git show JSON filters as jq errors", async () => {
			await expect(read.execute("show-invalid-filter", { path: `${uri}?q=%5B` })).rejects.toThrow(
				/Failed to execute JSON query:/,
			);
		});

		it("rejects a directory instead of running jq over its listing", async () => {
			await expect(read.execute("show-directory-query", { path: "git://show/main:nested?q=keys" })).rejects.toThrow(
				/not a directory/,
			);
		});

		it("reads a committed non-JSON text file whole when the URL carries a selector key", async () => {
			const result = await read.execute("show-text-query", { path: "git://show/main:README.md?raw=true" });
			expect(result.content).toEqual([{ type: "text", text: "# Demo\nhello world" }]);
		});

		it("lists a git show directory to the shell filesystem", async () => {
			await Bun.write(path.join(repoDir, "nested/sub/inner.txt"), "inner\n");
			git(repoDir, "add", "nested/sub/inner.txt");
			git(repoDir, "commit", "-m", "Add nested directory");
			const filesystem = new InternalUrlFilesystem({ context: { cwd: repoDir }, tier: "read" });
			const listing = await filesystem.handle({ op: ShellFsOp.ReadDir, path: "git://show/main:nested" });
			expect(listing.entries).toContainEqual({ name: "data.json", fileType: ShellFsFileType.File });
			expect(listing.entries).toContainEqual({ name: "sub", fileType: ShellFsFileType.Dir });
		});

		it("does not treat a query with unrelated keys as a JSON selector", async () => {
			const result = await read.execute("show-unrelated-query", { path: `${uri}?q=keys&download=1:raw` });
			expect(result.content).toContainEqual({ type: "text", text: fixture });
		});

		it("keeps a binary blob's image route when the URL carries a JSON selector", async () => {
			await Bun.write(path.join(repoDir, "nested/logo.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
			git(repoDir, "add", "nested/logo.png");
			git(repoDir, "commit", "-m", "Add binary fixture");
			const result = await read.execute("show-binary-query", { path: "git://show/main:nested/logo.png?raw=true" });
			expect(result.content.some(block => block.type === "image")).toBe(true);
		});

		it("retains git log's own limit query when read through the same tool", async () => {
			const result = await read.execute("log-limit", { path: "git://log/main?limit=1" });
			const text = result.content.find(block => block.type === "text")?.text;
			expect(text).toContain("Add JSON fixture");
			expect(text).not.toContain("Update README on main");
		});
	});

	it("rejects git://show with a missing revision, an option-like revision, or a path absent at the revision", async () => {
		await expect(resolve("git://show/:README.md")).rejects.toThrow("expected git://show/<rev>:<path>");
		await expect(resolve("git://show/nonexistent:README.md")).rejects.toThrow("Git revision not found: nonexistent");
		await expect(resolve("git://show/-flag:README.md")).rejects.toThrow("Invalid git revision: -flag");
		await expect(resolve("git://show/main:feature.ts")).rejects.toThrow(
			"Path not found at git revision main: feature.ts",
		);
	});

	it("returns clear errors for missing refs, missing targets, and non-git directories", async () => {
		await expect(resolve("git://commit/")).rejects.toThrow("expected git://commit/<rev>");
		await expect(resolve("git://branch/nonexistent")).rejects.toThrow("Git branch not found: nonexistent");
		await expect(resolve("git://tag/nonexistent")).rejects.toThrow("Git tag not found: nonexistent");
		await expect(resolve("git://", nonGitDir)).rejects.toThrow("requires a git repository");
	});

	it("completes branches, commits, and tags, filtering by query and returning [] outside git", async () => {
		const all = await handler.complete("", { cwd: repoDir });
		expect(all.map(c => c.value)).toEqual(
			expect.arrayContaining([
				"branch/feat/unified-selector",
				"branch/main",
				`commit/${mainSecondSha.slice(0, 7)}`,
				"tag/v0.15",
				"tag/release/v1.0",
			]),
		);

		const filtered = await handler.complete("unified", { cwd: repoDir });
		expect(filtered.map(c => c.value)).toEqual(["branch/feat/unified-selector"]);

		const outside = await handler.complete("", { cwd: nonGitDir });
		expect(outside).toEqual([]);
	});

	it("suggests branches from the selected checkout after a second child appears", async () => {
		git(nonGitDir, "init");
		const suggestions = await getInternalUrlSuggestions("git://branch/main", undefined, undefined, () => ({
			cwd: tempDir,
			activeRepoRoot: repoDir,
		}));
		expect(suggestions?.items.map(item => item.value)).toEqual(["git://branch/main"]);
	});

	it("renders inline patches for small edits on large files (>200 KiB)", async () => {
		const largeLines = Array.from(
			{ length: 4_000 },
			(_, i) => `line ${String(i).padStart(5, "0")} 0123456789abcdef0123456789abcdef`,
		);
		const bigPath = path.join(repoDir, "large.txt");
		await Bun.write(bigPath, `${largeLines.join("\n")}\n`);
		git(repoDir, "add", "large.txt");
		git(repoDir, "commit", "-m", "Add >200 KiB file");

		largeLines[2_000] = "line 02000 MODIFIED";
		await Bun.write(bigPath, `${largeLines.join("\n")}\n`);

		const diffRes = await resolve("git://diff");
		expect(diffRes.content).toContain("+line 02000 MODIFIED");
	});

	it("spills oversized diff and commit patches (>64 KiB) to local://<N>.log", async () => {
		await using kit = new LeanSessionKit("pi-git-spill-");
		const sessionManager = SessionManager.create(repoDir, kit.dir.join("sessions"));
		const session = await kit.start({
			cwd: repoDir,
			sessionManager,
			toolNames: ["read"],
			restrictToolNames: true,
			rules: [],
		});
		const readTool = session.getToolByName("read")!;

		const bigDiffLines = Array.from(
			{ length: 2_500 },
			(_, i) => `added line ${String(i).padStart(5, "0")} abcdef0123456789abcdef0123456789`,
		);
		await Bun.write(path.join(repoDir, "spill.txt"), `${bigDiffLines.join("\n")}\n`);
		git(repoDir, "add", "spill.txt");

		const diffResult = await readTool.execute("spill-diff", { path: "git://diff/staged" });
		const diffText = diffResult.content.map(b => (b.type === "text" ? b.text : "")).join("\n");
		const diffMatch = diffText.match(/local:\/\/(\d+)\.log/);
		expect(diffMatch).not.toBeNull();
		const diffLog = await readTool.execute("read-spill-diff", { path: `local://${diffMatch![1]}.log:1-20` });
		const diffLogText = diffLog.content.map(b => (b.type === "text" ? b.text : "")).join("\n");
		expect(diffLogText).toContain("diff --git a/spill.txt b/spill.txt");
		expect(diffLogText).toContain("+added line 00000");

		git(repoDir, "commit", "-m", "Add >120 KiB file");
		const commitSha = git(repoDir, "rev-parse", "HEAD");
		const commitResult = await readTool.execute("spill-commit", { path: `git://commit/${commitSha}` });
		const commitText = commitResult.content.map(b => (b.type === "text" ? b.text : "")).join("\n");
		const commitMatch = commitText.match(/local:\/\/(\d+)\.log/);
		expect(commitMatch).not.toBeNull();
		const commitLog = await readTool.execute("read-spill-commit", { path: `local://${commitMatch![1]}.log:-10` });
		const commitLogText = commitLog.content.map(b => (b.type === "text" ? b.text : "")).join("\n");
		expect(commitLogText).toContain("+added line 02499");
	});

	it("resolves git://status with buckets, ?untracked=no, ?path=, and upstream ahead/behind", async () => {
		git(repoDir, "config", "branch.main.remote", "origin");
		git(repoDir, "config", "branch.main.merge", "refs/heads/main");
		const clean = await resolve("git://status");
		expect(clean.content).toContain("Clean working tree.");
		expect(clean.content).toContain("Upstream: `origin/main` (0 ahead, 0 behind)");

		await Bun.write(path.join(repoDir, "README.md"), "# Demo\nstaged line\n");
		git(repoDir, "add", "README.md");
		await Bun.write(path.join(repoDir, "README.md"), "# Demo\nstaged line\nunstaged line\n");
		await Bun.write(path.join(repoDir, "notes.txt"), "untracked\n");

		const status = await resolve("git://status");
		expect(status.content).toContain("## Staged (1)");
		expect(status.content).toContain("## Unstaged (1)");
		expect(status.content).toContain("## Untracked (1)");
		expect(status.content).toContain("`notes.txt`");

		const noUntracked = await resolve("git://status?untracked=no");
		expect(noUntracked.content).not.toContain("## Untracked");

		const scoped = await resolve("git://status?path=notes.txt");
		expect(scoped.content).toContain("## Untracked (1)");
		expect(scoped.content).not.toContain("## Staged");
	});

	it("caps bare git:// overview branches at 20 while keeping HEAD visible", async () => {
		for (let i = 0; i < 25; i++) {
			git(repoDir, "branch", `b-${String(i).padStart(2, "0")}`);
		}
		git(repoDir, "checkout", "-b", "zzz-current");
		const overview = await resolve("git://");
		expect(overview.content).toContain("## Working Tree");
		expect(overview.content).toContain("`zzz-current` *(HEAD)*");
		expect(overview.content).toContain("… (+8 more)");
	});

	it("resolves git://log with ?limit=, range, merge-base range, ?path=, and ?grep=", async () => {
		await Bun.write(path.join(repoDir, "src-file.ts"), "export const x = 1;\n");
		git(repoDir, "add", "src-file.ts");
		git(repoDir, "commit", "-m", "Add src-file needle");

		const limited = await resolve("git://log?limit=1");
		expect(limited.content).toContain("Add src-file needle");
		expect(limited.content).not.toContain("Initial commit");

		const twoDot = await resolve("git://log/main..feat/unified-selector");
		expect(twoDot.content).toContain("Add unified selector");
		expect(twoDot.content).not.toContain("Update README on main");

		await expect(resolve("git://log/main...feat/unified-selector")).rejects.toThrow(
			"use 'git://log/main..feat/unified-selector' instead",
		);

		const byPath = await resolve("git://log?path=src-file.ts");
		expect(byPath.content).toContain("Add src-file needle");
		expect(byPath.content).not.toContain("Update README on main");

		const byGrep = await resolve("git://log?grep=NEEDLE");
		expect(byGrep.content).toContain("Add src-file needle");
		expect(byGrep.content).not.toContain("Update README on main");
	});

	it("resolves git://diff two-dot, three-dot, ?stat=1, ?path=, and commit ?stat=1/?path=", async () => {
		await Bun.write(path.join(repoDir, "other.txt"), "other\n");
		git(repoDir, "add", "other.txt");
		git(repoDir, "commit", "-m", "Add other and keep README");

		const twoDot = await resolve(`git://diff/${initialSha}..${mainSecondSha}`);
		expect(twoDot.immutable).toBe(true);
		expect(twoDot.content).toContain("README.md");
		expect(twoDot.content).toContain("+hello world");

		const threeDot = await resolve("git://diff/main...feat/unified-selector");
		expect(threeDot.immutable).toBe(false);
		expect(threeDot.content).toContain("feature.ts");
		expect(threeDot.content).not.toContain("README.md");

		const statOnly = await resolve(`git://diff/${initialSha}..${mainSecondSha}?stat=1`);
		expect(statOnly.content).toContain("`README.md` (+1 -1)");
		expect(statOnly.content).not.toContain("## Patch");

		const pathFiltered = await resolve(`git://diff/${initialSha}..HEAD?path=other.txt`);
		expect(pathFiltered.content).toContain("other.txt");
		expect(pathFiltered.content).not.toContain("README.md");

		const commitStatOnly = await resolve(`git://commit/${featureSha}?stat=1`);
		expect(commitStatOnly.content).toContain("`feature.ts` (+1 -0)");
		expect(commitStatOnly.content).not.toContain("## Patch");

		const commitMissPath = await resolve(`git://commit/${featureSha}?path=README.md`);
		expect(commitMissPath.content).toContain("No changes matching path filter");
		expect(commitMissPath.content).not.toContain("## Patch");
	});

	it("rejects git://tree/ and unknown commit revisions cleanly", async () => {
		await expect(resolve("git://tree/main/README.md")).rejects.toThrow(
			"git://tree/ is not supported. Use git://show/<rev>:<path> instead.",
		);
		await expect(resolve("git://main/nonexistent.ts")).rejects.toThrow(
			"Git commit 'main/nonexistent.ts' could not be resolved",
		);
	});

	it("rejects git://diff/nonexistent..HEAD instead of returning No changes", async () => {
		await expect(resolve("git://diff/nonexistent..HEAD")).rejects.toThrow(
			'git diff revision: couldn\'t parse revision, input="nonexistent"',
		);
	});

	it("diffs an unborn HEAD against the empty tree", async () => {
		const unbornDir = path.join(tempDir, "unborn");
		await fs.mkdir(unbornDir);
		git(unbornDir, "init", "-b", "main");
		await Bun.write(path.join(unbornDir, "first.txt"), "first line\n");
		git(unbornDir, "add", "first.txt");

		const res = await resolve("git://diff", unbornDir);
		expect(res.content).not.toContain("No changes.");
		expect(res.content).toContain("first.txt");
		expect(res.content).toContain("+first line");
	});

	it("reports a shallow-clone boundary commit as unavailable and not immutable", async () => {
		const shallowDir = path.join(tempDir, "shallow");
		git(tempDir, "clone", "--depth", "1", "--branch", "main", pathToFileURL(repoDir).href, shallowDir);

		const res = await resolve(`git://commit/${mainSecondSha}`, shallowDir);
		expect(res.content).toContain("[Stats unavailable: shallow clone boundary, parent commit not fetched.]");
		expect(res.content).toContain("[Patch unavailable: shallow clone boundary, parent commit not fetched.]");
		expect(res.immutable).toBe(false);
	});

	it("parses Unicode ellipsis in git://diff/main…feat as merge-base range", async () => {
		const res = await resolve("git://diff/main\u2026feat/unified-selector");
		expect(res.content).toContain("feature.ts");
		expect(res.content).not.toContain("README.md");
	});

	it("bounds oversized patches without session artifact allocator instead of inlining >64 KiB", async () => {
		const bigDiffLines = Array.from(
			{ length: 2_500 },
			(_, i) => `added line ${String(i).padStart(5, "0")} abcdef0123456789abcdef0123456789`,
		);
		await Bun.write(path.join(repoDir, "big-no-session.txt"), `${bigDiffLines.join("\n")}\n`);
		git(repoDir, "add", "big-no-session.txt");

		const diffRes = await resolve("git://diff/staged");
		expect(diffRes.content).toContain("[Patch exceeds 64 KiB; stats only. Append ?path=<path> to scope.]");
		expect(diffRes.content).not.toContain("```diff");
		expect(diffRes.notes).toEqual(["Patch omitted: larger than 64 KiB"]);
	});
});
