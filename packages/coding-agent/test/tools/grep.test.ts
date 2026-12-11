import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { TempDir } from "@oh-my-pi/pi-utils";

function runGit(cwd: string, ...args: string[]): string {
	const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	if (proc.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`);
	}
	return proc.stdout.toString("utf8").trim();
}

describe("GrepTool with rev", () => {
	let dir: TempDir;
	let repoDir: string;

	beforeEach(async () => {
		dir = TempDir.createSync("grep-rev-");
		repoDir = dir.join("repo");
		await fs.mkdir(repoDir, { recursive: true });
		runGit(repoDir, "init", "-b", "main");
		runGit(repoDir, "config", "user.name", "Test User");
		runGit(repoDir, "config", "user.email", "test@example.com");

		await Bun.write(path.join(repoDir, "README.md"), "# Main\n");
		runGit(repoDir, "add", "README.md");
		runGit(repoDir, "commit", "-m", "initial");

		runGit(repoDir, "checkout", "-b", "feat/unified-selector");
		await Bun.write(path.join(repoDir, "feature.ts"), "export const feature = 1;\nexport const needle = 2;\n");
		await Bun.write(path.join(repoDir, "binary.dat"), Buffer.from([0x00, 0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00]));
		runGit(repoDir, "add", ".");
		runGit(repoDir, "commit", "-m", "feature commit");

		runGit(repoDir, "checkout", "main");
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
		runGit(repoDir, "checkout", "feat/unified-selector");
		await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
		await Bun.write(path.join(repoDir, "src/sym_target.ts"), "export const symlinkHit = 99;\n");
		await fs.symlink("src", path.join(repoDir, "link_dir"));
		await fs.symlink("src/sym_target.ts", path.join(repoDir, "link_file.ts"));
		runGit(repoDir, "add", ".");
		runGit(repoDir, "commit", "-m", "add committed symlinks");
		runGit(repoDir, "checkout", "main");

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

	it("isolates rev approval cache keys from working-tree keys", () => {
		const tool = new GrepTool(makeSession());
		const wtKeys = tool.approvalCacheTargets({ pattern: "x", path: "." });
		const revKeys = tool.approvalCacheTargets({ pattern: "x", path: ".", rev: "feat/unified-selector" });
		expect(wtKeys).toBeDefined();
		expect(revKeys).toBeDefined();
		expect(revKeys).not.toEqual(wtKeys);
		expect(revKeys![0]).toStartWith("git-rev://feat%2Funified-selector/");
	});
});
