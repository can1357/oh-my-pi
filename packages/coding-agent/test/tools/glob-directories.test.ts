import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { GlobTool } from "@oh-my-pi/pi-coding-agent/tools/glob";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { parseFindPattern, resolveSearchBase } from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { glob } from "@oh-my-pi/pi-natives";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

let dir: string;
let session: ToolSession;

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map(entry => (entry.type === "text" ? (entry.text ?? "") : "")).join("\n");
}

async function globFiles(pattern: string, tool = new GlobTool(session)): Promise<string[] | undefined> {
	const result = await tool.execute("glob", { path: pattern, gitignore: false });
	return result.details?.files?.toSorted();
}

beforeEach(async () => {
	dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "search-tools-")));
	session = {
		cwd: dir,
		hasUI: false,
		settings: Settings.isolated({ "edit.mode": "hashline" }),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	};
	await Bun.write(path.join(dir, "beta.8a", "nested", "file.ts"), "export {};\n");
	await fs.mkdir(path.join(dir, "beta.8b"));
	await Bun.write(path.join(dir, "beta.8file"), "not a directory");
	await Bun.write(path.join(dir, "src", "alpha.ts"), "shared-needle alpha\n");
	await Bun.write(path.join(dir, "src", "beta.ts"), "shared-needle beta\n");
});

afterEach(async () => {
	await removeWithRetries(dir);
});

describe("directory-only glob patterns", () => {
	it("matches only directories for absolute, relative, Windows-separated, and multi-root globs", async () => {
		for (const pattern of [`${dir}/beta.8*/`, "./beta.8*/", ".\\beta.8*\\"]) {
			expect(await globFiles(pattern)).toEqual(["beta.8a/", "beta.8b/"]);
		}
		expect(await globFiles("./beta.8*/;./beta.8a/*/")).toEqual(["beta.8a/", "beta.8a/nested/", "beta.8b/"]);
		// Recursive directory patterns stay directory-only; no trailing slash matches files too.
		expect(await globFiles("**/")).toEqual(["beta.8a/", "beta.8a/nested/", "beta.8b/", "src/"]);
		expect(await globFiles("./beta.8*")).toEqual(["beta.8a/", "beta.8b/", "beta.8file"]);
	});

	it("normalizes home and drive patterns without changing slash-only or URL roots", () => {
		const directoryOnly = { globPattern: "beta.8*", hasGlob: true, directoryOnly: true };
		expect(parseFindPattern("~/beta.8*/")).toEqual({ basePath: "~", ...directoryOnly });
		expect(resolveSearchBase("~", dir)).toBe(os.homedir());
		expect(parseFindPattern("C:\\work\\beta.8*\\")).toEqual({ basePath: "C:/work", ...directoryOnly });
		for (const root of ["/", "local://"]) {
			expect(parseFindPattern(root)).toEqual({ basePath: root, globPattern: "**/*", hasGlob: false });
		}
	});

	it("matches URL directories", async () => {
		const artifacts = path.join(dir, "artifacts");
		await fs.mkdir(path.join(artifacts, "local", "beta.8a"), { recursive: true });
		await Bun.write(path.join(artifacts, "local", "beta.8file"), "not a directory");
		const urlSession = { ...session, getArtifactsDir: () => artifacts, getSessionId: () => "s" };
		expect(await globFiles("local://beta.8*/", new GlobTool(urlSession))).toEqual(["local://beta.8a/"]);
	});

	it("passes directory-only filtering to delegated glob operations", async () => {
		const filesystem = new InternalUrlFilesystem({ context: { cwd: dir }, tier: "read" }).shellFilesystem();
		const tool = new GlobTool(session, {
			operations: {
				exists: () => true,
				glob: async (pattern, cwd, { fileType, hidden, gitignore }) => {
					const query = { fileType, hidden, gitignore, filesystem, recursive: false };
					const result = await glob({ ...query, pattern, path: cwd });
					return result.matches.map(match => match.path);
				},
			},
		});
		expect(await globFiles("./beta.8*/", tool)).toEqual(["beta.8a/", "beta.8b/"]);
	});

	it("scopes a `pattern` argument under `path`", async () => {
		const params = { path: "src", pattern: "*alpha*;*beta*" };
		const result = await new GlobTool(session).execute("glob-pattern", params);
		expect(result.details?.files?.toSorted()).toEqual(["src/alpha.ts", "src/beta.ts"]);
	});
});

