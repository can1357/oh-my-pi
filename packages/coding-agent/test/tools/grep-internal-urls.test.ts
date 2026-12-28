import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as capability from "@oh-my-pi/pi-coding-agent/capability";
import type { CapabilityResult } from "@oh-my-pi/pi-coding-agent/capability/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resetActiveSkillsForTests, setActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import {
	type InternalResource,
	type InternalUrl,
	InternalUrlRouter,
	LocalProtocolHandler,
	sessionResolveContext,
} from "@oh-my-pi/pi-coding-agent/internal-urls";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { cfgCompactionExperimentalContextManagement } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import * as sshFileTransfer from "@oh-my-pi/pi-coding-agent/ssh/file-transfer";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { formatOutputNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { cfgReadSummarizeEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { ShellFsOp } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { AstGrepTool } from "../../src/tools/ast-grep";
import { GlobTool } from "../../src/tools/glob";
import { GrepTool } from "../../src/tools/grep";

function getResultText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(c => c.type === "text")
		.map(c => c.text ?? "")
		.join("\n");
}

/** Registers a `virtual://` scheme serving `docs` by name, with no backing file. */
function registerVirtualDocs(docs: Record<string, string>): void {
	InternalUrlRouter.instance().register({
		scheme: "virtual",
		spec: { backing: "virtual", selectors: "lines", immutable: true },
		async resolve(url: InternalUrl): Promise<InternalResource> {
			const host = url.rawHost || url.hostname;
			const pathname = url.rawPathname ?? url.pathname;
			const name = host ? (pathname && pathname !== "/" ? host + pathname : host) : "";
			const content = name
				? docs[name]
				: Object.keys(docs)
						.map(key => `- virtual://${key}`)
						.join("\n");
			if (content === undefined) throw new Error(`Virtual doc not found: ${name}`);
			return { url: url.href, content, contentType: "text/plain", size: Buffer.byteLength(content, "utf-8") };
		},
	});
}

/** No SSH hosts configured: ssh:// targets fall through to the mocked file transfer. */
function noSshCapabilities(): void {
	vi.spyOn(capability, "loadCapability").mockResolvedValue({
		items: [],
		all: [],
		warnings: [],
		providers: [],
	} as CapabilityResult<unknown>);
}

describe("GrepTool internal URL resolution", () => {
	let tmpDir: string;
	let artifactsDir: string;
	let localRoot: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "grep-test-"));
		artifactsDir = path.join(tmpDir, "artifacts");
		localRoot = path.join(artifactsDir, "local");
		await fs.mkdir(localRoot, { recursive: true });

		AgentRegistry.resetGlobalForTests();
		LocalProtocolHandler.resetOverrideForTests();
		InternalUrlRouter.resetForTests();
		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });

		// A synthetic main session whose artifacts dir derives from its sessionFile (sessionFile.slice(0,-6)).
		AgentRegistry.global().register({
			id: "test-main",
			displayName: "test",
			kind: "main",
			session: null,
			sessionFile: `${artifactsDir}.jsonl`,
		});
	});

	afterEach(async () => {
		await removeWithRetries(tmpDir);
		AgentRegistry.resetGlobalForTests();
		LocalProtocolHandler.resetOverrideForTests();
		InternalUrlRouter.resetForTests();
		resetActiveSkillsForTests();
		vi.restoreAllMocks();
	});

	function createSession(overrides: Partial<ToolSession> = {}): ToolSession {
		return {
			cwd: tmpDir,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "edit.mode": "hashline", "grep.contextBefore": 0, "grep.contextAfter": 0 }),
			...overrides,
		};
	}

	/** Writes `files` (relative path → content) under `root`, creating directories. */
	async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
		for (const name in files) await Bun.write(path.join(root, name), files[name]!);
	}

	async function grep(pattern: string, target: string, session = createSession()) {
		const result = await new GrepTool(session).execute("grep", { pattern, path: target });
		return { text: getResultText(result), details: result.details };
	}

	it("greps a Git revision tree with one repository and revision lookup and one read per blob", async () => {
		await $`git init -q -b main`.cwd(tmpDir).quiet();
		await writeFiles(tmpDir, {
			"docs/a.txt": "top needle\n",
			"docs/b.txt": "no match\n",
			"docs/nested/c.txt": "nested needle\n",
			"docs/nested/deep/d.txt": "deep needle\n",
		});
		await $`git add docs`.cwd(tmpDir).quiet();
		await $`git -c user.name=Test -c user.email=test@example.com commit -qm fixture`.cwd(tmpDir).quiet();
		const repo = vcs.requireGit(tmpDir);
		const open = vi.spyOn(vcs, "git").mockReturnValue(repo);
		const ref = vi.spyOn(repo, "resolveRef");
		const blob = vi.spyOn(repo, "readTreeBlob");
		const root = "git://show/HEAD:docs";
		const all = await grep("needle", root);
		expect(all.details?.files?.sort()).toEqual([
			`${root}/a.txt`,
			`${root}/nested/c.txt`,
			`${root}/nested/deep/d.txt`,
		]);
		for (const match of ["top needle", "nested needle", "deep needle"]) expect(all.text).toContain(match);
		// With default gitignore enabled, native walk may also probe git://.git and git://.jj at the scheme root once.
		expect(open.mock.calls.length).toBeLessThanOrEqual(3);
		expect(ref.mock.calls.filter(call => call[0] === "HEAD")).toHaveLength(1);
		expect(blob.mock.calls.map(call => call[1]).sort()).toEqual([
			"docs/a.txt",
			"docs/b.txt",
			"docs/nested/c.txt",
			"docs/nested/deep/d.txt",
		]);

		open.mockClear();
		ref.mockClear();
		blob.mockClear();
		const shallowResult = await new GrepTool(createSession()).execute("grep", {
			pattern: "needle",
			path: `${root}/*.txt`,
			gitignore: false,
		});
		const shallow = { text: getResultText(shallowResult), details: shallowResult.details };
		expect(shallow.details?.files).toEqual([`${root}/a.txt`]);
		expect(shallow.text).toContain("top needle");
		expect(shallow.text).not.toContain("deep needle");
		expect(open).toHaveBeenCalledTimes(1);
		expect(ref).toHaveBeenCalledTimes(1);
		expect(blob.mock.calls.map(call => call[1]).sort()).toEqual(["docs/a.txt", "docs/b.txt"]);
	});

	it("says when an invalid regex was searched as literal text, with or without matches", async () => {
		const pattern = "Nothing selected|++attempt";
		const notice = "[Invalid regex (repetition operator missing expression); searched as literal text]";
		await Bun.write(path.join(tmpDir, "notes.txt"), "Nothing selected\n");
		const none = await grep(pattern, "notes.txt");
		expect(none.details?.matchCount).toBe(0);
		expect(none.text).toContain(notice);

		registerVirtualDocs({ "one.md": `one ${pattern}\n`, "two.md": `two ${pattern}\n` });
		const some = await grep(pattern, "virtual://one.md;virtual://two.md");
		expect(some.details?.matchCount).toBe(2);
		expect(some.text.split(notice)).toHaveLength(2);
	});

	async function glob(target: string, session = createSession()) {
		const result = await new GlobTool(session).execute("glob", { path: target });
		return { text: getResultText(result), details: result.details };
	}

	async function registerSkillDirectory(): Promise<string> {
		const skillDir = path.join(tmpDir, "skills", "demo");
		await writeFiles(skillDir, {
			"SKILL.md": "# Demo\n",
			"references/index.md": "install needle\n",
			"references/docs/guide.md": "deep needle\n",
		});
		setActiveSkills([skillOf(skillDir)]);
		return skillDir;
	}

	function skillOf(skillDir: string) {
		return {
			name: "demo",
			description: "demo skill",
			filePath: path.join(skillDir, "SKILL.md"),
			baseDir: skillDir,
			source: "test",
		};
	}

	it("lists skill:// directory subpaths through the read tool", async () => {
		const skillDir = await registerSkillDirectory();
		const result = await new ReadTool(createSession()).execute("read", { path: "skill://demo/references" });
		const text = getResultText(result);
		expect(text).toContain("index.md");
		expect(text).toContain("docs/");
		expect(result.details?.resolvedPath).toBe(path.join(skillDir, "references"));
	});

	it("resolves skill:// through session skills when active skill globals are empty", async () => {
		const skillDir = await registerSkillDirectory();
		resetActiveSkillsForTests();
		const result = await new ReadTool(createSession({ skills: [skillOf(skillDir)] })).execute("read", {
			path: "skill://demo",
		});
		expect(getResultText(result)).toContain("# Demo");
		expect(result.details?.resolvedPath).toBe(path.join(skillDir, "SKILL.md"));
	});

	it.each(["skill://demo/references", "skill://demo"])("walks %s for search and find", async target => {
		await registerSkillDirectory();
		const session = createSession({ hasEditTool: true });
		const { text } = await grep("deep needle", target, session);
		expect(text).toContain("deep needle");
		expect(text).not.toMatch(/^\[[^#\r\n]+#[0-9A-F]{4}\]$/m);
		expect((await glob(target, session)).text).toContain("guide.md");
	});

	it("reports a glob in a skill:// name through the nameless skill root's error", async () => {
		await registerSkillDirectory();
		for (const tool of [new GlobTool(createSession()), new GrepTool(createSession())]) {
			await expect(tool.execute("id-glob", { pattern: "needle", path: "skill://*/SKILL.md" })).rejects.toThrow(
				"skill:// URL requires a skill name",
			);
		}
	});

	it("keeps hashlines on mutable files when mixed with immutable skill:// inputs", async () => {
		await registerSkillDirectory();
		await Bun.write(path.join(tmpDir, "mixed.txt"), "mixed needle line\n");
		const { text } = await grep(
			"needle",
			JSON.stringify(["skill://demo/references/index.md", "mixed.txt"]),
			createSession({ hasEditTool: true }),
		);
		expect(text).toMatch(/^# mixed\.txt#[0-9A-F]{4}/m);
		expect(text).toMatch(/^\*\d+:.*mixed needle/m);
	});

	it("greps the caller-bound full current branch without materializing a session file", async () => {
		const settings = Settings.isolated({ "grep.contextBefore": 0, "grep.contextAfter": 0 });
		cfgCompactionExperimentalContextManagement.set(settings, true);
		const branch = [
			{
				type: "message",
				id: "compacted-source",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: { role: "user", content: "searchable pre-compaction needle", timestamp: 1 },
			},
		] as unknown as SessionEntry[];
		const sessionManager = {
			getBranch: () => branch,
			getSessionId: () => "grep-current-session",
		} as unknown as NonNullable<ToolSession["sessionManager"]>;
		const session = createSession({ settings, getSessionId: () => "grep-current-session", sessionManager });
		expect((await grep("pre-compaction needle", "history://current/full", session)).text).toContain(
			"searchable pre-compaction needle",
		);
	});

	it("searches every spill named in a semicolon-delimited local:// list (issue #14091)", async () => {
		await writeFiles(localRoot, { "44.log": "alpha needle\n", "43.log": "beta needle\n" });
		const { text } = await grep("needle", "local://44.log;local://43.log");
		for (const part of ["44.log", "43.log", "alpha needle", "beta needle"]) expect(text).toContain(part);
	});

	it("searches and globs a mixed internal URL and local path semicolon list", async () => {
		await writeFiles(localRoot, { "1.log": "spill needle\n", "PLAN.md": "# Plan\n" });
		await Bun.write(path.join(tmpDir, "notes.txt"), "local needle\n");

		const { text } = await grep("needle", "local://1.log;notes.txt");
		for (const part of ["1.log", "spill needle", "notes.txt", "local needle"]) expect(text).toContain(part);
		expect(text).not.toContain("1.log;notes.txt");

		const globbed = (await glob("local://PLAN.md;notes.txt")).text;
		expect(globbed).toContain("PLAN.md");
		expect(globbed).toContain("notes.txt");
		expect(globbed).not.toContain("local://PLAN.md;notes.txt");
	});

	it("splits a URL-first semicolon list followed by a host glob for find and search", async () => {
		await writeFiles(localRoot, { "notes.md": "local needle\n" });
		await writeFiles(tmpDir, { "src/example.ts": "host needle\n" });
		const globbed = (await glob("local://notes.md;src/*.ts")).text;
		expect(globbed).toContain("notes.md");
		expect(globbed).toContain("example.ts");
		const { text } = await grep("needle", "local://notes.md;src/*.ts");
		expect(text).toContain("local needle");
		expect(text).toContain("host needle");
	});

	it("reports a missing host path after a URL-first semicolon entry", async () => {
		await writeFiles(localRoot, { "notes.md": "# Notes\n" });
		const { text, details } = await glob("local://notes.md;missing");
		expect(text).toContain("notes.md");
		expect(text).toContain("Skipped missing paths: missing");
		expect(details?.missingPaths).toEqual(["missing"]);
	});

	it("keeps a single internal URL with a semicolon in its path whole", async () => {
		await writeFiles(localRoot, { "report;": "semicolon needle\n", report: "plain needle\n" });
		const local = (await grep("needle", "local://report;")).text;
		expect(local).toContain("semicolon needle");
		expect(local).not.toContain("plain needle");

		registerVirtualDocs({ "report;version:abc": "opaque needle\n", report: "plain needle\n" });
		const opaque = (await grep("needle", "virtual://report;version:abc")).text;
		expect(opaque).toContain("opaque needle");
		expect(opaque).not.toContain("plain needle");
	});

	it("retains line-range selectors on a semicolon-containing URL in search", async () => {
		await writeFiles(localRoot, {
			"report;version.md": "first needle\nsecond needle\nthird needle\n",
			report: "wrong report needle\n",
		});
		await Bun.write(path.join(tmpDir, "version.md"), "wrong line 1\nwrong host needle\n");
		const { text } = await grep("needle", "local://report;version.md:2-2");
		expect(text).toContain("second needle");
		for (const part of ["first needle", "third needle", "wrong report needle", "wrong host needle"]) {
			expect(text).not.toContain(part);
		}
	});

	it("preserves globs rooted in an existing semicolon-containing URL directory for find and search", async () => {
		await writeFiles(localRoot, {
			"reports;old/archived.md": "archived needle\n",
			"reports;old/notes.txt": "ignored text needle\n",
			"reports/decoy.md": "decoy report needle\n",
		});
		await writeFiles(tmpDir, { "old/decoy.md": "decoy host needle\n" });
		expect((await glob("local://reports;old/*.md")).details?.files).toEqual(["local://reports;old/archived.md"]);
		const { text, details } = await grep("needle", "local://reports;old/*.md");
		expect(details?.files).toEqual(["local://reports;old/archived.md"]);
		expect(text).toContain("archived needle");
		expect(text).not.toContain("ignored text needle");
		expect(text).not.toContain("decoy");
	});

	it("preserves ssh:// permission and file-size errors instead of splitting on a semicolon", async () => {
		noSshCapabilities();
		await Bun.write(path.join(tmpDir, "version.md"), "wrong host needle\n");
		vi.spyOn(sshFileTransfer, "statRemotePath").mockResolvedValue("file");
		const wrong = { bytes: new TextEncoder().encode("wrong remote needle\n"), truncated: false };
		const readSpy = vi.spyOn(sshFileTransfer, "readRemoteFile");
		const target = "ssh://h/report;version.md";
		for (const [answer, error] of [
			[
				async () => {
					throw new Error("head: cannot open '/report;version.md' for reading: Permission denied");
				},
				/Permission denied/i,
			],
			[async () => ({ bytes: new Uint8Array(1024 * 1024), truncated: true }), /1 MiB/],
		] as const) {
			readSpy.mockImplementation(async (_target, remotePath) =>
				remotePath === "/report;version.md" ? answer() : wrong,
			);
			await expect(grep("needle", target)).rejects.toThrow(error);
			await expect(glob(target)).rejects.toThrow(error);
			expect(readSpy).not.toHaveBeenCalledWith(expect.anything(), "/report", expect.anything());
		}
	});

	it("splits a missing agent result field from a following local file instead of searching null", async () => {
		await Bun.write(
			path.join(artifactsDir, "worker.md"),
			JSON.stringify({ report: "agent report needle", "report;version": "kept semicolon needle", empty: null }),
		);
		await Bun.write(path.join(tmpDir, "README.md"), "readme needle\n");

		const listed = (await grep("needle", "agent://worker/report;README.md")).text;
		expect(listed).toContain("agent report needle");
		expect(listed).toContain("readme needle");

		const kept = (await grep("needle", "agent://worker/report;version")).text;
		expect(kept).toContain("kept semicolon needle");
		expect(kept).not.toContain("agent report needle");

		expect((await grep("null", "agent://worker/empty")).text).toContain("null");
	});

	it("reads and searches a missing agent field as the null sentinel", async () => {
		await Bun.write(path.join(artifactsDir, "worker.md"), JSON.stringify({ report: "agent report needle" }));
		const session = createSession();
		const filesystem = new InternalUrlFilesystem({ context: sessionResolveContext(session), tier: "read" });
		const opened = await filesystem.handle({
			op: ShellFsOp.Open,
			path: "agent://worker/missing",
			open: { read: true, write: false, append: false, truncate: false, create: false, createNew: false },
		});
		expect(opened.error).toBeUndefined();
		if (opened.handle === undefined) throw new Error("open returned no handle");
		const read = await filesystem.handle({ op: ShellFsOp.Read, handle: opened.handle, offset: 0n, length: 16 });
		await filesystem.handle({ op: ShellFsOp.Close, handle: opened.handle });
		expect(new TextDecoder().decode(read.data)).toBe("null");

		const { text } = await grep("null", "agent://worker/missing", session);
		expect(text).toContain("null");
		expect(text).not.toContain("JSON path not found");
	});

	it("searches virtual internal URL content without a backing file, honoring line ranges", async () => {
		registerVirtualDocs({ "doc.md": "needle outside range\nmiddle line\nneedle inside range\n" });
		const whole = await grep("needle", "virtual://doc.md");
		expect(whole.text).toContain("needle outside range");
		expect(whole.details?.files).toEqual(["virtual://doc.md"]);

		const ranged = (await grep("needle", "virtual://doc.md:3-3")).text;
		expect(ranged).toContain("needle inside range");
		expect(ranged).not.toContain("needle outside range");
	});

	it("keeps in-range virtual matches that fall after the result cap (ranged probe)", async () => {
		// >INTERNAL_TOTAL_CAP (2000) matching lines precede the selected range; the
		// native probe must not stop at the cap before range filtering.
		registerVirtualDocs({ "big.md": `${Array.from({ length: 2100 }, (_, i) => `needle ${i + 1}`).join("\n")}\n` });
		expect((await grep("needle", "virtual://big.md:2090-2100")).text).toContain("needle 2095");
	});

	it("truncates a multibyte virtual match by UTF-8 bytes and labels the notice bytes", async () => {
		// Regression for #10888: "needle " + "é"*300 is 307 chars but 607 bytes; the 512-byte cap trims it.
		registerVirtualDocs({ "mb.md": `needle ${"é".repeat(300)}\n` });
		const { text, details } = await grep("needle", "virtual://mb.md");
		expect((text.match(/é/g) ?? []).length).toBeLessThan(300);
		expect(details?.meta?.limits?.columnTruncated).toEqual({ maxColumn: 512, unit: "bytes" });
		expect(formatOutputNotice(details?.meta)).toContain("Some lines truncated to 512 bytes");
	});

	it("windows a long line around a match far into it, also for a cross-line look-ahead", async () => {
		registerVirtualDocs({
			"long.md": `${"a".repeat(12_000)}deadline [s120]${"b".repeat(2_400)}\n`,
			"ahead.md": `${"a".repeat(12_000)}needle\nend\n`,
		});
		const { text, details } = await grep("deadline \\[s120\\]", "virtual://long.md");
		expect(text).toMatch(/\.\.\.a+deadline \[s120\]b+\.\.\. \[col 12001\]/);
		expect(details?.meta?.limits?.columnTruncated).toEqual({ maxColumn: 512, unit: "bytes" });
		expect((await grep("needle(?=\\nend)", "virtual://ahead.md")).text).toMatch(/\.\.\.a+needle \[col 12001\]/);
	});

	it("emits forward-only, deduplicated context lines for adjacent virtual matches", async () => {
		registerVirtualDocs({ "doc.md": "l1\nneedle a\nl3\nneedle b\nl5\nl6\nl7\nl8\n" });
		const session = createSession({
			settings: Settings.isolated({ "grep.contextBefore": 1, "grep.contextAfter": 3 }),
		});
		const lineNumbers = (await grep("needle", "virtual://doc.md", session)).text
			.split("\n")
			.map(line => /^[* ](\d+)\|/.exec(line)?.[1])
			.filter((n): n is string => n !== undefined)
			.map(Number);
		expect(lineNumbers.length).toBeGreaterThan(0);
		for (let i = 1; i < lineNumbers.length; i++) expect(lineNumbers[i]).toBeGreaterThan(lineNumbers[i - 1]);
		// Context between the two matches appears exactly once.
		expect(lineNumbers.filter(n => n === 3)).toHaveLength(1);
	});

	it("matches an RE2 inline-flag pattern on a virtual resource and across mixed local and virtual scopes", async () => {
		await Bun.write(path.join(tmpDir, "local.txt"), "needle local\n");
		registerVirtualDocs({ "doc.md": "needle virtual\n" });
		expect((await grep("(?i)NEEDLE", "virtual://doc.md")).text).toContain("needle virtual");
		const { text } = await grep("(?i)NEEDLE", `${path.join(tmpDir, "local.txt")}; virtual://doc.md`);
		expect(text).toContain("needle local");
		expect(text).toContain("needle virtual");
	});

	it("rejects malformed selector compounds on internal URLs in search and read alike", async () => {
		// Search cannot filter by a tail, so `:-10` is rejected there; read accepts it.
		for (const target of ["local://5.log:-10", "local://5.log:1-1:-10"]) {
			await expect(grep("needle", target)).rejects.toThrow(/invalid selector/i);
		}
		// Multi-range compounds and a `conflicts` chunk in a range compound (only `raw` is valid); read rejects these
		// before resolving the resource, so local://5.log need not exist.
		const read = new ReadTool(createSession());
		for (const target of ["local://5.log:1-1:1-2", "local://5.log:conflicts:1-1"]) {
			await expect(grep("needle", target)).rejects.toThrow(/invalid selector/i);
			await expect(read.execute("read", { path: target })).rejects.toThrow(/invalid selector/i);
		}
		await expect(read.execute("read", { path: "local://5.log:-10-3" })).rejects.toThrow(/invalid selector/i);
	});

	it("greps and globs omp:// documentation by URL without edit anchors", async () => {
		const root = (await grep("Grep file contents with a regex across files", "omp://")).text;
		expect(root).toContain("# omp://tools/grep.md");
		expect(root).toContain("Grep file contents with a regex across files");

		const { text, details } = await grep(
			"Read files, directories, archives",
			"omp://tools",
			createSession({ hasEditTool: true }),
		);
		expect(details?.files).toContain("omp://tools/read.md");
		expect(text).toContain("Read files, directories, archives");
		expect(text).not.toMatch(/omp:\/\/tools\/read\.md#[0-9A-F]{4}/);

		const globbed = (await glob("omp://tools/*.md")).text;
		expect(globbed).toContain("omp://tools/read.md");
		expect(globbed).toContain("omp://tools/grep.md");
	});

	it("resolves local:// URLs before file-name lookup", async () => {
		await writeFiles(localRoot, { "PLAN.md": "# Plan\n" });
		expect((await glob("local://PLAN.md")).text).toContain("PLAN.md");
	});

	it("walks local:// directory subpaths for read and find", async () => {
		await writeFiles(localRoot, { "notes/PLAN.md": "# Plan\n" });
		const session = createSession({ hasEditTool: true });
		const readText = getResultText(await new ReadTool(session).execute("read", { path: "local://notes" }));
		expect(readText).toContain("PLAN.md");
		// Directory listings must stay immutable so hashline edit anchors never key on a directory path.
		expect(readText).not.toMatch(/^\[[^#\r\n]+#[0-9A-F]{4}\]$/m);
		expect((await InternalUrlRouter.instance().resolve("local://notes")).immutable).toBe(true);
		expect((await glob("local://notes", session)).text).toContain("PLAN.md");
	});

	it("keeps hashline anchors when searching mutable local:// sources", async () => {
		await writeFiles(localRoot, { "plan.md": "alpha line\nbeta needle line\ngamma line\n" });
		const { text } = await grep("needle", "local://plan.md", createSession({ hasEditTool: true }));
		expect(text).toMatch(/^\[[^#\r\n]+#[0-9A-F]{4}\]$/m);
		expect(text).toMatch(/^\*\d+:.*needle/m);
	});

	it("accepts the single-slash local:/ spelling in find and search like read, selectors included", async () => {
		await writeFiles(localRoot, {
			"notes/plan.md": "beta needle line\n",
			"notes.md": "first needle\nsecond needle\n",
		});
		expect((await glob("local:/notes")).text).toContain("plan.md");
		expect((await grep("needle", "local:/notes/plan.md")).text).toContain("beta needle line");
		const ranged = (await grep("needle", "local:/notes.md:2-2")).text;
		expect(ranged).toContain("second needle");
		expect(ranged).not.toContain("first needle");
	});

	it("greps a local:// directory, naming hits by URL with anchors on the backing file", async () => {
		await writeFiles(localRoot, { "notes/a b.md": "alpha\nbeta needle\n", "notes/c.txt": "no match\n" });
		const { text, details } = await grep("needle", "local://notes", createSession({ hasEditTool: true }));
		// Raw entry names come back percent-encoded, exactly as `read` accepts them.
		expect(details?.files).toEqual(["local://notes/a%20b.md"]);
		expect(text).toMatch(/local:\/\/notes\/a%20b\.md#[0-9A-F]{4}/);
		expect(text).toMatch(/^\*\d+:.*beta needle/m);
	});

	it("searches a local:// directory listed beside a `!glob` exclusion", async () => {
		await writeFiles(localRoot, { "notes/a.md": "kept needle\n", "notes/a.test.md": "excluded needle\n" });
		expect((await grep("needle", "local://notes;!*.test.md")).details?.files).toEqual(["local://notes/a.md"]);
	});

	it("runs ast_grep over a local:// file", async () => {
		await writeFiles(localRoot, { "util.ts": "export function greet() {\n\treturn 1;\n}\n" });
		const result = await new AstGrepTool(createSession()).execute("ast-local", {
			pat: "function $NAME() { $$$BODY }",
			path: "local://util.ts",
		});
		expect(result.details?.files).toEqual(["local://util.ts"]);
		expect(getResultText(result)).toContain("function greet()");
	});

	it("expands a glob in the first local:// segment for find and search", async () => {
		await writeFiles(localRoot, { "draft-plan.md": "gamma needle\n", "notes.txt": "gamma needle\n" });
		for (const { text } of [await glob("local://*.md"), await grep("needle", "local://*.md")]) {
			expect(text).toContain("draft-plan.md");
			expect(text).not.toContain("notes.txt");
		}
	});

	it("read local://<name>:<sel> honors URL selector even when a sibling literal `<name>:<sel>` file exists (issue #4618)", async () => {
		await writeFiles(localRoot, {
			"notes.md": `${Array.from({ length: 10 }, (_, i) => `url-target line ${i + 1}`).join("\n")}\n`,
			"notes.md:1-2": "sibling literal shadow\n",
		});
		const session = createSession({ hasEditTool: true });
		cfgReadSummarizeEnabled.set(session.settings, false);
		const text = getResultText(await new ReadTool(session).execute("read", { path: "local://notes.md:1-2" }));
		expect(text).toContain("url-target line 1");
		expect(text).toContain("url-target line 2");
		expect(text).not.toContain("sibling literal shadow");
	});

	it("reports 'No more results' instead of 'No matches found' when skip is past the end", async () => {
		await writeFiles(tmpDir, { "a.txt": "needle in a\n", "b.txt": "needle in b\n" });
		const result = await new GrepTool(createSession()).execute("skip", { pattern: "needle", path: ".", skip: 5 });
		const text = getResultText(result);
		expect(text).toContain("No more results");
		expect(text).toContain("2 files total");
		expect(text).not.toContain("No matches found");
	});

	it("refuses to search a directory listing that has no backing local path", async () => {
		// A directory resource with no sourcePath (e.g. a remote ssh:// listing) must
		// not be grepped — its listing text is not the directory's contents.
		InternalUrlRouter.instance().register({
			scheme: "dirstub",
			spec: { backing: "virtual", selectors: "none", immutable: true },
			async resolve(url: InternalUrl): Promise<InternalResource> {
				return { url: url.href, content: "sub/\nfile.txt", contentType: "text/plain", isDirectory: true };
			},
		});
		// Unix natives surface the real errno text; elsewhere the provider message rides along.
		await expect(grep("x", "dirstub://host/dir")).rejects.toThrow(
			/dirstub:\/\/host\/dir(: Operation not supported| lists only through the read tool)/,
		);
	});

	it("rejects an ssh:// directory in search without draining a remote listing", async () => {
		noSshCapabilities();
		vi.spyOn(sshFileTransfer, "readRemoteFile").mockRejectedValue(new Error("Is a directory"));
		vi.spyOn(sshFileTransfer, "statRemotePath").mockResolvedValue("directory");
		// Unreadable directories still fail; their rendered listing text must never become a searchable document.
		const listSpy = vi.spyOn(sshFileTransfer, "listRemoteDir").mockRejectedValue(new Error("Permission denied"));
		await expect(grep("x", "ssh://h/etc")).rejects.toThrow(/Permission denied|Input\/output error/i);
		expect(listSpy).toHaveBeenCalledTimes(1);
	});

	it("searches an IPv6 ssh:// file instead of rejecting the brackets as a glob", async () => {
		noSshCapabilities();
		vi.spyOn(sshFileTransfer, "statRemotePath").mockResolvedValue("file");
		vi.spyOn(sshFileTransfer, "readRemoteFile").mockResolvedValue({
			bytes: new TextEncoder().encode("needle here\n"),
			truncated: false,
		});
		expect((await grep("needle", "ssh://[::1]/etc/hosts")).text).toContain("needle");
	});
});
