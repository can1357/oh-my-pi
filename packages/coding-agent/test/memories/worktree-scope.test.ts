import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildMemoryToolDeveloperInstructions, saveLearnedLesson } from "@oh-my-pi/pi-coding-agent/memories";
import {
	closeMemoryDb,
	enqueueGlobalWatermark,
	listStage1OutputsForGlobal,
	normalizeScopeCwd,
	openMemoryDb,
	upsertThreads,
} from "@oh-my-pi/pi-coding-agent/memories/storage";
import { TempDir } from "@oh-my-pi/pi-utils";

/** The git directory of a repository (`<checkout>/.git`, or a bare repository itself), as far as discovery looks. */
function initRepository(gitDir: string): void {
	fs.mkdirSync(gitDir, { recursive: true });
	fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
}

/** What `git worktree add` leaves behind: the worktree's `.git` pointer and its admin directory under the common dir. */
function linkWorktree(commonDir: string, worktree: string): void {
	const adminDir = path.join(commonDir, "worktrees", path.basename(worktree));
	fs.mkdirSync(adminDir, { recursive: true });
	fs.mkdirSync(worktree, { recursive: true });
	fs.writeFileSync(path.join(adminDir, "HEAD"), "ref: refs/heads/feature\n");
	fs.writeFileSync(path.join(adminDir, "commondir"), "../..\n");
	fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${adminDir}\n`);
}

describe("local memory is scoped to the repository, not the checkout", () => {
	const web = path.join("packages", "web");
	let temp: TempDir;
	let root: string;
	let main: string;
	let worktree: string;

	beforeEach(() => {
		temp = TempDir.createSync("omp-memory-worktree-scope-");
		root = fs.realpathSync.native(temp.path());
		main = path.join(root, "projects", "app");
		worktree = path.join(root, "worktrees", "feature-x");
		initRepository(path.join(main, ".git"));
		linkWorktree(path.join(main, ".git"), worktree);
		for (const checkout of [main, worktree]) fs.mkdirSync(path.join(checkout, web), { recursive: true });
	});

	afterEach(() => {
		temp.removeSync();
	});

	it("maps a linked worktree and every folder in it onto the primary checkout", () => {
		expect(normalizeScopeCwd(worktree)).toBe(main);
		expect(normalizeScopeCwd(path.join(worktree, web))).toBe(path.join(main, web));
	});

	it("keeps a cwd that is not inside a linked worktree as it is", () => {
		const moduleDir = path.join(main, ".git", "modules", "lib");
		const submodule = path.join(main, "vendor", "lib");
		initRepository(moduleDir);
		fs.mkdirSync(submodule, { recursive: true });
		fs.writeFileSync(path.join(submodule, ".git"), `gitdir: ${moduleDir}\n`);
		const unrelated = path.join(root, "notes");
		fs.mkdirSync(unrelated);
		fs.rmSync(worktree, { recursive: true });
		// A host may hand over its cwd with a trailing separator: a plain checkout keeps the key it always had.
		const trailing = `${main}${path.sep}`;
		// A folder reached through a link has no position in the checkout, so it must not collapse onto its root.
		const link = path.join(root, "web-link");
		fs.symlinkSync(path.join(main, web), link, "junction");

		for (const cwd of [trailing, path.join(main, web), link, submodule, unrelated, worktree]) {
			expect(normalizeScopeCwd(cwd)).toBe(cwd);
		}
	});

	it("maps the worktrees of a bare repository onto the repository, and a jj workspace onto the default one", () => {
		const bare = path.join(root, "app.git");
		initRepository(bare);
		const [first, second] = [path.join(root, "bare-first"), path.join(root, "bare-second")];
		linkWorktree(bare, first);
		linkWorktree(bare, second);
		expect(normalizeScopeCwd(first)).toBe(bare);
		expect(normalizeScopeCwd(path.join(second, "src"))).toBe(path.join(bare, "src"));

		const primary = path.join(root, "jj", "default");
		const secondary = path.join(root, "jj", "feature");
		fs.mkdirSync(path.join(primary, ".jj", "repo"), { recursive: true });
		fs.mkdirSync(path.join(secondary, ".jj"), { recursive: true });
		fs.writeFileSync(
			path.join(secondary, ".jj", "repo"),
			path.relative(path.join(secondary, ".jj"), path.join(primary, ".jj", "repo")),
		);
		expect(normalizeScopeCwd(secondary)).toBe(primary);
	});

	it("reads in one checkout what a session in the other learned", async () => {
		const agentDir = temp.join("agent");
		const settings = Settings.isolated({ "memory.backend": "local" });
		await saveLearnedLesson(agentDir, worktree, { content: "Run the suite with bun test" });

		expect(await buildMemoryToolDeveloperInstructions(agentDir, main, settings)).toContain(
			"Run the suite with bun test",
		);
	});

	it("feeds the sessions of every checkout into one consolidation", () => {
		const db = openMemoryDb(":memory:");
		try {
			upsertThreads(db, [
				{ id: "in-main", updatedAt: 1000, rolloutPath: "/main.jsonl", cwd: main, sourceKind: "cli" },
				{ id: "in-worktree", updatedAt: 1001, rolloutPath: "/worktree.jsonl", cwd: worktree, sourceKind: "cli" },
				// A session file without a header cwd is still recorded, under no project.
				{ id: "headerless", updatedAt: 1002, rolloutPath: "/headerless.jsonl", cwd: "", sourceKind: "cli" },
			]);
			db.run("INSERT INTO stage1_outputs VALUES ('in-main', 1000, 'main memory', 'main summary', null, 999)");
			db.run(
				"INSERT INTO stage1_outputs VALUES ('in-worktree', 1001, 'worktree memory', 'worktree summary', null, 999)",
			);
			db.run("INSERT INTO stage1_outputs VALUES ('headerless', 1002, 'other memory', 'other summary', null, 999)");

			for (const cwd of [main, worktree]) {
				expect(listStage1OutputsForGlobal(db, 100, cwd).map(output => output.rawMemory)).toEqual([
					"worktree memory",
					"main memory",
				]);
				enqueueGlobalWatermark(db, 1001, cwd, { forceDirtyWhenNotAdvanced: true });
			}
			expect(db.query("SELECT job_key FROM jobs WHERE kind = 'memory_consolidate_global'").all()).toEqual([
				{ job_key: `global:${main}` },
			]);
		} finally {
			closeMemoryDb(db);
		}
	});
});
