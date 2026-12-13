import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { approvalGrantKey, getApprovalGrants } from "@oh-my-pi/pi-coding-agent/tools/approval-cache";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createGitRevFixture, type GitRevFixture } from "../helpers/git-rev";

describe("GrepTool with rev", () => {
	let dir: TempDir;
	let repoDir: string;
	let fixture: GitRevFixture;

	beforeEach(async () => {
		dir = TempDir.createSync("grep-rev-");
		repoDir = dir.join("repo");
		fixture = await createGitRevFixture(repoDir, { "README.md": "# Main\n" });
		await fixture.checkoutNewBranch("feat/unified-selector");
		await fixture.commit({
			files: {
				"feature.ts": "export const feature = 1;\nexport const needle = 2;\n",
				"binary.dat": Buffer.from([0x00, 0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00]),
			},
			message: "feature commit",
		});
		await fixture.checkout("main");
	});

	afterEach(() => {
		dir.removeSync();
	});

	function makeSession(cwd = repoDir): ToolSession {
		return {
			cwd,
			hasUI: false,
			hasEditTool: true,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "edit.mode": "hashline" }),
		};
	}

	it("searches another branch without hashlines or EditStore writes and skips binary blobs", async () => {
		const session = makeSession();
		const tool = new GrepTool(session);

		const res = await tool.execute("grep-rev", {
			pattern: "needle|feature",
			rev: "feat/unified-selector",
		});
		const text = res.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(text).toContain("feature.ts");
		expect(text).toContain("export const feature = 1;");
		expect(text).not.toMatch(/#[0-9A-Z]{4}/);
		expect(text).toContain("Binary files also match");
		expect(res.details?.rev).toBe("feat/unified-selector");
		expect(getEditStore(session).headHash(path.join(repoDir, "feature.ts"))).toBeNull();
	});

	it("rejects invalid revisions and URL paths when rev is set", async () => {
		const tool = new GrepTool(makeSession());
		await expect(tool.execute("grep-bad-rev", { pattern: "x", rev: "nonexistent-branch" })).rejects.toThrow(
			"Git revision not found: nonexistent-branch",
		);
		await expect(
			tool.execute("grep-url-rev", { pattern: "x", path: "local://notes.md", rev: "feat/unified-selector" }),
		).rejects.toThrow("Cannot combine `rev` with internal URL");
	});

	it("searches committed symlink directories and files at rev", async () => {
		await fixture.checkout("feat/unified-selector");
		await fixture.commit({
			files: { "src/sym_target.ts": "export const symlinkHit = 99;\n" },
			symlinks: {
				link_dir: "src",
				"link_file.ts": "src/sym_target.ts",
			},
			message: "add committed symlinks",
		});
		await fixture.checkout("main");

		const tool = new GrepTool(makeSession());
		const dirRes = await tool.execute("grep-rev-symlink-dir", {
			pattern: "symlinkHit",
			path: "link_dir",
			rev: "feat/unified-selector",
		});
		const dirText = dirRes.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(dirText).toContain("sym_target.ts");
		expect(dirText).toContain("export const symlinkHit = 99;");

		const fileRes = await tool.execute("grep-rev-symlink-file", {
			pattern: "symlinkHit",
			path: "link_file.ts",
			rev: "feat/unified-selector",
		});
		const fileText = fileRes.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(fileText).toContain("export const symlinkHit = 99;");
	});

	it("filters line-range selectors at rev and preserves literal colon-named entries", async () => {
		await fixture.checkout("feat/unified-selector");
		const notesBlob = await fixture.repo.writeBlob(Buffer.from("first line\nsecond line\n"));
		const literalBlob = await fixture.repo.writeBlob(Buffer.from("literal colon hit\n"));
		const featureBlob = await fixture.repo.writeBlob(
			Buffer.from("export const feature = 1;\nexport const needle = 2;\n"),
		);
		const tree = await fixture.repo.buildTree([
			{ mode: 0o100644, name: "feature.ts", oid: featureBlob },
			{ mode: 0o100644, name: "notes", oid: notesBlob },
			{ mode: 0o100644, name: "notes:1", oid: literalBlob },
		]);
		const commit = await fixture.repo.commitTree(tree, [], "selectors and literal colon");
		await fixture.checkout("main");

		const tool = new GrepTool(makeSession());
		const ranged = await tool.execute("grep-rev-range", {
			pattern: "feature|needle",
			path: "feature.ts:2-2",
			rev: commit,
		});
		const rangedText = ranged.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(rangedText).toContain("export const needle = 2;");
		expect(rangedText).not.toContain("export const feature = 1;");

		const literal = await tool.execute("grep-rev-literal-colon", {
			pattern: "hit|first",
			path: "notes:1",
			rev: commit,
		});
		const literalText = literal.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(literalText).toContain("literal colon hit");
		expect(literalText).not.toContain("first line");

		await expect(
			tool.execute("grep-rev-glob-range", { pattern: "x", path: "*.ts:1-2", rev: commit }),
		).rejects.toThrow("Line-range selector requires a single file, not a glob");
		await expect(
			tool.execute("grep-rev-raw-sel", { pattern: "x", path: "feature.ts:raw", rev: commit }),
		).rejects.toThrow("only line-range selectors");
		await expect(
			tool.execute("grep-rev-escape-sel", { pattern: "x", path: "../../outside.ts:1-2", rev: commit }),
		).rejects.toThrow("Path escapes repository root");
	});

	it("applies !glob exclusions and ancestor .gitignore rules in historical subdirectory searches", async () => {
		await fixture.checkout("feat/unified-selector");
		await fixture.commit({
			files: {
				"src/keep.ts": "export const histHit = 1;\n",
				"src/skip.log": "histHit in log\n",
				"src/ignored.tmp": "histHit in ignored tmp\n",
			},
			message: "add subdirectory files",
		});
		await fixture.commit({
			files: { ".gitignore": "*.tmp\n" },
			message: "ignore tmp at repo root",
		});
		await fixture.checkout("main");

		const tool = new GrepTool(makeSession());
		const res = await tool.execute("grep-rev-subdir-exclusions", {
			pattern: "histHit",
			path: "src;!*.log",
			rev: "feat/unified-selector",
		});
		const text = res.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(text).toContain("keep.ts");
		expect(text).not.toContain("skip.log");
		expect(text).not.toContain("ignored.tmp");
	});

	it("isolates rev approval keys, includes cwd fallback for ! exclusions, and enforces restrictedFolders through historical symlinks", async () => {
		await fixture.checkout("feat/unified-selector");
		await fixture.commit({
			files: {
				"private/secret.ts": "export const secret = 42;\n",
				"a.txt": "historical a\n",
				"b.txt": "historical b\n",
			},
			symlinks: {
				"public/link": "../private",
			},
			message: "restricted symlink and distinct files",
		});
		await fixture.checkout("main");
		// Worktree has a literal `!notes.txt` (absent in feat) and a symlink `a.txt -> b.txt`.
		await Bun.write(path.join(repoDir, "!notes.txt"), "worktree literal\n");
		await Bun.write(path.join(repoDir, "b.txt"), "worktree b\n");
		await fs.symlink("b.txt", path.join(repoDir, "a.txt"));

		const tool = new GrepTool(makeSession());
		const wtKeys = tool.approvalCacheTargets({ pattern: "x", path: "." });
		const revKeys = tool.approvalCacheTargets({ pattern: "x", path: ".", rev: "feat/unified-selector" });
		expect(wtKeys).toBeDefined();
		expect(revKeys).toBeDefined();
		expect(revKeys).not.toEqual(wtKeys);
		expect(revKeys![0]).toStartWith("git-rev://feat%2Funified-selector/");

		// Worktree literal `!notes.txt` is absent at `rev`, so `rev` approval keys include the cwd fallback.
		const exclKeys = tool.approvalCacheTargets({
			pattern: "x",
			path: "!notes.txt",
			rev: "feat/unified-selector",
		});
		expect(exclKeys).toEqual(revKeys);

		// Worktree symlink `a.txt -> b.txt` must not alias distinct historical files at `rev`.
		const grants = getApprovalGrants(dir.join("agent"), "s-rev");
		for (const key of tool.approvalCacheTargets({ pattern: "x", path: "b.txt", rev: "feat/unified-selector" }) ??
			[]) {
			grants.record(approvalGrantKey("read", key), "read", "session");
		}
		expect(
			resolveApproval(
				tool,
				{ pattern: "x", path: "a.txt", rev: "feat/unified-selector" },
				"always-ask-cached",
				{},
				grants,
			).policy,
		).toBe("prompt");

		// Committed historical symlink `public/link -> ../private` must trigger restrictedFolders even in yolo mode.
		const restricted = resolveApproval(
			tool,
			{ pattern: "secret", path: "public/link", rev: "feat/unified-selector" },
			"yolo",
			{},
			undefined,
			{ restrictedFolders: ["private"], cwd: repoDir },
		);
		expect(restricted.policy).toBe("prompt");
		expect(restricted.source).toBe("restriction");
	});
});
