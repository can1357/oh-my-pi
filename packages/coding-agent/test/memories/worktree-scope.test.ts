import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildMemoryToolDeveloperInstructions,
	getMemoryRoot,
	saveLearnedLesson,
} from "@oh-my-pi/pi-coding-agent/memories";
import {
	claimStage1Jobs,
	clearMemoryData,
	closeMemoryDb,
	enqueueGlobalWatermark,
	listPendingLessonMigrations,
	listStage1OutputsForGlobal,
	markGlobalPhase2Failed,
	markGlobalPhase2Succeeded,
	markStage1SucceededWithOutput,
	normalizeScopeCwd,
	openMemoryDb,
	rekeyStoredThreads,
	tryClaimGlobalPhase2Job,
	upsertThreads,
} from "@oh-my-pi/pi-coding-agent/memories/storage";
import * as nativePath from "@oh-my-pi/pi-natives/path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { isSqliteBusyError, standardizeProjectPath, TempDir } from "@oh-my-pi/pi-utils";
import { expectedScopeKey } from "../helpers/memory-scope";
import { initBareRepository, initRepository, linkWorktree } from "../helpers/worktree-layout";

const learnedLessonWorker = path.join(import.meta.dir, "..", "fixtures", "learned-lesson-worker.ts");

/**
 * The scope of `cwd`, which has to be its own scope: thread rows and job keys are normalized again wherever they are
 * read back, so a key that moved on the second pass would split one project's phases over two keys.
 */
function scopeOf(cwd: string): string {
	const scope = normalizeScopeCwd(cwd);
	expect(normalizeScopeCwd(scope)).toBe(scope);
	return scope;
}

const claimKind = (db: Database, cwd: string, nowSec: number) =>
	tryClaimGlobalPhase2Job(db, { workerId: "test", leaseSeconds: 60, nowSec, cwd }).kind;

/**
 * Run `hook` once, right after the lookup of a thread's previous scope (or of its output) returns inside `upsertThreads`
 * or `rekeyStoredThreads`: the moment a session on another connection could commit between that read and the write that
 * follows it.
 */
function afterScopeLookup(db: Database, hook: () => void): void {
	const prepare = db.prepare.bind(db);
	let armed = true;
	Object.defineProperty(db, "prepare", {
		value: (sql: string) => {
			const statement = prepare(sql);
			if (!sql.includes("JOIN stage1_outputs")) return statement;
			const get = statement.get.bind(statement);
			Object.defineProperty(statement, "get", {
				value: (...params: never[]) => {
					const row = get(...params);
					if (armed) {
						armed = false;
						hook();
					}
					return row;
				},
			});
			return statement;
		},
	});
}

/**
 * Have `other` try to commit a row in the middle of `db`'s lookup. The other session gives up at once instead of waiting
 * for the write lock, so a lock `db` holds shows. Returns what became of the attempt.
 */
function writeDuringLookup(db: Database, other: Database): () => string {
	other.exec("PRAGMA busy_timeout = 0");
	let result = "not attempted";
	afterScopeLookup(db, () => {
		try {
			other.run(
				"INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind) VALUES ('other', 1, '/other.jsonl', '/elsewhere', 'cli')",
			);
			result = "committed";
		} catch (error) {
			result = isSqliteBusyError(error) ? "refused" : `failed: ${error}`;
		}
	});
	return () => result;
}

/** Claim the consolidation of `cwd` and fail it, as a run does when its model errors: the next attempt waits `delaySec`. */
function failConsolidation(db: Database, cwd: string, nowSec: number, delaySec: number): void {
	const result = tryClaimGlobalPhase2Job(db, { workerId: "test", leaseSeconds: 60, nowSec, cwd });
	if (result.kind !== "claimed") throw new Error(`Expected to claim the consolidation, got ${result.kind}`);
	markGlobalPhase2Failed(db, {
		ownershipToken: result.claim.ownershipToken,
		retryDelaySeconds: delaySec,
		reason: "model error",
		nowSec,
		cwd,
	});
}

/** Run the consolidation of `cwd` to completion, as the startup pipeline does. */
function consolidate(db: Database, cwd: string, nowSec: number): void {
	const result = tryClaimGlobalPhase2Job(db, { workerId: "test", leaseSeconds: 60, nowSec, cwd });
	if (result.kind !== "claimed") throw new Error(`Expected to claim the consolidation, got ${result.kind}`);
	markGlobalPhase2Succeeded(db, {
		ownershipToken: result.claim.ownershipToken,
		newWatermark: result.claim.inputWatermark,
		nowSec,
		cwd,
	});
}

