import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { buildDirectoryTree, buildWorkspaceTree } from "@oh-my-pi/pi-coding-agent/workspace-tree";
import { TempDir } from "@oh-my-pi/pi-utils";

const BASE = Date.now() - 60_000;
const pad = (i: number) => String(i).padStart(2, "0");

/**
 * Create `entries` under `cwd`: keys ending in `/` are directories; values are mtime offsets from BASE,
 * or `[offset, content]` (default content "x").
 */
async function seed(cwd: string, entries: Record<string, number | [number, string]>): Promise<void> {
	for (const [name, value] of Object.entries(entries)) {
		const [offset, content] = typeof value === "number" ? [value, "x"] : value;
		const full = path.join(cwd, name);
		if (name.endsWith("/")) await fs.mkdir(full, { recursive: true });
		else await Bun.write(full, content);
		const mtime = new Date(BASE + offset);
		await fs.utimes(full, mtime, mtime);
	}
}

const writeAll = (temp: TempDir, files: string[], content = "") =>
	Promise.all(files.map(file => Bun.write(temp.join(file), content)));

describe("buildWorkspaceTree", () => {
	afterEach(() => vi.restoreAllMocks());

	it("sorts files and directories together by modification time", async () => {
		using temp = TempDir.createSync("@workspace-tree-");
		await seed(temp.path(), { "newest.txt": 4_000, "old.txt": 2_000, "recent-dir/": 3_000, "stale-dir/": 0 });
		const { rendered } = await buildWorkspaceTree(temp.path());
		expect(rendered.match(/newest\.txt|recent-dir\/|old\.txt|stale-dir\//g)).toEqual([
			"newest.txt",
			"recent-dir/",
			"old.txt",
			"stale-dir/",
		]);
	});

	it("keeps the newest entries, a truncation marker, and the oldest entry per directory", async () => {
		using temp = TempDir.createSync("@workspace-tree-");
		await seed(
			temp.path(),
			Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`file-${pad(i)}.txt`, (13 - i) * 1_000])),
		);
		const tree = await buildWorkspaceTree(temp.path());
		expect(tree.truncated).toBe(true);
		expect(tree.rendered).not.toContain("file-11.txt");
		for (const kept of ["file-00.txt", "file-10.txt", "… 1 more", "file-12.txt"])
			expect(tree.rendered).toContain(kept);
		const lines = tree.rendered.split("\n");
		const at = (needle: string) => lines.findIndex(line => line.includes(needle));
		expect(at("… 1 more")).toBeLessThan(at("file-12.txt"));
	});

	it("enforces the depth cap and skips hidden, excluded, and gitignored paths", async () => {
		using temp = TempDir.createSync("@workspace-tree-");
		await Bun.write(temp.join(".gitignore"), "ignored.txt\nignored-dir/\na/b/ignored-nested.txt\n");
		await writeAll(temp, [
			"kept.txt",
			"ignored.txt",
			"ignored-dir/child.txt",
			"node_modules/pkg.js",
			".git/config",
			"a/b/c/d/deep.txt",
			"a/b/ignored-nested.txt",
		]);
		const { rendered } = await buildWorkspaceTree(temp.path());
		expect(rendered).toContain("kept.txt");
		expect(rendered).toContain("c/");
		for (const hidden of [
			"ignored.txt",
			"ignored-dir",
			"ignored-nested.txt",
			"node_modules",
			".git",
			"d/",
			"deep.txt",
		]) {
			expect(rendered).not.toContain(hidden);
		}
	});

	it("lists dependency, VCS, and build directories in explicit directory reads only", async () => {
		using temp = TempDir.createSync("@workspace-tree-");
		await writeAll(temp, ["package.json", "dist/esm/index.js", "node_modules/dep/index.js", ".git/HEAD"]);
		const listing = await buildDirectoryTree(temp.path(), { maxDepth: 2 });
		for (const entry of ["- package.json", "- dist/", "- esm/", "- node_modules/", "- dep/", "- .git/", "- HEAD"]) {
			expect(listing.rendered).toContain(entry);
		}
		const workspace = await buildWorkspaceTree(temp.path());
		expect(workspace.rendered).toContain("package.json");
		for (const pruned of ["dist", "node_modules", ".git"]) expect(workspace.rendered).not.toContain(pruned);
	});

	it("caps the rendered tree at the hard line limit", async () => {
		using temp = TempDir.createSync("@workspace-tree-");
		const entries: Record<string, number> = {};
		for (let d = 0; d < 12; d += 1) {
			for (let f = 0; f < 12; f += 1) entries[`dir-${pad(d)}/file-${pad(f)}.txt`] = f;
			entries[`dir-${pad(d)}/`] = d;
		}
		await seed(temp.path(), entries);
		const tree = await buildWorkspaceTree(temp.path());
		expect(tree.truncated).toBe(true);
		expect(tree.totalLines).toBeLessThanOrEqual(120);
		expect(tree.rendered.split("\n").length).toBeLessThanOrEqual(120);
		expect(tree.rendered).toContain("ln elided…]");
	});

	it("rejects native scan failures instead of returning an empty listing", async () => {
		using temp = TempDir.createSync("@workspace-tree-");
		await expect(buildDirectoryTree(temp.join("missing"))).rejects.toThrow(/missing|not found/i);
	});

	it("renders an unreadable directory's error as one bounded, control-free line", async () => {
		using temp = TempDir.createSync("@workspace-tree-");
		vi.spyOn(natives, "listWorkspace").mockResolvedValue({
			entries: [{ path: "blocked", fileType: natives.FileType.Dir, mtime: Date.now(), size: undefined }],
			agentsMdFiles: [],
			truncated: false,
			unreadableDirectories: [
				{ path: "blocked", message: `Permission\tdenied\nforged row\u001b[31m${"x".repeat(500)}` },
			],
		});
		const lines = (await buildDirectoryTree(temp.path())).rendered.split("\n");
		expect(lines).toHaveLength(2);
		expect(lines[1]).toContain("- blocked/ [unreadable: Permission");
		expect(lines[1]).toContain("denied forged row");
		expect(lines[1]).not.toMatch(/[\t\u001b]/);
		expect(lines[1]!.length).toBeLessThan(200);
	});

	it("can keep root entries uncapped while truncating child directories", async () => {
		using temp = TempDir.createSync("@workspace-tree-");
		const entries: Record<string, number> = { "child/": 30_000, ".DS_Store": 40_000 };
		for (let i = 0; i < 13; i += 1) {
			entries[`root-${pad(i)}.txt`] = i;
			entries[`child/child-${pad(i)}.txt`] = i;
		}
		await seed(temp.path(), entries);
		// Writing children bumps the directory mtime; restore it.
		await seed(temp.path(), { "child/": 30_000 });
		const tree = await buildDirectoryTree(temp.path(), { maxDepth: 2, perDirLimit: 12, rootLimit: null });
		expect(tree.truncated).toBe(true);
		for (const kept of ["root-11.txt", "root-12.txt", "child-11.txt", "child-00.txt", "… 1 more"]) {
			expect(tree.rendered).toContain(kept);
		}
		expect(tree.rendered).not.toContain(".DS_Store");
		expect(tree.rendered).not.toContain("child-01.txt");
	});

	it("returns AGENTS.md files at directory depths one through four", async () => {
		using temp = TempDir.createSync("@workspace-tree-");
		const dirs = ["", "one", "one/two", "one/two/three", "one/two/three/four", "one/two/three/four/five"];
		const files = dirs.map(dir => path.posix.join(dir, "AGENTS.md"));
		await writeAll(temp, files, "rules");
		expect((await buildWorkspaceTree(temp.path())).agentsMdFiles).toEqual(files.slice(1, -1));
	});

	it("surfaces gitignored AGENTS.md files but not AGENTS.md under ignored directories", async () => {
		using temp = TempDir.createSync("@workspace-tree-");
		await Bun.write(temp.join(".gitignore"), "src/AGENTS.md\nignored-dir/\nnode_modules/\n.git/\n.hidden/\n");
		const ignored = ["ignored-dir", "node_modules", ".git", ".hidden"];
		await writeAll(temp, ["src/AGENTS.md", "src/main.ts", ...ignored.map(dir => `${dir}/AGENTS.md`)], "rules");
		const tree = await buildWorkspaceTree(temp.path());
		for (const file of ["src/", "AGENTS.md", "main.ts"]) expect(tree.rendered).toContain(file);
		for (const dir of ignored) expect(tree.rendered).not.toContain(dir);
		expect(tree.agentsMdFiles).toEqual(["src/AGENTS.md"]);
	});

	it("keeps aligned metadata and absolute mtimes stable in the workspace prompt", async () => {
		using temp = TempDir.createSync("@workspace-tree-");
		// Fixed past mtime (2025-01-02 03:04 UTC) so the absolute render is deterministic.
		const fixed = Date.UTC(2025, 0, 2, 3, 4, 0) - BASE;
		await seed(temp.path(), { "short.txt": fixed, "much-longer-name.txt": [fixed, "ten bytes!"] });

		// Two builds of an unchanged tree must be byte-identical so the system-prompt prefix stays cacheable;
		// a relative "ago" age would drift with the wall clock.
		const first = await buildWorkspaceTree(temp.path());
		expect(first.rendered).toBe((await buildWorkspaceTree(temp.path())).rendered);
		const lines = first.rendered.split("\n");
		const shortLine = lines.find(line => line.includes("short.txt")) ?? "";
		const longLine = lines.find(line => line.includes("much-longer-name.txt")) ?? "";
		expect(shortLine).toMatch(/short\.txt\s+1B\s+2025-01-02 03:04$/u);
		expect(longLine).toMatch(/much-longer-name\.txt\s+10B\s+2025-01-02 03:04$/u);
		expect(shortLine.indexOf("1B")).toBe(longLine.indexOf("10B"));
		expect(shortLine.indexOf("2025-01-02 03:04")).toBe(longLine.indexOf("2025-01-02 03:04"));
		expect(first.rendered).not.toContain("ago");
	});

	it("keeps relative ages with compact directory metadata spacing", async () => {
		using temp = TempDir.createSync("@workspace-tree-");
		await seed(temp.path(), { "recent.txt": 60_000 - 5 * 60_000 });
		const tree = await buildDirectoryTree(temp.path(), { maxDepth: 1 });
		expect(tree.rendered).toMatch(/^\.\n  - recent\.txt 1B \d+[smhdw]+ ago$/u);
	});
});