// Regression for grievances #208 (find) and #209 (search): a missing entry in a multi-path call is
// skipped with a notice instead of aborting the lookup (plain-path skips: grep-path-lists.test.ts).
describe("multi-path tools tolerate missing entries", () => {
	it("find skips a glob whose base is missing; search and find fail only when every path is missing", async () => {
		const find = new GlobTool(session, { rootPathAlias: true });
		const result = await find.execute("find", { path: "src/**/*.ts; tests/**/*.ts" });
		expect(text(result)).toContain("# src/");
		expect(text(result)).toContain("Skipped missing paths: tests/**/*.ts");
		expect(result.details).toMatchObject({ fileCount: 2, missingPaths: ["tests/**/*.ts"] });
		expect(result.details?.files?.toSorted()).toEqual(["src/alpha.ts", "src/beta.ts"]);

		await expect(find.execute("find", { path: "nope/**/*.ts; also-nope/**/*.ts" })).rejects.toThrow(
			"None of the 2 paths exist:\n- nope/**/*.ts\n- also-nope/**/*.ts",
		);
		await expect(
			new GrepTool(session).execute("grep", { pattern: "x", path: "does-not-exist/; also-missing/" }),
		).rejects.toThrow(/Path not found.*does-not-exist.*also-missing/s);
	});
});

describe("GrepTool", () => {
	const grep = async (args: { pattern: string; path: string; gitignore?: boolean }) =>
		text(await new GrepTool(session).execute("grep", args));

	it("notes when only gitignored files would have matched", async () => {
		await fs.mkdir(path.join(dir, ".git"));
		await Bun.write(path.join(dir, ".gitignore"), "plans/\n");
		await Bun.write(path.join(dir, "docs/index.md"), "nothing here\n");
		await Bun.write(path.join(dir, "docs/plans/fs-4006.md"), "FS-4006 persistence decision\n");

		expect(await grep({ pattern: "FS-4006", path: "docs" })).toBe(
			"No matches found\nGitignored files match (e.g. docs/plans/fs-4006.md); pass `gitignore: false` to search them.",
		);
		const unignored = await grep({ pattern: "FS-4006", path: "docs", gitignore: false });
		expect(unignored).toContain("FS-4006 persistence decision");
		expect(await grep({ pattern: "absent-everywhere", path: "docs" })).toBe("No matches found");
	});

	it("searches linked files and directories under a skill root, as read resolves them", async () => {
		const source = path.join(dir, "dotfiles", "coord");
		const baseDir = path.join(dir, "skills", "coord");
		await Bun.write(path.join(source, "SKILL.md"), "---\nname: coord\ndescription: coord\n---\n## lock-req\n");
		await Bun.write(path.join(source, "scripts", "start-worker"), "echo start-worker\n");
		await fs.mkdir(baseDir, { recursive: true });
		const filePath = path.join(baseDir, "SKILL.md");
		await fs.symlink(path.join(source, "SKILL.md"), filePath);
		await fs.symlink(path.join(source, "scripts"), path.join(baseDir, "scripts"), "dir");
		session = { ...session, skills: [{ name: "coord", description: "coord", filePath, baseDir, source: "user" }] };

		const text = await grep({ pattern: "lock-req|start-worker", path: "skill://coord" });
		expect(text).toContain("# skill://coord/SKILL.md\n*5|## lock-req");
		expect(text).toContain("# skill://coord/scripts/start-worker\n*1|echo start-worker");
	});

	it("searches a notebook's cell projection and anchors it like read does", async () => {
		const notebookPath = path.join(dir, "nb.ipynb");
		const notebook = { cells: [{ cell_type: "code", source: ["needle = 1\n"] }], nbformat: 4 };
		await Bun.write(notebookPath, JSON.stringify(notebook, null, 1));

		const text = await grep({ pattern: "needle", path: "nb.ipynb" });

		expect(text).toContain(`#${getEditStore(session).headHash(notebookPath)}`);
		expect(text).toContain("needle = 1");
		expect(text).not.toContain('"needle = 1\\n"');
	});

	// Same size between searches: a stale (mtime, size) memo would replay the old tag. With the mtime
	// pinned and the file aged past the racy-timestamp window, only the change time reveals the rewrite.
	it.each([
		["same-length content", false],
		["same-length content and a restored mtime on a settled file", true],
	])(
		"re-mints the tag when a file is rewritten with %s",
		async (_label, pinMtime) => {
			const filePath = path.join(dir, "a.txt");
			const pinned = new Date("2024-01-01T00:00:00Z");
			const rewrite = async (content: string) => {
				await Bun.write(filePath, content);
				if (pinMtime) await fs.utimes(filePath, pinned, pinned);
			};
			const tag = async () => /^#+ a\.txt#([0-9a-z]+)$/im.exec(await grep({ pattern: "needle", path: "." }))?.[1];
			await rewrite("needle one\nfiller\n");
			await Bun.write(path.join(dir, "b.txt"), "needle two\n");
			if (pinMtime) await Bun.sleep(2_100);

			const first = await tag();
			await rewrite("needle uno\nfiller\n");
			const second = await tag();

			expect(first).toBeDefined();
			expect(second).not.toBe(first);
			expect(getEditStore(session).headHash(filePath)).toBe(second!);
		},
		10_000,
	);
});