describe("local memory is scoped to the repository, not the checkout", () => {
	const web = path.join("packages", "web");
	let temp: TempDir;
	let root: string;
	let main: string;
	let worktree: string;

	beforeEach(() => {
		temp = TempDir.createSync("omp-memory-worktree-scope-");
		root = standardizeProjectPath(fs.realpathSync.native(temp.path()));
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
		expect(scopeOf(worktree)).toBe(expectedScopeKey(main));
		expect(scopeOf(path.join(worktree, web))).toBe(expectedScopeKey(path.join(main, web)));
	});

	it("maps a worktree reached through a link to its parent folder", () => {
		const parentLink = path.join(root, "worktrees-link");
		fs.symlinkSync(path.dirname(worktree), parentLink, "junction");
		expect(scopeOf(path.join(parentLink, path.basename(worktree), web))).toBe(expectedScopeKey(path.join(main, web)));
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
			expect(scopeOf(cwd)).toBe(expectedScopeKey(cwd));
		}
	});

	// A path on another drive has no relative spelling on Windows.
	it.skipIf(process.platform === "win32")("keeps a relative cwd as it is", () => {
		// Discovery would read it against the process cwd, which changes: the key must not depend on it.
		const relative = path.relative(process.cwd(), worktree);
		expect(path.isAbsolute(relative)).toBe(false);

		expect(scopeOf(relative)).toBe(relative);
	});

	it("gives a Windows cwd one key whichever separators spell it", () => {
		// A session keeps the cwd it was created with (an embedding may hand over `C:/repos/app`); `encodeProjectPath` maps both
		// separators to one memory root, so two spellings with two keys would split that root across two scopes.
		const keys: Array<[string, string]> = [
			["C:/repos/app/packages/web", "c:\\repos\\app\\packages\\web"],
			["C:\\repos\\app\\packages\\web", "c:\\repos\\app\\packages\\web"],
			["C:\\Repos/app\\packages/web", "c:\\repos\\app\\packages\\web"],
			["C:/repos/app/", "c:\\repos\\app\\"],
			["C:\\repos\\app\\", "c:\\repos\\app\\"],
		];
		for (const [cwd, key] of keys) expect(normalizeScopeCwd(cwd, "win32")).toBe(key);
		// A worktree folder re-rooted on Windows comes out of `path.resolve` with backslashes: the key its main checkout has when its
		// session was created with forward slashes.
		const rerooted = path.win32.resolve("C:/repos/app", web);
		expect(normalizeScopeCwd("C:/repos/app/packages/web", "win32")).toBe(normalizeScopeCwd(rerooted, "win32"));
	});

	it("uses the primary checkout's casing for destination folders only when the filesystem aliases it", () => {
		const worktreeDocs = path.join(worktree, "docs");
		const mainDocs = path.join(main, "Docs");
		for (const folder of ["guide", "only-here"]) fs.mkdirSync(path.join(worktreeDocs, folder), { recursive: true });
		fs.mkdirSync(path.join(mainDocs, "Guide"), { recursive: true });
		const folders = ["", "guide", "only-here"];
		const expected = ["Docs", path.join("Docs", "Guide"), path.join("Docs", "only-here")];
		const existsSync = fs.existsSync;
		const aliases = new Set([path.join(main, "docs"), path.join(mainDocs, "guide")]);

		// On a case-sensitive volume the differently-cased destination does not exist, so every component keeps its spelling.
		// Stand in for those lookups explicitly: a darwin platform argument does not make the host filesystem case-sensitive.
		const caseSensitive = spyOn(fs, "existsSync").mockImplementation(
			input => !aliases.has(String(input)) && existsSync(input),
		);
		try {
			for (const platform of ["linux", "darwin"] as const) {
				for (let index = 0; index < folders.length; index++) {
					expect(normalizeScopeCwd(path.join(worktreeDocs, folders[index]), platform)).toBe(
						expectedScopeKey(path.join(main, "docs", folders[index]), platform),
					);
				}
			}
		} finally {
			caseSensitive.mockRestore();
		}

		// A case-insensitive macOS volume opens the lowercase spelling too. Stand in for that lookup only; the real directory
		// entries supply the primary checkout's casing, and no symlink is resolved.
		const caseInsensitive = spyOn(fs, "existsSync").mockImplementation(
			input => aliases.has(String(input)) || existsSync(input),
		);
		try {
			for (let index = 0; index < folders.length; index++) {
				const scope = normalizeScopeCwd(path.join(worktreeDocs, folders[index]), "darwin");
				expect(normalizeScopeCwd(scope, "darwin")).toBe(scope);
				expect(scope).toBe(expectedScopeKey(path.join(main, expected[index]), "darwin"));
			}
		} finally {
			caseInsensitive.mockRestore();
		}
	});

	it("keeps sharing on macOS when a destination prefix is a regular file", () => {
		const source = path.join(worktree, "api", "src");
		fs.mkdirSync(source, { recursive: true });
		fs.writeFileSync(path.join(main, "api"), "the other branch has a file here");

		expect(normalizeScopeCwd(source, "darwin")).toBe(expectedScopeKey(path.join(main, "api", "src"), "darwin"));
	});

	it("spells the scope the way a session in the primary checkout spells its directory", () => {
		// A repository records its checkout by the 8.3 alias (`APPLIC~1`), a session in it is in `application`. The alias is a
		// link here and GetLongPathNameW is stood in for: like the real call, it keeps the spelling of a path that is not there.
		const primary = path.join(root, "projects", "application");
		const alias = path.join(root, "projects", "APPLIC~1");
		const checkout = path.join(root, "worktrees", "feature-y");
		initRepository(path.join(primary, ".git"));
		fs.symlinkSync(primary, alias, "junction");
		linkWorktree(path.join(alias, ".git"), checkout);
		// The primary checkout has no `tools/only-here` yet: it cannot be resolved there, so it has to be spelled the way it will be.
		const folders = ["", web, path.join("tools", "only-here")];
		for (const folder of folders) fs.mkdirSync(path.join(checkout, folder), { recursive: true });
		const expand = spyOn(nativePath, "expandWindowsLongPath").mockImplementation(input =>
			fs.existsSync(input) ? input.replaceAll("APPLIC~1", "application") : input,
		);
		try {
			for (const folder of folders) {
				expect(normalizeScopeCwd(path.join(checkout, folder), "win32")).toBe(
					normalizeScopeCwd(path.join(primary, folder), "win32"),
				);
			}
		} finally {
			expand.mockRestore();
		}
	});

	it("expands a Windows short-name component before deriving the worktree prefix", () => {
		for (const checkout of [main, worktree]) fs.mkdirSync(path.join(checkout, "PackagesLong"));
		const short = path.join(worktree, "PACKAG~1");
		fs.symlinkSync(path.join(worktree, "PackagesLong"), short, "junction");
		const expand = spyOn(nativePath, "expandWindowsLongPath").mockImplementation(input =>
			input.replaceAll("PACKAG~1", "PackagesLong"),
		);
		try {
			const scope = normalizeScopeCwd(short, "win32");
			expect(normalizeScopeCwd(scope, "win32")).toBe(scope);
			expect(scope).toBe(expectedScopeKey(path.join(main, "PackagesLong"), "win32"));
		} finally {
			expand.mockRestore();
		}
	});

	it("keeps the cwd of a worktree folder reached through a link", () => {
		const link = path.join(root, "worktree-web-link");
		fs.symlinkSync(path.join(worktree, web), link, "junction");
		expect(scopeOf(link)).toBe(expectedScopeKey(link));
	});

	it("keeps a worktree folder when its destination has only jj ownership", () => {
		// The primary is colocated with jj. An independent Git repository at the destination whose
		// metadata is inaccessible makes native combined discovery return only that jj workspace.
		fs.mkdirSync(path.join(main, ".jj", "repo"), { recursive: true });
		initRepository(path.join(main, "service", ".git"));
		fs.mkdirSync(path.join(worktree, "service"));
		for (const checkout of [main, worktree]) fs.mkdirSync(path.join(checkout, "ordinary"));
		const destination = path.join(main, "service");
		const repo = vcs.repo;
		const discovery = spyOn(vcs, "repo").mockImplementation((dir, options) =>
			path.resolve(dir) === destination ? vcs.repoForDisplay(main) : repo(dir, options),
		);
		try {
			expect(scopeOf(path.join(worktree, "service"))).toBe(expectedScopeKey(path.join(worktree, "service")));
			// An ordinary destination in the same colocated primary still has confirmed Git ownership.
			expect(scopeOf(path.join(worktree, "ordinary"))).toBe(expectedScopeKey(path.join(main, "ordinary")));
		} finally {
			discovery.mockRestore();
		}
	});

	it("keeps the cwd of a directory the repository does not list as a worktree", () => {
		// Discovery follows any `.git` pointer whose target has a `HEAD`, so these all look like checkouts of `main`.
		const pointsAtPrimary = path.join(root, "points-at-primary");
		fs.mkdirSync(pointsAtPrimary);
		fs.writeFileSync(path.join(pointsAtPrimary, ".git"), `gitdir: ${path.join(main, ".git")}\n`);
		// A copy of a worktree: its pointer names the worktree's entry, which records the original checkout.
		const copy = path.join(root, "copy-of-feature-x");
		fs.cpSync(worktree, copy, { recursive: true });
		// A worktree moved without `git worktree move`: its entry still records the old place.
		linkWorktree(path.join(main, ".git"), path.join(root, "moved-from"));
		const moved = path.join(root, "moved");
		fs.renameSync(path.join(root, "moved-from"), moved);
		// A jj workspace: nothing the natives expose confirms that it belongs to the repository its `.jj/repo` names.
		const jjRepo = path.join(root, "jj", "default", ".jj", "repo");
		const jjWorkspace = path.join(root, "jj", "feature");
		fs.mkdirSync(jjRepo, { recursive: true });
		fs.mkdirSync(path.join(jjWorkspace, ".jj"), { recursive: true });
		fs.writeFileSync(path.join(jjWorkspace, ".jj", "repo"), path.relative(path.join(jjWorkspace, ".jj"), jjRepo));

		for (const cwd of [pointsAtPrimary, copy, moved, jjWorkspace]) {
			expect(scopeOf(cwd)).toBe(expectedScopeKey(cwd));
		}
	});

	// A file symlink needs a privilege on Windows.
	it.skipIf(process.platform === "win32")(
		"keeps the cwd of a directory whose `.git` is a link to a worktree's pointer",
		() => {
			// Discovery follows the link and the repository lists the worktree, but the link resolves to the worktree's own pointer
			// file: the directory is an alias of that file, not the checkout the repository's entry records.
			const alias = path.join(root, "alias-of-feature-x");
			fs.mkdirSync(path.join(alias, "src"), { recursive: true });
			fs.symlinkSync(path.join(worktree, ".git"), path.join(alias, ".git"));

			for (const cwd of [alias, path.join(alias, "src")]) expect(scopeOf(cwd)).toBe(expectedScopeKey(cwd));
		},
	);

	it("maps a link to the worktree directory like the worktree", () => {
		// A link to the checkout directory is the checkout the repository lists, spelled differently.
		const link = path.join(root, "feature-x-link");
		fs.symlinkSync(worktree, link, "junction");

		expect(scopeOf(link)).toBe(expectedScopeKey(main));
		expect(scopeOf(path.join(link, web))).toBe(expectedScopeKey(path.join(main, web)));
	});

	// A path is read as spelled and as resolved through its links, and re-rooted only when both name the repository the cwd claims. The
	// detector finds a git repository by where a path leads, as git does, but a jj workspace along the path as spelled.
	describe("a link between a worktree and a jj workspace", () => {
		/** A jj workspace laid out by hand, with a folder `service` and a `service/sub` in it. */
		const layOutWorkspace = (dir: string): string => {
			fs.mkdirSync(path.join(dir, ".jj", "repo"), { recursive: true });
			fs.mkdirSync(path.join(dir, "service", "sub"), { recursive: true });
			return path.join(dir, "service");
		};

		it("keeps the cwd of a link that leads from a worktree into a jj workspace kept there", () => {
			// As spelled the link is a folder of the worktree, and the primary checkout has a folder of that name: as resolved it is the
			// workspace's folder, which has to keep its own memory.
			const target = layOutWorkspace(path.join(worktree, "jj"));
			fs.mkdirSync(path.join(main, "service", "sub"), { recursive: true });
			const link = path.join(worktree, "service");
			fs.symlinkSync(target, link, "junction");

			for (const cwd of [link, path.join(link, "sub")]) expect(scopeOf(cwd)).toBe(expectedScopeKey(cwd));
		});

		it("keeps the cwd of a worktree folder where the primary checkout keeps a link into a jj workspace", () => {
			// The folder it would land on leads into the workspace as resolved, also below the link, where the primary checkout has
			// no folder yet.
			const target = layOutWorkspace(path.join(main, "jj"));
			fs.rmSync(path.join(target, "sub"), { recursive: true });
			fs.symlinkSync(target, path.join(main, "service"), "junction");
			const folder = path.join(worktree, "service");
			fs.mkdirSync(path.join(folder, "sub"), { recursive: true });

			for (const cwd of [folder, path.join(folder, "sub")]) expect(scopeOf(cwd)).toBe(expectedScopeKey(cwd));
		});

		it("maps a link to another folder of the same worktree like the folder it is spelled as", () => {
			// Both readings name the worktree, so the link is one of its folders: the primary checkout's folder of that name.
			const link = path.join(worktree, "web-link");
			fs.symlinkSync(path.join(worktree, web), link, "junction");

			expect(scopeOf(link)).toBe(expectedScopeKey(path.join(main, "web-link")));
		});
	});

	// A path belongs to the nearest repository around it. Whatever a checkout, or a bare repository's directory, keeps inside it
	// (a bare repository, a checkout, a submodule, a jj workspace, a copy of a worktree, another worktree of its repository) has a
	// scope of its own, and the ordinary folder of the same name in another checkout of the holder belongs to the holder: a
	// worktree's folder joins the primary checkout's scope only where the primary checkout itself has the folder.
	describe("a repository kept inside another one", () => {
		/** `holder` keeps things at `nested`; `other` is another checkout of the repository, with an ordinary folder of that name. */
		type Layout = { holder: string; other: string; commonDir: string; registered: string; primary: string };
		const holders: Record<string, () => Layout> = {
			"the primary checkout": () => ({
				holder: main,
				other: worktree,
				commonDir: path.join(main, ".git"),
				registered: worktree,
				primary: main,
			}),
			"a linked worktree": () => ({
				holder: worktree,
				other: main,
				commonDir: path.join(main, ".git"),
				registered: worktree,
				primary: main,
			}),
			"a bare repository's directory": () => {
				const bare = path.join(root, "projects", "repo.git");
				const checkout = path.join(root, "worktrees", "repo-checkout");
				initBareRepository(bare);
				linkWorktree(bare, checkout);
				return { holder: bare, other: checkout, commonDir: bare, registered: checkout, primary: bare };
			},
		};
		/** How a repository is kept at `dir`; `maps` when a session there is in the holder's repository, so it gets the primary checkout's scope. */
		const kinds: Record<string, { layOut: (dir: string, layout: Layout) => void; maps?: boolean }> = {
			"a bare repository": { layOut: initBareRepository },
			"an independent checkout": { layOut: dir => initRepository(path.join(dir, ".git")) },
			"a submodule": {
				layOut: dir => {
					const moduleDir = path.join(root, "modules", path.basename(dir));
					initRepository(moduleDir);
					fs.mkdirSync(dir, { recursive: true });
					fs.writeFileSync(path.join(dir, ".git"), `gitdir: ${moduleDir}\n`);
				},
			},
			"a jj workspace": { layOut: dir => fs.mkdirSync(path.join(dir, ".jj", "repo"), { recursive: true }) },
			// The entry it names records the original's `.git` file, so the repository does not list the copy.
			"an unregistered copy of a worktree": {
				layOut: (dir, layout) => {
					fs.mkdirSync(dir, { recursive: true });
					const entry = path.join(layout.commonDir, "worktrees", path.basename(layout.registered));
					fs.writeFileSync(path.join(dir, ".git"), `gitdir: ${entry}\n`);
				},
			},
			"a registered worktree": { layOut: (dir, layout) => linkWorktree(layout.commonDir, dir), maps: true },
		};

		for (const [holderName, layOutHolder] of Object.entries(holders)) {
			for (const [kind, { layOut, maps }] of Object.entries(kinds)) {
				it(`keeps ${kind} kept in ${holderName} apart from the other checkout's folder of that name`, () => {
					const layout = layOutHolder();
					const nested = path.join(layout.holder, "nested");
					layOut(nested, layout);
					for (const dir of [nested, path.join(layout.other, "nested")]) {
						fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
					}

					// A session in the other checkout's folder of that name, or below it, keeps its own path.
					for (const cwd of [path.join(layout.other, "nested"), path.join(layout.other, "nested", "sub")]) {
						expect(scopeOf(cwd)).toBe(expectedScopeKey(cwd));
					}
					// A session in the repository kept here, or below it, is the repository's: its own path, or the primary
					// checkout's folder for a worktree of the holder's repository.
					for (const cwd of [nested, path.join(nested, "sub")]) {
						expect(scopeOf(cwd)).toBe(
							expectedScopeKey(maps ? path.join(layout.primary, path.relative(nested, cwd)) : cwd),
						);
					}
					if (kind === "a bare repository") {
						// The checkouts of a bare repository map onto its directory, wherever it is kept.
						const checkout = path.join(root, "worktrees", "nested-checkout");
						linkWorktree(nested, checkout);
						expect(scopeOf(checkout)).toBe(expectedScopeKey(nested));
					}
				});
			}
		}
	});

	it("keeps the cwd of a checkout whose repository cannot be read, and still records the other threads", () => {
		const broken = path.join(root, "broken");
		fs.mkdirSync(broken);
		// Not UTF-8: discovery throws on it.
		fs.writeFileSync(path.join(broken, ".git"), Buffer.from([0xff, 0xfe, 0x00, 0x80]));
		const agentDir = temp.join("agent");

		expect(scopeOf(broken)).toBe(expectedScopeKey(broken));
		const memoryRoot = getMemoryRoot(agentDir, broken);
		fs.rmSync(path.join(broken, ".git"));
		expect(memoryRoot).toBe(getMemoryRoot(agentDir, broken));

		const db = openMemoryDb(":memory:");
		try {
			upsertThreads(db, [
				{ id: "in-broken", updatedAt: 1000, rolloutPath: "/broken.jsonl", cwd: broken, sourceKind: "cli" },
				{ id: "in-worktree", updatedAt: 1001, rolloutPath: "/worktree.jsonl", cwd: worktree, sourceKind: "cli" },
			]);
			expect(db.query("SELECT id, cwd FROM threads ORDER BY id").all()).toEqual([
				{ id: "in-broken", cwd: expectedScopeKey(broken) },
				{ id: "in-worktree", cwd: expectedScopeKey(main) },
			]);
		} finally {
			closeMemoryDb(db);
		}
	});

	it("keeps the cwd of a directory that is gone, also inside a worktree of another repository", () => {
		// Another repository had a worktree at `<worktree>/service`: `git worktree remove` took the directory and that
		// repository's entry for it. A path that is gone has no repository of its own. Discovery walks up from it to whatever
		// encloses it, here this repository's worktree, which is no evidence that the directory ever belonged to it.
		const other = path.join(root, "projects", "service");
		initRepository(path.join(other, ".git"));
		const gone = path.join(worktree, "service");
		linkWorktree(path.join(other, ".git"), gone);
		fs.rmSync(gone, { recursive: true });
		fs.rmSync(path.join(other, ".git", "worktrees", "service"), { recursive: true });

		for (const cwd of [gone, path.join(gone, "src")]) expect(scopeOf(cwd)).toBe(expectedScopeKey(cwd));

		const db = openMemoryDb(":memory:");
		try {
			// The first scan of its rollout: no row is stored for the thread, so nothing says where it was filed before.
			upsertThreads(db, [
				{ id: "in-service", updatedAt: 1000, rolloutPath: "/s.jsonl", cwd: gone, sourceKind: "cli" },
			]);
			db.run(
				"INSERT INTO stage1_outputs VALUES ('in-service', 1000, 'service memory', 'service summary', null, 999)",
			);

			expect(db.query("SELECT id, cwd FROM threads").all()).toEqual([
				{ id: "in-service", cwd: expectedScopeKey(gone) },
			]);
			// This repository's memory does not take it in.
			expect(listStage1OutputsForGlobal(db, 100, path.join(main, "service"))).toEqual([]);
		} finally {
			closeMemoryDb(db);
		}
	});

	it("maps the worktrees of a bare repository onto the repository, even inside another checkout", () => {
		const outer = path.join(root, "outer");
		initRepository(path.join(outer, ".git"));
		const bare = path.join(outer, "app.git");
		initBareRepository(bare);
		// Worktrees kept inside the bare repository's directory are a common layout too.
		const [first, second, inside] = [
			path.join(root, "bare-first"),
			path.join(root, "bare-second"),
			path.join(bare, "inside"),
		];
		for (const checkout of [first, second, inside]) linkWorktree(bare, checkout);
		fs.mkdirSync(path.join(second, "src"));
		fs.mkdirSync(path.join(inside, "src"));

		expect(scopeOf(first)).toBe(expectedScopeKey(bare));
		expect(scopeOf(inside)).toBe(expectedScopeKey(bare));
		expect(scopeOf(path.join(second, "src"))).toBe(expectedScopeKey(path.join(bare, "src")));
		expect(scopeOf(path.join(inside, "src"))).toBe(expectedScopeKey(path.join(bare, "src")));
	});

	it("maps the worktrees of a bare repository kept in a jj workspace onto the repository", () => {
		// The workspace encloses the bare directory, so it is not nearer to the checkout's folder than the repository is.
		const workspace = path.join(root, "workspace");
		fs.mkdirSync(path.join(workspace, ".jj", "repo"), { recursive: true });
		const bare = path.join(workspace, "app.git");
		initBareRepository(bare);
		const checkout = path.join(root, "bare-checkout");
		linkWorktree(bare, checkout);
		fs.mkdirSync(path.join(checkout, "src"));

		expect(scopeOf(checkout)).toBe(expectedScopeKey(bare));
		expect(scopeOf(path.join(checkout, "src"))).toBe(expectedScopeKey(path.join(bare, "src")));
	});

	it("keeps a bare repository's worktree apart from an independent checkout rooted at the bare directory", () => {
		// `store.git` holds B's bare metadata (`HEAD`, `objects/`, `refs/`) and C's `.git/`, so C's checkout root is B's
		// directory. Sharing only the directory path is not sharing the repository: B's worktree must not join C's scope.
		const bare = path.join(root, "projects", "store.git");
		const bWorktree = path.join(root, "worktrees", "b-checkout");
		initBareRepository(bare);
		linkWorktree(bare, bWorktree);
		initRepository(path.join(bare, ".git"));

		expect(scopeOf(bWorktree)).toBe(expectedScopeKey(bWorktree));
		expect(scopeOf(bare)).toBe(expectedScopeKey(bare));

		const db = openMemoryDb(":memory:");
		try {
			upsertThreads(db, [
				{ id: "in-b", updatedAt: 1000, rolloutPath: "/b.jsonl", cwd: bWorktree, sourceKind: "cli" },
				{ id: "in-c", updatedAt: 1001, rolloutPath: "/c.jsonl", cwd: bare, sourceKind: "cli" },
			]);
			db.run("INSERT INTO stage1_outputs VALUES ('in-b', 1000, 'b memory', 'b summary', null, 999)");
			db.run("INSERT INTO stage1_outputs VALUES ('in-c', 1001, 'c memory', 'c summary', null, 1000)");

			expect(listStage1OutputsForGlobal(db, 100, bare).map(output => output.rawMemory)).toEqual(["c memory"]);
			expect(listStage1OutputsForGlobal(db, 100, bWorktree).map(output => output.rawMemory)).toEqual(["b memory"]);

			clearMemoryData(db, bare);

			expect(db.query("SELECT id, cwd FROM threads").all()).toEqual([
				{ id: "in-b", cwd: expectedScopeKey(bWorktree) },
			]);
			expect(listStage1OutputsForGlobal(db, 100, bWorktree).map(output => output.rawMemory)).toEqual(["b memory"]);
		} finally {
			closeMemoryDb(db);
		}
	});

	it("consolidates the sessions of a bare repository's checkout kept inside another repository's linked worktree", () => {
		// The checkout maps onto `<outer worktree>/inner.git`, the bare repository, and the thread, its output and the claim carry that key.
		const outer = path.join(root, "outer");
		const outerWorktree = path.join(root, "outer-worktree");
		initRepository(path.join(outer, ".git"));
		linkWorktree(path.join(outer, ".git"), outerWorktree);
		const bare = path.join(outerWorktree, "inner.git");
		initBareRepository(bare);
		const checkout = path.join(root, "inner-checkout");
		linkWorktree(bare, checkout);
		const db = openMemoryDb(":memory:");
		try {
			// Phase 1 of a later session: it records the thread, extracts it, and marks the consolidation dirty under the
			// key of the scope the claim carries.
			upsertThreads(db, [
				{ id: "in-bare", updatedAt: 1000, rolloutPath: "/b.jsonl", cwd: checkout, sourceKind: "cli" },
			]);
			const [claim] = claimStage1Jobs(db, {
				nowSec: 5000,
				threadScanLimit: 10,
				maxRolloutsPerStartup: 5,
				maxRolloutAgeDays: 30,
				minRolloutIdleHours: 0,
				leaseSeconds: 60,
				runningConcurrencyCap: 5,
				workerId: "test",
			});
			markStage1SucceededWithOutput(db, {
				threadId: claim.threadId,
				ownershipToken: claim.ownershipToken,
				sourceUpdatedAt: claim.sourceUpdatedAt,
				rawMemory: "bare memory",
				rolloutSummary: "bare summary",
				rolloutSlug: null,
				nowSec: 5001,
				cwd: claim.cwd,
			});

			// Phase 2 reads the scope back from the session's own cwd.
			expect(listStage1OutputsForGlobal(db, 100, checkout).map(output => output.rawMemory)).toEqual(["bare memory"]);
			expect(claimKind(db, checkout, 5002)).toBe("claimed");
		} finally {
			closeMemoryDb(db);
		}
	});

	it("keeps the scope its threads were filed under when their worktree is removed", () => {
		const db = openMemoryDb(":memory:");
		try {
			// Checkouts that share one session folder (`--session-dir`): every startup records all its sessions again,
			// from the cwd their headers name.
			const startup = (): void => {
				upsertThreads(db, [
					{ id: "in-main", updatedAt: 1000, rolloutPath: "/main.jsonl", cwd: main, sourceKind: "cli" },
					{ id: "extracted", updatedAt: 1001, rolloutPath: "/x.jsonl", cwd: worktree, sourceKind: "cli" },
					{ id: "waiting", updatedAt: 1002, rolloutPath: "/w.jsonl", cwd: worktree, sourceKind: "cli" },
				]);
			};
			startup();
			db.run(
				"INSERT INTO stage1_outputs VALUES ('extracted', 1001, 'worktree memory', 'worktree summary', null, 999)",
			);
			enqueueGlobalWatermark(db, 1001, main);
			consolidate(db, main, 6000);

			// `git worktree remove`: the checkout and the repository's entry for it are gone, the sessions' headers are not.
			fs.rmSync(worktree, { recursive: true });
			fs.rmSync(path.join(main, ".git", "worktrees", path.basename(worktree)), { recursive: true });
			startup();

			expect(db.query("SELECT id, cwd FROM threads ORDER BY id").all()).toEqual([
				{ id: "extracted", cwd: expectedScopeKey(main) },
				{ id: "in-main", cwd: expectedScopeKey(main) },
				{ id: "waiting", cwd: expectedScopeKey(main) },
			]);
			expect(listStage1OutputsForGlobal(db, 100, main).map(output => output.rawMemory)).toEqual(["worktree memory"]);
			// Nothing moved, so there is nothing to consolidate again.
			expect(claimKind(db, main, 6001)).toBe("skipped_not_dirty");
		} finally {
			closeMemoryDb(db);
		}
	});

	it("files a thread under its new project when the directory it recorded still exists", () => {
		const db = openMemoryDb(":memory:");
		try {
			upsertThreads(db, [
				{ id: "moved", updatedAt: 1000, rolloutPath: "/m.jsonl", cwd: worktree, sourceKind: "cli" },
				{ id: "moved-in", updatedAt: 1000, rolloutPath: "/i.jsonl", cwd: worktree, sourceKind: "cli" },
			]);
			// `/move` rewrites a session's header cwd: the thread belongs to the folder it moved to from then on, whether that
			// is a project of its own or a worktree folder the primary checkout does not have.
			const elsewhere = path.join(root, "notes");
			const onlyHere = path.join(worktree, "only-here");
			fs.mkdirSync(elsewhere);
			fs.mkdirSync(onlyHere);
			upsertThreads(db, [
				{ id: "moved", updatedAt: 1001, rolloutPath: "/m.jsonl", cwd: elsewhere, sourceKind: "cli" },
				{ id: "moved-in", updatedAt: 1001, rolloutPath: "/i.jsonl", cwd: onlyHere, sourceKind: "cli" },
			]);

			expect(db.query("SELECT id, cwd FROM threads ORDER BY id").all()).toEqual([
				{ id: "moved", cwd: expectedScopeKey(elsewhere) },
				{ id: "moved-in", cwd: expectedScopeKey(path.join(main, "only-here")) },
			]);
			// They have no output, so no consolidation has anything new to do for them.
			expect(claimKind(db, elsewhere, 6000)).toBe("skipped_not_dirty");
			expect(claimKind(db, onlyHere, 6000)).toBe("skipped_not_dirty");
		} finally {
			closeMemoryDb(db);
		}
	});

	it("reads in one checkout what a session in the other learned", async () => {
		const agentDir = temp.join("agent");
		const settings = Settings.isolated({ "memory.backend": "local" });
		await saveLearnedLesson(agentDir, worktree, { content: "Run the suite with bun test" });

		expect(await buildMemoryToolDeveloperInstructions(agentDir, main, settings)).toContain(
			"Run the suite with bun test",
		);
	});

	it("keeps the lessons that sessions in two checkouts save at the same time", async () => {
		const agentDir = temp.join("agent");
		const lessons = 20;
		const workers = [main, worktree].map((cwd, index) =>
			Bun.spawn([process.execPath, learnedLessonWorker, agentDir, cwd, "ab"[index], String(lessons)], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			}),
		);
		try {
			const decoder = new TextDecoder();
			const readers = workers.map(worker => worker.stdout.getReader());
			for (const reader of readers) expect(decoder.decode((await reader.read()).value)).toBe("ready\n");
			for (const worker of workers) {
				worker.stdin.write("go\n");
				worker.stdin.end();
			}
			for (const [index, worker] of workers.entries()) {
				let stdout = "";
				for (let next = await readers[index].read(); !next.done; next = await readers[index].read()) {
					stdout += decoder.decode(next.value);
				}
				const [exit, error] = await Promise.all([worker.exited, new Response(worker.stderr).text()]);
				expect({ exit, stdout, error }).toEqual({ exit: 0, stdout: "success\n", error: "" });
			}
		} finally {
			for (const worker of workers) worker.kill();
		}

		const learned = fs.readFileSync(path.join(getMemoryRoot(agentDir, main), "learned.md"), "utf8");
		const expected = ["a", "b"].flatMap(name => Array.from({ length: lessons }, (_, i) => `- ${name} lesson ${i}`));
		expect(learned.split("\n").filter(Boolean).sort()).toEqual(expected.sort());
	}, 30_000);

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
				{ job_key: `global:${expectedScopeKey(main)}` },
			]);
		} finally {
			closeMemoryDb(db);
		}
	});

	it.each([
		["has no consolidation yet", undefined],
		["was consolidated after the output was written", 5000],
	] as const)(
		"consolidates an output extracted before its worktree's rows moved, when the primary checkout %s",
		(_label, consolidatedAt) => {
			const db = openMemoryDb(":memory:");
			try {
				// A thread an earlier version filed under the worktree's own path, already extracted.
				db.run(
					"INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind) VALUES ('old', 1000, '/old.jsonl', ?, 'cli')",
					[worktree],
				);
				db.run("INSERT INTO stage1_outputs VALUES ('old', 1000, 'worktree memory', 'worktree summary', null, 999)");
				if (consolidatedAt !== undefined) {
					enqueueGlobalWatermark(db, consolidatedAt, main);
					consolidate(db, main, 6000);
				}
				expect(claimKind(db, main, 6001)).toBe("skipped_not_dirty");

				// The next startup in the worktree scans its session folder again.
				upsertThreads(db, [
					{ id: "old", updatedAt: 1000, rolloutPath: "/old.jsonl", cwd: worktree, sourceKind: "cli" },
				]);

				expect(claimKind(db, main, 6002)).toBe("claimed");
				expect(listStage1OutputsForGlobal(db, 100, main).map(output => output.rawMemory)).toEqual([
					"worktree memory",
				]);
			} finally {
				closeMemoryDb(db);
			}
		},
	);

	it("keeps a consolidation that is running dirty when an older output moves into its scope", () => {
		const db = openMemoryDb(":memory:");
		try {
			upsertThreads(db, [{ id: "in-main", updatedAt: 2000, rolloutPath: "/m.jsonl", cwd: main, sourceKind: "cli" }]);
			db.run("INSERT INTO stage1_outputs VALUES ('in-main', 2000, 'main memory', 'main summary', null, 999)");
			// A thread an earlier version filed under the worktree's own path: its output is older than the one above.
			db.run(
				"INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind) VALUES ('old', 1000, '/old.jsonl', ?, 'cli')",
				[worktree],
			);
			db.run("INSERT INTO stage1_outputs VALUES ('old', 1000, 'worktree memory', 'worktree summary', null, 999)");
			enqueueGlobalWatermark(db, 2000, main);

			// The primary checkout's consolidation starts and lists the outputs its scope has now.
			const run = tryClaimGlobalPhase2Job(db, { workerId: "test", leaseSeconds: 60, nowSec: 6000, cwd: main });
			if (run.kind !== "claimed") throw new Error(`Expected to claim the consolidation, got ${run.kind}`);
			expect(listStage1OutputsForGlobal(db, 100, main).map(output => output.rawMemory)).toEqual(["main memory"]);

			// A startup in the worktree records its threads again while it runs, and the old output moves in.
			upsertThreads(db, [
				{ id: "old", updatedAt: 1000, rolloutPath: "/old.jsonl", cwd: worktree, sourceKind: "cli" },
			]);
			// The run ends with what it listed: its watermark is the claimed one (the newest output it listed is not above it).
			markGlobalPhase2Succeeded(db, {
				ownershipToken: run.claim.ownershipToken,
				newWatermark: run.claim.inputWatermark,
				nowSec: 6001,
				cwd: main,
			});

			expect(claimKind(db, main, 6002)).toBe("claimed");
			expect(listStage1OutputsForGlobal(db, 100, main).map(output => output.rawMemory)).toEqual([
				"main memory",
				"worktree memory",
			]);
		} finally {
			closeMemoryDb(db);
		}
	});

	it.each([
		["ran out of retries", [6000, 6100, 6200], 10],
		["is waiting out the delay of a failed attempt", [6000], 3600],
	] as const)(
		"consolidates an output that moves into a scope whose consolidation %s",
		(_label, attempts, delaySec) => {
			const db = openMemoryDb(":memory:");
			try {
				const inMain = { id: "in-main", updatedAt: 2000, rolloutPath: "/m.jsonl", cwd: main, sourceKind: "cli" };
				upsertThreads(db, [inMain]);
				db.run("INSERT INTO stage1_outputs VALUES ('in-main', 2000, 'main memory', 'main summary', null, 999)");
				// The primary checkout consolidated once; a newer output arrived and every attempt to consolidate it failed.
				enqueueGlobalWatermark(db, 1500, main);
				consolidate(db, main, 5000);
				enqueueGlobalWatermark(db, 2000, main);
				for (const nowSec of attempts) failConsolidation(db, main, nowSec, delaySec);
				// A thread an earlier version filed under the worktree's own path, extracted before that newer output.
				db.run(
					"INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind) VALUES ('old', 1000, '/old.jsonl', ?, 'cli')",
					[worktree],
				);
				db.run("INSERT INTO stage1_outputs VALUES ('old', 1000, 'worktree memory', 'worktree summary', null, 999)");

				// A startup that finds nothing moved does not give the consolidation another chance.
				upsertThreads(db, [inMain]);
				expect(claimKind(db, main, 7000)).toBe("skipped_not_dirty");

				// The next startup in the worktree records its threads again, and the old output moves in.
				upsertThreads(db, [
					{ id: "old", updatedAt: 1000, rolloutPath: "/old.jsonl", cwd: worktree, sourceKind: "cli" },
				]);

				expect(claimKind(db, main, 7001)).toBe("claimed");
			} finally {
				closeMemoryDb(db);
			}
		},
	);

	it.each([
		["pending", 2000, 1500, "claimed"],
		["finished", 2000, 2000, "skipped_not_dirty"],
	] as const)(
		"carries a scope's %s consolidation over when a thread without an output re-keys onto the primary checkout",
		(_label, inputWatermark, lastSuccessWatermark, expectedKind) => {
			const db = openMemoryDb(":memory:");
			try {
				// The primary checkout consolidated and has nothing pending.
				enqueueGlobalWatermark(db, 1000, main);
				consolidate(db, main, 5000);
				expect(claimKind(db, main, 5001)).toBe("skipped_not_dirty");
				// An older version filed the thread under the worktree's own path and keyed the consolidation by that cwd. Stage
				// 1 found nothing to keep (no output row), yet the scope may still owe a cleanup: an empty-input run removes a
				// summary its threads no longer produce.
				db.run(
					"INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind) VALUES ('old', 1000, '/old.jsonl', ?, 'cli')",
					[worktree],
				);
				db.run(
					"INSERT INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark) VALUES (?, ?, 'pending', ?, ?, ?)",
					["memory_consolidate_global", `global:${worktree}`, 3, inputWatermark, lastSuccessWatermark],
				);

				rekeyStoredThreads(db);

				// The pending work under the old key moves to the scope the thread lands in; a finished job leaves it alone.
				expect(db.query("SELECT cwd FROM threads WHERE id = 'old'").get()).toEqual({ cwd: expectedScopeKey(main) });
				expect(claimKind(db, main, 5002)).toBe(expectedKind);
			} finally {
				closeMemoryDb(db);
			}
		},
	);

	it("carries a scope's pending consolidation over when a startup moves a thread without an output", () => {
		const db = openMemoryDb(":memory:");
		try {
			enqueueGlobalWatermark(db, 1000, main);
			consolidate(db, main, 5000);
			db.run(
				"INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind) VALUES ('old', 1000, '/old.jsonl', ?, 'cli')",
				[worktree],
			);
			db.run(
				"INSERT INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark) VALUES (?, ?, 'pending', ?, ?, ?)",
				["memory_consolidate_global", `global:${worktree}`, 3, 2000, 1500],
			);
			expect(claimKind(db, main, 5001)).toBe("skipped_not_dirty");

			upsertThreads(db, [
				{ id: "old", updatedAt: 1000, rolloutPath: "/old.jsonl", cwd: worktree, sourceKind: "cli" },
			]);

			expect(db.query("SELECT cwd FROM threads WHERE id = 'old'").get()).toEqual({ cwd: expectedScopeKey(main) });
			expect(claimKind(db, main, 6000)).toBe("claimed");
		} finally {
			closeMemoryDb(db);
		}
	});

	it("records the threads of a startup when another session commits while it looks up their previous scope", () => {
		const file = temp.join("agent.db");
		const db = openMemoryDb(file);
		const other = openMemoryDb(file);
		const otherWrite = writeDuringLookup(db, other);
		try {
			upsertThreads(db, [
				{ id: "in-worktree", updatedAt: 1000, rolloutPath: "/w.jsonl", cwd: worktree, sourceKind: "cli" },
			]);

			expect(db.query("SELECT id, cwd FROM threads").all()).toEqual([
				{ id: "in-worktree", cwd: expectedScopeKey(main) },
			]);
			// The upsert held the write lock when it looked the thread up, so the other session had to wait.
			expect(otherWrite()).toBe("refused");
		} finally {
			closeMemoryDb(other);
			closeMemoryDb(db);
		}
	});

	it("clears legacy worktree rows before re-keying can restore them into the shared scope", () => {
		const db = openMemoryDb(":memory:");
		try {
			// An upgrade can clear the primary checkout before any startup has run the migration. The old row already has an
			// extracted output, so moving it would dirty the shared consolidation without reading the rollout again.
			db.run(
				"INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind) VALUES ('old', 1000, '/old.jsonl', ?, 'cli')",
				[worktree],
			);
			db.run("INSERT INTO stage1_outputs VALUES ('old', 1000, 'worktree memory', 'worktree summary', null, 999)");

			clearMemoryData(db, main);
			rekeyStoredThreads(db);

			expect({
				threads: db.query("SELECT id, cwd FROM threads").all(),
				outputs: listStage1OutputsForGlobal(db, 100, main).map(output => output.rawMemory),
				consolidation: claimKind(db, main, 6000),
			}).toEqual({ threads: [], outputs: [], consolidation: "skipped_not_dirty" });
		} finally {
			closeMemoryDb(db);
		}
	});

	it("routes an in-flight extraction completion to the thread's re-keyed scope", () => {
		const db = openMemoryDb(":memory:");
		try {
			const source = path.join(worktree, "service");
			const synthetic = path.join(main, "service");
			fs.mkdirSync(source);
			upsertThreads(db, [{ id: "a", updatedAt: 1000, rolloutPath: "/a.jsonl", cwd: source, sourceKind: "cli" }]);
			const [claim] = claimStage1Jobs(db, {
				nowSec: 1001,
				threadScanLimit: 10,
				maxRolloutsPerStartup: 1,
				maxRolloutAgeDays: 30,
				minRolloutIdleHours: 0,
				leaseSeconds: 60,
				runningConcurrencyCap: 1,
				workerId: "test",
			});
			expect(claim.cwd).toBe(synthetic);
			initRepository(path.join(synthetic, ".git"));
			rekeyStoredThreads(db);

			expect(
				markStage1SucceededWithOutput(db, {
					threadId: claim.threadId,
					ownershipToken: claim.ownershipToken,
					sourceUpdatedAt: claim.sourceUpdatedAt,
					rawMemory: "A memory",
					rolloutSummary: "A summary",
					rolloutSlug: "a",
					nowSec: 1002,
					cwd: claim.cwd,
				}),
			).toBe(true);
			expect(claimKind(db, source, 1003)).toBe("claimed");
		} finally {
			closeMemoryDb(db);
		}
	});

	it("re-keys a synthetic scope from its original cwd when another repository claims that path", () => {
		const file = temp.join("provenance.db");
		const legacy = new Database(file);
		legacy.exec(`CREATE TABLE threads (
			id TEXT PRIMARY KEY,
			updated_at INTEGER NOT NULL,
			rollout_path TEXT NOT NULL,
			cwd TEXT NOT NULL,
			source_kind TEXT NOT NULL
		)`);
		legacy.close();
		const db = openMemoryDb(file);
		try {
			const source = path.join(worktree, "service");
			const synthetic = path.join(main, "service");
			fs.mkdirSync(source);
			upsertThreads(db, [{ id: "a", updatedAt: 1000, rolloutPath: "/a.jsonl", cwd: source, sourceKind: "cli" }]);
			expect(db.query("SELECT cwd FROM threads WHERE id = 'a'").get()).toEqual({ cwd: synthetic });
			db.run("INSERT INTO stage1_outputs VALUES ('a', 1000, 'A memory', 'A summary', null, 999)");

			// The synthetic destination was absent when A was recorded. It is now a registered
			// worktree of B, but A's original source still exists and has not moved.
			const bMain = path.join(root, "projects", "b-app");
			initRepository(path.join(bMain, ".git"));
			linkWorktree(path.join(bMain, ".git"), synthetic);
			const bScope = bMain;
			rekeyStoredThreads(db);

			expect(db.query("SELECT cwd FROM threads WHERE id = 'a'").get()).toEqual({ cwd: source });
			expect(listStage1OutputsForGlobal(db, 100, bScope)).toEqual([]);
			clearMemoryData(db, bScope);
			expect(db.query("SELECT cwd FROM threads WHERE id = 'a'").get()).toEqual({ cwd: source });
			expect(listStage1OutputsForGlobal(db, 100, source).map(output => output.rawMemory)).toEqual(["A memory"]);
		} finally {
			closeMemoryDb(db);
		}
	});

	it("backfills legacy repository identity before an independent owner blocks evacuation", () => {
		const file = temp.join("legacy-identity.db");
		const legacy = new Database(file);
		legacy.exec(`CREATE TABLE threads (
			id TEXT PRIMARY KEY,
			updated_at INTEGER NOT NULL,
			rollout_path TEXT NOT NULL,
			cwd TEXT NOT NULL,
			source_kind TEXT NOT NULL
		)`);
		const source = path.join(worktree, "service");
		const synthetic = path.join(main, "service");
		fs.mkdirSync(source);
		legacy.run(
			"INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind) VALUES ('original', 1000, '/original.jsonl', ?, 'cli')",
			[source],
		);
		legacy.close();
		const db = openMemoryDb(file);
		try {
			rekeyStoredThreads(db);
			expect(
				db
					.query<{ source_common_dir: string | null }, []>(
						"SELECT source_common_dir FROM threads WHERE id = 'original'",
					)
					.get()?.source_common_dir,
			).toBe(path.join(main, ".git"));
			db.run("DELETE FROM lesson_migrations");

			initRepository(path.join(synthetic, ".git"));
			db.run(
				"INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind, source_cwd, source_common_dir) VALUES ('independent', 1001, '/independent.jsonl', ?, 'cli', ?, ?)",
				[synthetic, synthetic, path.join(synthetic, ".git")],
			);
			rekeyStoredThreads(db);

			expect(listPendingLessonMigrations(db)).toEqual([{ from: synthetic, to: source, source }]);
		} finally {
			closeMemoryDb(db);
		}
	});

	it.each(["rekey", "upsert"] as const)(
		"dirties the source consolidation when a retained output moves out via %s",
		mode => {
			const db = openMemoryDb(":memory:");
			try {
				const source = path.join(worktree, "service");
				const synthetic = path.join(main, "service");
				fs.mkdirSync(source);
				upsertThreads(db, [{ id: "a", updatedAt: 1000, rolloutPath: "/a.jsonl", cwd: source, sourceKind: "cli" }]);
				db.run("INSERT INTO stage1_outputs VALUES ('a', 1000, 'A memory', 'A summary', null, 999)");
				enqueueGlobalWatermark(db, 1000, synthetic);
				consolidate(db, synthetic, 5000);

				// The destination is now an independent checkout. A's output moves back to its original
				// source, so the independent checkout must rebuild or remove its now-empty consolidation.
				initRepository(path.join(synthetic, ".git"));
				if (mode === "rekey") {
					rekeyStoredThreads(db);
				} else {
					upsertThreads(db, [
						{ id: "a", updatedAt: 1000, rolloutPath: "/a.jsonl", cwd: source, sourceKind: "cli" },
					]);
				}

				expect(listStage1OutputsForGlobal(db, 100, synthetic)).toEqual([]);
				expect(claimKind(db, synthetic, 6000)).toBe("claimed");
			} finally {
				closeMemoryDb(db);
			}
		},
	);

	it("distinguishes a confirmed jj owner from an unknown repository identity", () => {
		const db = openMemoryDb(":memory:");
		try {
			const source = path.join(worktree, "service");
			const synthetic = path.join(main, "service");
			fs.mkdirSync(source);
			upsertThreads(db, [
				{ id: "original", updatedAt: 1000, rolloutPath: "/original.jsonl", cwd: source, sourceKind: "cli" },
			]);
			db.run("DELETE FROM lesson_migrations");
			fs.mkdirSync(path.join(synthetic, ".jj", "repo"), { recursive: true });
			upsertThreads(db, [
				{ id: "jj-owner", updatedAt: 1001, rolloutPath: "/jj.jsonl", cwd: synthetic, sourceKind: "cli" },
			]);

			rekeyStoredThreads(db);

			expect(listPendingLessonMigrations(db)).toEqual([{ from: synthetic, to: source, source }]);
		} finally {
			closeMemoryDb(db);
		}
	});

	it("retains a primary owner whose common directory uses an equivalent alias", () => {
		const db = openMemoryDb(":memory:");
		try {
			const source = path.join(worktree, "service");
			const synthetic = path.join(main, "service");
			fs.mkdirSync(source);
			upsertThreads(db, [
				{ id: "original", updatedAt: 1000, rolloutPath: "/original.jsonl", cwd: source, sourceKind: "cli" },
			]);
			const commonDir = path.join(main, ".git");
			const alias = path.join(main, ".git-alias");
			fs.symlinkSync(commonDir, alias, "dir");
			db.run("UPDATE threads SET source_common_dir = ? WHERE id = 'original'", [alias]);
			db.run("DELETE FROM lesson_migrations");
			initRepository(path.join(synthetic, ".git"));
			db.run(
				"INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind, source_cwd, source_common_dir) VALUES ('primary', 1001, '/primary.jsonl', ?, 'cli', ?, ?)",
				[synthetic, synthetic, commonDir],
			);

			rekeyStoredThreads(db);

			expect(listPendingLessonMigrations(db)).toEqual([]);
		} finally {
			closeMemoryDb(db);
		}
	});

	it("preserves each re-keyed row's original repository identity when siblings were re-upserted", () => {
		const db = openMemoryDb(":memory:");
		try {
			const source = path.join(worktree, "service");
			const synthetic = path.join(main, "service");
			fs.mkdirSync(source);
			upsertThreads(db, [
				{ id: "original", updatedAt: 1000, rolloutPath: "/original.jsonl", cwd: source, sourceKind: "cli" },
			]);
			const originalCommonDir = db
				.query<{ source_common_dir: string }, []>("SELECT source_common_dir FROM threads WHERE id = 'original'")
				.get()?.source_common_dir;
			if (!originalCommonDir) throw new Error("Original repository identity was not recorded");
			initRepository(path.join(synthetic, ".git"));
			db.run("DELETE FROM lesson_migrations");
			const independentCommonDir = path.join(synthetic, ".git");
			// A sibling upserted after the destination became independent carries its new identity. Inserting it first makes
			// the old LIMIT 1 lookup choose that identity instead of the original row's.
			db.run("UPDATE threads SET source_common_dir = ? WHERE id = 'original'", [independentCommonDir]);
			db.run(
				"INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind, source_cwd, source_common_dir) VALUES ('moved', 1001, '/moved.jsonl', ?, 'cli', ?, ?)",
				[expectedScopeKey(synthetic), source, originalCommonDir],
			);
			db.run(
				"INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind, source_cwd, source_common_dir) VALUES ('independent', 1002, '/independent.jsonl', ?, 'cli', ?, ?)",
				[expectedScopeKey(synthetic), synthetic, independentCommonDir],
			);

			rekeyStoredThreads(db);

			expect(listPendingLessonMigrations(db)).toEqual([
				{ from: expectedScopeKey(synthetic), to: expectedScopeKey(source), source },
			]);
		} finally {
			closeMemoryDb(db);
		}
	});

	it("recognizes an independent owner whose Windows cwd differs only in spelling", () => {
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		if (!platform) throw new Error("process.platform descriptor is unavailable");
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
		const expand = spyOn(nativePath, "expandWindowsLongPath").mockImplementation(input => input);
		const db = openMemoryDb(":memory:");
		try {
			const source = path.join(worktree, "service");
			const synthetic = path.join(main, "service");
			fs.mkdirSync(source);
			upsertThreads(db, [
				{ id: "original", updatedAt: 1000, rolloutPath: "/original.jsonl", cwd: source, sourceKind: "cli" },
			]);
			const originalCommonDir = db
				.query<{ source_common_dir: string }, []>("SELECT source_common_dir FROM threads WHERE id = 'original'")
				.get()?.source_common_dir;
			if (!originalCommonDir) throw new Error("Original repository identity was not recorded");
			initRepository(path.join(synthetic, ".git"));
			db.run("DELETE FROM lesson_migrations");
			const independentCommonDir = path.join(synthetic, ".git");
			const headerSpelling = synthetic.replace("projects", "PROJECTS");
			db.run(
				"INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind, source_cwd, source_common_dir) VALUES ('independent', 1001, '/independent.jsonl', ?, 'cli', ?, ?)",
				[normalizeScopeCwd(synthetic), headerSpelling, independentCommonDir],
			);

			rekeyStoredThreads(db);

			expect(listPendingLessonMigrations(db)).toEqual([
				{ from: normalizeScopeCwd(synthetic), to: normalizeScopeCwd(source), source },
			]);
			expect(originalCommonDir).not.toBe(independentCommonDir);
		} finally {
			closeMemoryDb(db);
			expand.mockRestore();
			Object.defineProperty(process, "platform", platform);
		}
	});

	it("re-keys the stored rows an older version filed under a worktree's path", () => {
		const db = openMemoryDb(":memory:");
		try {
			const removed = path.join(root, "worktrees", "removed");
			const notes = path.join(root, "notes");
			fs.mkdirSync(notes);
			const filings: Array<[id: string, cwd: string]> = [
				["in-worktree", worktree],
				["in-subfolder", path.join(worktree, web)],
				["in-main", main],
				["in-removed", removed],
				["in-notes", notes],
			];
			for (const [id, cwd] of filings) {
				db.run(
					"INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind) VALUES (?, 1000, '/t.jsonl', ?, 'cli')",
					[id, cwd],
				);
			}

			rekeyStoredThreads(db);

			// The worktree's rows follow it onto the primary checkout; a plain checkout, a directory that is gone and an
			// unrelated folder keep their filing (win32 also folds the key of each).
			expect(db.query("SELECT id, cwd FROM threads ORDER BY id").all()).toEqual([
				{ id: "in-main", cwd: expectedScopeKey(main) },
				{ id: "in-notes", cwd: expectedScopeKey(notes) },
				{ id: "in-removed", cwd: expectedScopeKey(removed) },
				{ id: "in-subfolder", cwd: expectedScopeKey(path.join(main, web)) },
				{ id: "in-worktree", cwd: expectedScopeKey(main) },
			]);
		} finally {
			closeMemoryDb(db);
		}
	});

	it("does not schedule a stale destination when another connection re-keys the thread first", () => {
		const file = temp.join("conditional-rekey.db");
		const db = openMemoryDb(file);
		const other = openMemoryDb(file);
		try {
			const source = path.join(worktree, "service");
			const elsewhere = path.join(root, "projects", "elsewhere");
			fs.mkdirSync(source);
			initRepository(path.join(elsewhere, ".git"));
			db.run(
				"INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind) VALUES ('original', 1000, '/original.jsonl', ?, 'cli')",
				[source],
			);
			const transaction = db.transaction.bind(db);
			Object.defineProperty(db, "transaction", {
				value: (fn: () => unknown) => {
					const immediate = transaction(fn).immediate;
					return {
						immediate: () => {
							upsertThreads(other, [
								{
									id: "original",
									updatedAt: 1001,
									rolloutPath: "/original.jsonl",
									cwd: elsewhere,
									sourceKind: "cli",
								},
							]);
							return immediate();
						},
					};
				},
			});

			rekeyStoredThreads(db);

			expect(db.query("SELECT cwd FROM threads WHERE id = 'original'").get()).toEqual({ cwd: elsewhere });
			expect(listPendingLessonMigrations(db)).toEqual([{ from: source, to: elsewhere, source: elsewhere }]);
		} finally {
			closeMemoryDb(other);
			closeMemoryDb(db);
		}
	});

	it("re-keys the stored rows without waiting for a write lock when none has to move", () => {
		const file = temp.join("agent.db");
		const db = openMemoryDb(file);
		const other = openMemoryDb(file);
		try {
			for (const [id, cwd] of [
				["in-main", expectedScopeKey(main)],
				["in-removed", expectedScopeKey(path.join(root, "worktrees", "removed"))],
			]) {
				db.run(
					"INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind) VALUES (?, 1000, '/t.jsonl', ?, 'cli')",
					[id, cwd],
				);
			}
			db.exec("PRAGMA busy_timeout = 0");
			// Every startup runs the pass, and other sessions write to the same database at the same time.
			other.exec("BEGIN IMMEDIATE");
			// The competing writer really holds the write lock: a write from `db` would be refused at once.
			let refused: unknown;
			try {
				db.run(
					"INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind) VALUES ('probe', 1, '/probe.jsonl', ?, 'cli')",
					[expectedScopeKey(main)],
				);
			} catch (error) {
				refused = error;
			}
			expect(isSqliteBusyError(refused)).toBe(true);

			// With no row to move the pass takes no lock, so it returns while the writer still holds it and the rows stay as
			// they were.
			rekeyStoredThreads(db);

			expect(db.query("SELECT id, cwd FROM threads ORDER BY id").all()).toEqual([
				{ id: "in-main", cwd: expectedScopeKey(main) },
				{ id: "in-removed", cwd: expectedScopeKey(path.join(root, "worktrees", "removed")) },
			]);
		} finally {
			other.exec("ROLLBACK");
			closeMemoryDb(other);
			closeMemoryDb(db);
		}
	});

	it("re-keys the stored rows under the write lock when another session commits while it looks up their output", () => {
		const file = temp.join("agent.db");
		const db = openMemoryDb(file);
		const other = openMemoryDb(file);
		const otherWrite = writeDuringLookup(db, other);
		try {
			db.run(
				"INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind) VALUES ('in-worktree', 1000, '/w.jsonl', ?, 'cli')",
				[worktree],
			);

			rekeyStoredThreads(db);

			expect(db.query("SELECT id, cwd FROM threads WHERE id = 'in-worktree'").all()).toEqual([
				{ id: "in-worktree", cwd: expectedScopeKey(main) },
			]);
			expect(otherWrite()).toBe("refused");
		} finally {
			closeMemoryDb(other);
			closeMemoryDb(db);
		}
	});

	it("leaves a consolidation clean when a startup records threads that stayed in their scope", () => {
		const db = openMemoryDb(":memory:");
		try {
			const thread = {
				id: "in-worktree",
				updatedAt: 1000,
				rolloutPath: "/w.jsonl",
				cwd: worktree,
				sourceKind: "cli",
			};
			upsertThreads(db, [thread]);
			db.run(
				"INSERT INTO stage1_outputs VALUES ('in-worktree', 1000, 'worktree memory', 'worktree summary', null, 999)",
			);
			enqueueGlobalWatermark(db, 1000, main);
			consolidate(db, main, 6000);

			// Every startup records the threads of its session folder again.
			upsertThreads(db, [thread]);

			expect(claimKind(db, main, 6001)).toBe("skipped_not_dirty");
		} finally {
			closeMemoryDb(db);
		}
	});
});
