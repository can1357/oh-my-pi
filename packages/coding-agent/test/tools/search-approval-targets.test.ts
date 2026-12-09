/**
 * `grep`/`glob` under `tools.approvalMode: always-ask-cached` — the folders and
 * files each search reports as cache targets, and the grants those keys share
 * with `read` (and with each other).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	approvalDirectoryKey,
	approvalTargetKey,
	approvalTreeSearchKey,
	buildToolPermissionRequest,
	type PermissionGrantSpec,
	permissionService,
} from "../../src/permissions";
import { AstGrepTool } from "@oh-my-pi/pi-coding-agent/tools/ast-grep";
import { GlobTool } from "@oh-my-pi/pi-coding-agent/tools/glob";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { TempDir } from "@oh-my-pi/pi-utils";

/** The tool shape approval resolution reads. */
type SearchSubject = Pick<
	AgentTool,
	"name" | "approval" | "formatApprovalDetails" | "approvalCacheTargets" | "approvalRestrictionPaths"
>;

/** Minimal tool session for directly exercising a search tool's approval-cache keys. */
function createToolSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
	};
}

/** Build session-scoped `read`-tier path grants for the given target keys. */
function readTierGrants(targets: readonly string[] = []): PermissionGrantSpec[] {
	return targets.map(target => ({
		scope: "session",
		key: `read\0${target}`,
		fact: { kind: "path_tier", tier: "read", target },
	}));
}

