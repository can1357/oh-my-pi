import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { GitProtocolHandler, InternalUrlRouter, listGitTags } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { getInternalUrlSuggestions } from "@oh-my-pi/pi-coding-agent/internal-urls/completion";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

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
		await session.refreshBaseSystemPrompt();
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
		expect(diffRes.content).not.toContain("exceeds 256 KiB");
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
});
