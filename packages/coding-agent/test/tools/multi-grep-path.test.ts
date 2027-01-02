import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import { resolveExplicitSearchPaths } from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { GrepTool } from "../../src/tools/grep";

const isWindows = process.platform === "win32";
const filesystem = new InternalUrlFilesystem({ context: {}, tier: "read" });

async function resolve(paths: string[], cwd: string, fanOutFileItems?: boolean) {
	const resolved = await resolveExplicitSearchPaths(paths, cwd, filesystem, undefined, fanOutFileItems);
	if (!resolved) throw new Error("expected resolveExplicitSearchPaths to resolve");
	return { ...resolved, targetBases: resolved.targets?.map(target => target.basePath).sort() };
}

async function grep(cwd: string, args: { pattern: string; path?: string }) {
	const tool = new GrepTool({
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
	});
	const result = await tool.execute("grep", args);
	return {
		text: result.content.flatMap(entry => (entry.type === "text" ? [entry.text] : [])).join("\n"),
		details: result.details as { fileCount?: number; matchCount?: number; files?: string[] } | undefined,
	};
}

let root: string;
beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-search-paths-"));
});
afterEach(async () => {
	await removeWithRetries(root);
});

describe.skipIf(isWindows)("search path resolution", () => {
	it("returns per-path targets when the common base collapses to filesystem root", async () => {
		// `/tmp` and `/usr` only share `/`: a shared-base scan would walk the entire filesystem.
		const resolved = await resolve(["/tmp", "/usr"], os.tmpdir());
		expect(resolved.basePath).toBe(path.parse(resolved.basePath).root);
		expect(resolved.targetBases).toEqual(["/tmp", "/usr"]);
	});

	it("fans out per-path targets instead of walking an unrequested shared ancestor", async () => {
		// `.` and a cousin-tree file only share a parent the caller never asked to search (the real-world case:
		// `.` + `~/.gitconfig` walks all of `$HOME` until the grep timeout).
		const repo = path.join(root, "repo");
		await Bun.write(path.join(repo, "src", "a.ts"), "alpha\n");
		const cousinFile = path.join(root, "homeish", ".gitconfig");
		await Bun.write(cousinFile, "[push]\n");
		expect((await resolve([".", cousinFile], repo)).targetBases).toEqual([repo, cousinFile].sort());
	});

	it("keeps a single walk when the common ancestor is a requested scope, however spelled, unless file fan-out is asked", async () => {
		// `ast_edit` applies rewrites once per target: a dir + nested-file input must stay one walk or overlapping
		// targets would double-apply rewrites to the nested file. #11584: a non-canonical absolute ancestor (trailing
		// separator or embedded `..`) must collapse too.
		const repo = path.join(root, "repo");
		await Bun.write(path.join(repo, "src", "a.ts"), "alpha\n");
		for (const ancestor of [".", `${repo}${path.sep}`, `${repo}${path.sep}src${path.sep}..`]) {
			const resolved = await resolve([ancestor, "src/a.ts"], repo);
			expect(resolved.targets).toBeUndefined();
			expect(resolved.basePath).toBe(repo);
		}
		expect((await resolve([".", "src/a.ts"], repo, true)).targetBases).toEqual(
			[repo, path.join(repo, "src", "a.ts")].sort(),
		);
	});
});

describe.skipIf(!isWindows)("resolveExplicitSearchPaths Windows casing", () => {
	it("collapses overlapping scopes whose drive letters differ in case", async () => {
		await Bun.write(path.join(root, "src", "a.ts"), "alpha\n");
		const drive = root[0]!;
		const otherCase = drive === drive.toLowerCase() ? drive.toUpperCase() : drive.toLowerCase();
		const resolved = await resolve([`${otherCase}${root.slice(1)}`, "src/a.ts"], root);
		expect(resolved.targets).toBeUndefined();
		expect(resolved.basePath.toLowerCase()).toBe(root.toLowerCase());
	});
});

describe.skipIf(isWindows)("grep path handling", () => {
	it("defaults to the workspace root when paths are omitted or an empty JSON array", async () => {
		// Omission must degrade to a workspace-root scan rather than fail schema validation.
		await Bun.write(path.join(root, "rooted.txt"), "default-needle here\n");
		const omitted = await grep(root, { pattern: "default-needle" });
		expect(omitted.text).toContain("default-needle here");
		expect(omitted.details?.fileCount).toBe(1);
		expect((await grep(root, { pattern: "default-needle", path: "[]" })).text).toContain("default-needle here");
	});

	it("returns matches from unrelated trees without rooting the scan at /", async () => {
		const dirA = await fs.mkdtemp(path.join("/tmp", "pi-search-multi-A-"));
		await fs.mkdir("/var/tmp", { recursive: true });
		const dirB = await fs.mkdtemp(path.join("/var/tmp", "pi-search-multi-B-"));
		try {
			await Bun.write(path.join(dirA, "alpha.txt"), "shared-needle alpha\n");
			await Bun.write(path.join(dirB, "beta.txt"), "shared-needle beta\n");
			const start = performance.now();
			const { text, details } = await grep(root, { pattern: "shared-needle", path: `${dirA}; ${dirB}` });
			expect(text).toContain("shared-needle alpha");
			expect(text).toContain("shared-needle beta");
			expect(details).toMatchObject({ fileCount: 2, matchCount: 2 });
			// A regression that re-roots the scan at `/` typically takes seconds.
			expect(performance.now() - start).toBeLessThan(5000);
		} finally {
			await Promise.all([removeWithRetries(dirA), removeWithRetries(dirB)]);
		}
	});

	it("reads an explicit walker-pruned .git/config target, and dedupes a file overlapping a directory", async () => {
		// The directory walker prunes `.git`, so the explicit file must be read as its own target.
		await Bun.write(path.join(root, ".git", "config"), "[push]\n\tfollowTags = true\n");
		await Bun.write(path.join(root, "readme.txt"), "no needle here\n");
		await Bun.write(path.join(root, "src", "a.ts"), "needle-dup\n");
		const git = await grep(root, { pattern: "followTags", path: ".; .git/config" });
		expect(git.text).toContain("followTags = true");
		expect(git.details).toMatchObject({ matchCount: 1, files: [".git/config"] });
		expect((await grep(root, { pattern: "needle-dup", path: ".; src/a.ts" })).details?.matchCount).toBe(1);
	});
});