describe("search tool approval cache targets", () => {
	let temp: TempDir;
	let cwd: string;
	let agentDir: string;
	let srcDir: string;
	let otherDir: string;
	let notesFile: string;
	let sessionCounter = 0;

	let grep: GrepTool;
	let glob: GlobTool;
	const cachedSettings = Settings.isolated({ "tools.approvalMode": "always-ask-cached" });
	/** `[folder, tree]` approval keys for `dir`. */
	const keys = (dir: string) => [approvalDirectoryKey(dir), approvalTreeSearchKey(approvalDirectoryKey(dir))] as const;
	const evaluateCached = (
		tool: SearchSubject,
		args: object,
		grants: readonly PermissionGrantSpec[] = [],
		opts: { sessionId?: string; explicitAgentDir?: string } = {},
	) => {
		const targetAgentDir = opts.explicitAgentDir ?? agentDir;
		const sessionId = opts.sessionId ?? `search-approval-${++sessionCounter}`;
		if (grants.length > 0) {
			permissionService.recordGrants(sessionId, grants, undefined, targetAgentDir);
		}
		const req = buildToolPermissionRequest({ sessionId, tool, args, cwd });
		return permissionService.evaluateSync(req, { settings: cachedSettings, cwd, agentDir: targetAgentDir });
	};
	const cached = (
		tool: SearchSubject,
		args: object,
		grants: readonly PermissionGrantSpec[] = [],
		opts: { sessionId?: string; explicitAgentDir?: string } = {},
	) => evaluateCached(tool, args, grants, opts).action;

	beforeEach(() => {
		temp = TempDir.createSync("omp-search-approval-");
		cwd = temp.path();
		agentDir = path.join(cwd, "agent");
		srcDir = path.join(cwd, "src");
		otherDir = path.join(cwd, "other");
		notesFile = path.join(srcDir, "notes.txt");
		fs.mkdirSync(srcDir);
		fs.mkdirSync(otherDir);
		fs.writeFileSync(notesFile, "hello\n");
		grep = new GrepTool(createToolSession(cwd));
		glob = new GlobTool(createToolSession(cwd));
	});

	afterEach(() => temp.removeSync());

	it("reports a recursive search as the tree key, a one-level one as the folder key", () => {
		const [folderKey, treeKey] = keys(srcDir);

		// grep walks below subfolders, so a folder grant on the same folder is not enough for it.
		expect(grep.approvalCacheTargets?.({ pattern: "hello", path: "src" })).toEqual([treeKey]);
		expect(grep.approvalCacheTargets?.({ pattern: "hello", path: "src/*.txt" })).toEqual([treeKey]);
		// A `**` pattern recurses too; a one-segment pattern under an explicit base does not.
		expect(glob.approvalCacheTargets?.({ path: "src/**/*.txt" })).toEqual([treeKey]);
		expect(glob.approvalCacheTargets?.({ path: "src/*.txt" })).toEqual([folderKey]);
		// A glob root reports the folder the tool walks, never the pattern itself.
		expect(glob.approvalCacheTargets?.({ path: "src" })).toEqual([treeKey]);
	});

	it("splits a semicolon-delimited root list the way execution does", () => {
		const srcKey = keys(srcDir)[1];
		const otherKey = keys(otherDir)[1];

		// Execution fans `a;b` into two roots; keying the unsplit string would report nothing and
		// leave the search auto-allowed, so both roots are keyed.
		expect(grep.approvalCacheTargets?.({ pattern: "hello", path: "src;other" })).toEqual([srcKey, otherKey]);
		expect(glob.approvalCacheTargets?.({ path: "src/**/*.txt;other/**/*.txt" })).toEqual([srcKey, otherKey]);
		// A root that exists literally keeps its own key beside the split parts.
		expect(grep.approvalCacheTargets?.({ pattern: "hello", path: "src;missing" })).toEqual([srcKey]);
	});

	it("reports a file root as the file key a read of it would mint", () => {
		const fileKey = approvalTargetKey(cwd, "src/notes.txt")!;

		expect(grep.approvalCacheTargets?.({ pattern: "hello", path: "src/notes.txt" })).toEqual([fileKey]);
		expect(glob.approvalCacheTargets?.({ path: "src/notes.txt" })).toEqual([fileKey]);
		// A line-range selector is peeled, so a ranged search shares the one file key.
		expect(grep.approvalCacheTargets?.({ pattern: "hello", path: "src/notes.txt:1-2" })).toEqual([fileKey]);
	});

	it("reports every distinct root of a multi-root call, in order", () => {
		expect(grep.approvalCacheTargets?.({ pattern: "hello", path: ["src", "src/notes.txt", "src"] })).toEqual([
			keys(srcDir)[1],
			approvalTargetKey(cwd, "src/notes.txt")!,
		]);
		// `paths` is the legacy alias the approval tier already reads.
		expect(grep.approvalCacheTargets?.({ pattern: "hello", paths: "src" })).toEqual([keys(srcDir)[1]]);
	});

	it("falls back to the session cwd with no path, and reports nothing unusable", () => {
		const cwdTreeKey = keys(cwd)[1];

		// No path argument: both tools search the session cwd recursively, so that is the target.
		expect(grep.approvalCacheTargets?.({ pattern: "hello" })).toEqual([cwdTreeKey]);
		expect(glob.approvalCacheTargets?.({ path: "*.txt" })).toEqual([cwdTreeKey]);
		// Public web contents are public already: nothing to approve, nothing to remember.
		expect(grep.approvalCacheTargets?.({ pattern: "hello", path: "https://example.com/a.txt" })).toBeUndefined();
		expect(glob.approvalCacheTargets?.({ path: "https://example.com/*.txt" })).toBeUndefined();
		// A root nothing occupies is not worth a grant.
		expect(grep.approvalCacheTargets?.({ pattern: "hello", path: "missing/nothing.txt" })).toBeUndefined();
		expect(glob.approvalCacheTargets?.({ path: "missing/**" })).toBeUndefined();
		// An internal URL keeps the normalized form a read of the same resource mints.
		expect(grep.approvalCacheTargets?.({ pattern: "hello", path: "local://notes/a.md" })).toEqual([
			"local://notes/a.md",
		]);
		expect(glob.approvalCacheTargets?.({ path: "local://notes" })).toEqual(["local://notes"]);
	});

	it("gates a private host written as an absolute name like its relative form", () => {
		const read = new ReadTool(createToolSession(cwd));

		// DNS resolves `intranet.` and `localhost.` to the same hosts as `intranet` and `localhost`,
		// so the trailing dot must not turn a private target into an ungated public one.
		for (const url of ["http://intranet./a.txt", "http://localhost.:8080/a.txt", "http://db.corp.internal./a.txt"]) {
			expect(read.approvalCacheTargets({ path: url })).toEqual([url]);
			expect(grep.approvalCacheTargets?.({ pattern: "hello", path: url })).toEqual([url]);
			expect(cached(read, { path: url })).toBe("prompt");
		}
		const globArgs = { path: "http://intranet./*.txt" };
		expect(cached(glob, globArgs)).toBe("prompt");
		// A public host stays public when written as an absolute name.
		expect(read.approvalCacheTargets({ path: "https://example.com./a.txt" })).toBeUndefined();
	});

	it("prompts until the reported key is granted, under always-ask-cached", () => {
		const grepArgs = { pattern: "hello", path: "src" };
		const globArgs = { path: "src/**/*.txt" };

		expect(evaluateCached(grep, grepArgs)).toMatchObject({
			action: "prompt",
			tier: "read",
			source: "mode",
		});
		expect(cached(glob, globArgs)).toBe("prompt");

		// A folder grant covers the folder's own entries, which is one level — not a recursive
		// search that reads below its subfolders.
		const folderGrant = readTierGrants([approvalDirectoryKey(srcDir)]);
		expect(cached(grep, grepArgs, folderGrant)).toBe("prompt");
		expect(cached(glob, globArgs, folderGrant)).toBe("prompt");
		expect(cached(glob, { path: "src/*.txt" }, folderGrant)).toBe("approve");
		// It reaches a file search inside the folder too.
		expect(cached(glob, { path: "src/notes.txt" }, folderGrant)).toBe("approve");
		// The tree grant the search's own prompt records is what silences a recursive search.
		const treeGrant = readTierGrants([keys(srcDir)[1]]);
		expect(cached(grep, grepArgs, treeGrant)).toBe("approve");
		expect(cached(glob, globArgs, treeGrant)).toBe("approve");

		// A grant for a different folder never covers this search.
		const elsewhere = readTierGrants([approvalDirectoryKey(otherDir)]);
		expect(cached(grep, grepArgs, elsewhere)).toBe("prompt");
		expect(cached(glob, globArgs, elsewhere)).toBe("prompt");
	});

	it("covers a later glob with the folder grant recorded from a grep", () => {
		const isolatedAgentDir = TempDir.createSync("@omp-search-approval-agent-");
		try {
			const grepArgs = { pattern: "hello", path: "src" };
			const folderKey = approvalDirectoryKey(srcDir);
			const decision = evaluateCached(grep, grepArgs, [], {
				sessionId: "s1",
				explicitAgentDir: isolatedAgentDir.path(),
			});
			const targetOpt = decision.prompt?.options?.find(opt => opt.id === "target");
			expect(targetOpt).toBeDefined();
			const recorded = targetOpt?.grants ?? [];
			permissionService.recordGrants("s1", recorded, undefined, isolatedAgentDir.path());

			// The answer that silences the recursive search, plus the folder grant it subsumes.
			const activeTargets = permissionService
				.listGrants("s1", undefined, isolatedAgentDir.path())
				.map(g => String(g.fact.target))
				.sort();
			expect(activeTargets).toEqual([folderKey, approvalTreeSearchKey(folderKey)].sort());

			expect(
				cached(glob, { path: "src/**/*.txt" }, [], { sessionId: "s1", explicitAgentDir: isolatedAgentDir.path() }),
			).toBe("approve");
			// The same grant covers a search of one file inside the folder.
			expect(
				cached(grep, { pattern: "hello", path: "src/notes.txt" }, [], {
					sessionId: "s1",
					explicitAgentDir: isolatedAgentDir.path(),
				}),
			).toBe("approve");
		} finally {
			isolatedAgentDir.removeSync();
		}
	});
	it("keys ast_grep roots like grep, so it cannot read past a read prompt", () => {
		const astGrep = new AstGrepTool(createToolSession(cwd));
		expect(astGrep.approvalCacheTargets?.({ pat: "$X", path: "src" })).toEqual([keys(srcDir)[1]]);
		expect(cached(astGrep, { pat: "$X", path: "src" })).toBe("prompt");
	});
});
