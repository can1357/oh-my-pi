import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { FileType, listWorkspace } from "../native";
import { useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();

it("keeps excluded-name files while pruning directories and finding ignored rules beyond tree depth", async () => {
	const root = tempDir("workspace-pruning-");
	await Bun.write(path.join(root, ".gitignore"), "**/AGENTS.md\nignored/\nignored.txt\n");
	await Bun.write(path.join(root, "ignored.txt"), "ignored");
	for (const directory of ["src", "src/a/b/c", "src/a/b/c/d", "build/nested", ".DS_Store/nested", "ignored/nested"]) {
		await Bun.write(path.join(root, directory, "AGENTS.md"), "rules");
	}
	await Bun.write(path.join(root, "dist"), "ordinary file");
	const result = await listWorkspace({ path: root, maxDepth: 1, hidden: true, collectAgentsMd: true });
	expect(result.entries.map(entry => entry.path)).toEqual([".gitignore", "dist", "src"]);
	expect(result).toMatchObject({ agentsMdFiles: ["src/AGENTS.md", "src/a/b/c/AGENTS.md"], truncated: false });
	// Gitignored rules files stay tree entries; other gitignored files do not.
	const deeper = await listWorkspace({
		path: root,
		maxDepth: 2,
		hidden: false,
		gitignore: true,
		collectAgentsMd: true,
	});
	expect(deeper.entries.map(entry => entry.path)).toEqual(["dist", "src", "src/AGENTS.md", "src/a"]);
	expect(await listWorkspace({ path: root, maxDepth: 0, collectAgentsMd: false })).toEqual({
		entries: [],
		agentsMdFiles: [],
		truncated: false,
		unreadableDirectories: [],
	});
});

it("caps directory rules lexically without counting duplicate discoveries as truncation", async () => {
	const root = tempDir("workspace-rules-cap-");
	const paths = Array.from({ length: 200 }, (_, index) => `${String(index).padStart(3, "0")}/AGENTS.md`);
	for (const relative of paths.toReversed()) await Bun.write(path.join(root, relative), "rules");
	const exact = await listWorkspace({ path: root, maxDepth: 2, collectAgentsMd: true });
	expect(exact.agentsMdFiles).toEqual(paths);
	expect(exact.entries.filter(entry => entry.path.endsWith("/AGENTS.md")).map(entry => entry.path)).toEqual(paths);
	expect(exact.truncated).toBe(false);
	// The walker keeps sub-millisecond mtimes while the direct classifier truncates to milliseconds.
	const firstMtime = exact.entries.find(entry => entry.path === paths[0])?.mtime ?? Number.NaN;
	expect(Math.abs(firstMtime - (await fs.stat(path.join(root, paths[0]!))).mtimeMs)).toBeLessThan(1);

	await Bun.write(path.join(root, "zzz/AGENTS.md"), "overflow");
	expect(await listWorkspace({ path: root, maxDepth: 0, collectAgentsMd: true })).toMatchObject({
		entries: [],
		agentsMdFiles: paths,
		truncated: true,
	});
});

it.skipIf(process.platform === "win32")("finds file symlink rules without traversing directory symlinks", async () => {
	const root = tempDir("workspace-symlinks-");
	await Bun.write(path.join(root, "source/rules.txt"), "rules");
	await fs.symlink("rules.txt", path.join(root, "source/AGENTS.md"));
	await fs.symlink("source", path.join(root, "linked"));
	const result = await listWorkspace({ path: root, maxDepth: 3, collectAgentsMd: true });
	expect(result.entries.map(entry => entry.path)).toEqual([
		"linked",
		"source",
		"source/AGENTS.md",
		"source/rules.txt",
	]);
	expect(result.agentsMdFiles).toEqual(["source/AGENTS.md"]);
	expect(result.entries.find(entry => entry.path === "source/AGENTS.md")?.fileType).toBe(FileType.Symlink);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"rejects an unreadable root at depth zero when reporting directory errors",
	async () => {
		const root = tempDir("workspace-denied-root-");
		await Bun.write(path.join(root, "present.txt"), "present");
		await fs.chmod(root, 0o000);
		try {
			await expect(listWorkspace({ path: root, maxDepth: 0, reportDirectoryErrors: true })).rejects.toThrow(
				/permission denied|os error 13/i,
			);
		} finally {
			await fs.chmod(root, 0o755);
		}
	},
);
