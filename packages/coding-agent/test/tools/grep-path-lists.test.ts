import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import type { SessionTreeNode } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { ToolChoiceQueue } from "@oh-my-pi/pi-coding-agent/session/tool-choice-queue";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { ToolCall } from "../../src/ui/transcript/tool-block";
import { toolCallText } from "../helpers/tool-text";
import { renderTreeSelector } from "../helpers/tree-selector";

const restoreTheme = currentTheme();
const tempDirs: string[] = [];
let tempDir: string;

function createTestSession(cwd: string, overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"edit.mode": "hashline",
			"astGrep.enabled": true,
			"astEdit.enabled": true,
			"tools.commands": false,
		}),
		...overrides,
	};
}

interface RunResult {
	text: string;
	details: Record<string, unknown>;
}

/** Runs builtin tool `name` once in `cwd` (the shared fixture by default). */
async function run(
	name: string,
	args: Record<string, unknown>,
	cwd = tempDir,
	overrides: Partial<ToolSession> = {},
): Promise<RunResult> {
	const [tool] = await createTools(createTestSession(cwd, overrides), [name]);
	if (tool?.name !== name) throw new Error(`Missing ${name} tool`);
	const result = await tool.execute(name, args);
	const text = result.content
		.filter(entry => entry.type === "text")
		.map(entry => entry.text ?? "")
		.join("\n");
	return { text, details: (result.details ?? {}) as Record<string, unknown> };
}

async function freshDir(files: Record<string, string> = {}): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "search-path-lists-"));
	tempDirs.push(dir);
	for (const name in files) await Bun.write(path.join(dir, name), files[name]!);
	return dir;
}

const TARGETS = ["apps", "packages", "phases", "other"] as const;

async function createSearchFixture(): Promise<string> {
	const files: Record<string, string> = { "folder with spaces/note.txt": "space-needle\n" };
	for (const target of TARGETS) {
		files[`${target}/grep.txt`] = `shared-needle ${target}\n`;
		files[`${target}/ast.ts`] = `const providerOptions = {};\nlegacyWrap(${target}Value, ${target}Arg);\n`;
	}
	return freshDir(files);
}

const sectionOf = (dir: string, file: string) =>
	new RegExp(`^# ${dir}\\/\\n## ${file.replace(".", "\\.")}#[0-9A-F]{4}`, "m");

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	tempDir = await createSearchFixture();
});

afterAll(async () => {
	setCurrentTheme(restoreTheme);
	await Promise.all(tempDirs.map(dir => removeWithRetries(dir)));
	resetSettingsForTest();
});

const THREE = ["apps", "packages", "phases"];
const TWO = ["apps", "packages"];

interface ScopeCase {
	path: string;
	dirs: string[];
	scopePath: string;
	files?: string[];
}

describe("tool path arrays", () => {
	it("grep and ast_grep refuse a scope that names the filesystem root", async () => {
		const { root } = path.parse(tempDir);
		for (const [name, args] of [
			["grep", { pattern: "shared-needle", path: `${root}usr/..` }],
			["grep", { pattern: "shared-needle", path: `apps/; ${root}usr/..` }],
			["ast_grep", { pat: "legacyWrap($A, $B)", path: path.relative(tempDir, root) }],
		] as const) {
			await expect(run(name, args)).rejects.toThrow("Refusing to search the filesystem root");
		}
	});

	it("search finds a named NUL-containing file and sanitizes matches and context", async () => {
		await Bun.write(path.join(tempDir, "nul-named.md"), "before\0\x07\nneedle\0\x1b[31m red\x1b[0m\nafter\0\n");
		const { text, details } = await run("grep", { pattern: "needle", path: "nul-named.md" }, tempDir, {
			settings: Settings.isolated({ "grep.contextBefore": 1, "grep.contextAfter": 1 }),
		});
		expect(details.matchCount).toBe(1);
		expect(text).toContain("needle red");
		expect(text).toContain("before");
		expect(text).toContain("after");
		expect(text).not.toMatch(/[\0\x07\x1b]/);
		expect(details.displayContent).not.toMatch(/[\0\x07\x1b]/);
	});

	it("search names skipped binaries that match, alone and beside a named NUL file", async () => {
		await Bun.write(path.join(tempDir, "nul-directory", "f.md"), "needle\n\0\n");
		await Bun.write(path.join(tempDir, "nul-directory", "image.png"), "\x89PNG\0\0 no hit");
		await Bun.write(path.join(tempDir, "nul-named-peer.md"), "needle named\0\n");

		const alone = await run("grep", { pattern: "needle", path: "nul-directory/" });
		expect(alone.details.binaryMatches).toEqual(["nul-directory/f.md"]);
		expect(alone.text).toBe(
			"No matches in text files\nBinary files also match (name one as `path` to search it as text): nul-directory/f.md",
		);

		const mixed = await run("grep", { pattern: "needle", path: "nul-directory/;nul-named-peer.md" });
		expect(mixed.details.matchCount).toBe(1);
		expect(mixed.details.binaryMatches).toEqual(["nul-directory/f.md"]);
		expect(mixed.text).toContain("needle named");
		expect(mixed.text).not.toContain("\0");
	});

	it.each<ScopeCase>([
		{ path: "apps/; packages/; phases/", dirs: THREE, scopePath: "apps/, packages/, phases/" },
		{ path: JSON.stringify(["apps/", "packages/", "phases/"]), dirs: THREE, scopePath: "apps/, packages/, phases/" },
		{ path: "apps; packages; phases", dirs: THREE, scopePath: "apps, packages, phases" },
		{ path: "apps/grep.txt, packages/grep.txt", dirs: TWO, scopePath: "apps/grep.txt, packages/grep.txt" },
		{ path: "apps/grep.txt;packages/grep.txt", dirs: TWO, scopePath: "apps/grep.txt, packages/grep.txt" },
		{ path: "apps/grep.txt packages/grep.txt", dirs: TWO, scopePath: "apps/grep.txt, packages/grep.txt" },
		{ path: '"packages/"', dirs: ["packages"], scopePath: "packages" },
	])("grep scopes `$path` to its entries", async ({ path: scope, dirs, scopePath }) => {
		const { text, details } = await run("grep", { pattern: "shared-needle", path: scope });
		for (const dir of dirs) expect(text).toMatch(sectionOf(dir, "grep.txt"));
		for (const dir of TARGETS as readonly string[]) if (!dirs.includes(dir)) expect(text).not.toContain(dir);
		expect(details.fileCount).toBe(dirs.length);
		expect(details.scopePath).toBe(scopePath);
	});

	it("grep formats absolute in-cwd paths relative to cwd", async () => {
		const { text, details } = await run("grep", { pattern: "shared-needle", path: path.join(tempDir, "apps") });
		expect(text).toMatch(sectionOf("apps", "grep.txt"));
		expect(text).not.toContain(tempDir);
		expect(details.fileCount).toBe(1);
		expect(details.scopePath).toBe("apps");
	});

	it("grep keeps comma-delimited surviving entries when peers are missing", async () => {
		const { text, details } = await run("grep", { pattern: "shared-needle", path: "missing.txt, packages/grep.txt" });
		expect(text).toMatch(/^\[packages\/grep\.txt#[0-9A-F]{4}\]/m);
		expect(text).toContain("Skipped missing paths: missing.txt");
		expect(text).not.toContain("apps");
		expect(details.fileCount).toBe(1);
		expect(details.missingPaths).toEqual(["missing.txt"]);
	});

	it("grep keeps ranged surviving entries and skips missing ranged peers", async () => {
		const dir = await freshDir({ "example.txt": "needle first line\nneedle second line\n" });
		const { text, details } = await run("grep", { pattern: "needle", path: "example.txt:1-1;missing.txt:1-1" }, dir);
		expect(text).toMatch(/\*1[:|]needle first line/);
		expect(text).not.toContain("needle second line");
		expect(text).toContain("Skipped missing paths: missing.txt");
		expect(details.missingPaths).toEqual(["missing.txt"]);
	});

	it("grep keeps a missing `;` entry whole instead of re-splitting it on whitespace (#23568)", async () => {
		const dir = await freshDir({
			"one.md": "MARK one\n",
			"wanted.md": "MARK root\n",
			"notes/wanted.md": "MARK notes-wanted\n",
			"notes/unrelated.md": "MARK notes-unrelated\n",
		});
		const { text, details } = await run("grep", { pattern: "MARK", path: "one.md;notes/ wanted.md" }, dir);
		expect(text).toContain("MARK one");
		expect(text).not.toContain("MARK root");
		expect(text).not.toContain("MARK notes-");
		expect(details.missingPaths).toEqual(["notes/ wanted.md"]);
	});

	it("grep recurses into directories matched by a path glob", async () => {
		const braced = (await run("grep", { pattern: "shared-needle", path: `${tempDir}/{apps,phases}` })).text;
		expect(braced).toContain("shared-needle apps");
		expect(braced).toContain("shared-needle phases");
		expect(braced).not.toContain("shared-needle packages");
		expect(braced).not.toContain("shared-needle other");

		const wildcard = (await run("grep", { pattern: "shared-needle", path: "ph?ses" })).text;
		expect(wildcard).toContain("shared-needle phases");
		expect(wildcard).not.toContain("shared-needle apps");
	});

	it("records hashline snapshots for matched files", async () => {
		const session = createTestSession(tempDir);
		const [tool] = await createTools(session, ["grep"]);
		const result = await tool!.execute("grep", { pattern: "shared-needle", path: "apps/" });
		const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
		const tag = /^# apps\/\n## grep\.txt#([0-9A-F]{4})/m.exec(text)?.[1];
		if (!tag) throw new Error("Missing search snapshot tag");
		expect(getEditStore(session).byHashText(path.join(tempDir, "apps", "grep.txt"), tag)).toBe(
			"shared-needle apps\n",
		);
	});

	it("grep accepts a single string path with spaces through tool validation", async () => {
		const [tool] = await createTools(createTestSession(tempDir), ["grep"]);
		const args = validateToolArguments(tool!, {
			type: "toolCall",
			id: "search-single-string-path",
			name: "grep",
			arguments: { pattern: "space-needle", path: "folder with spaces/" },
		});
		const { text, details } = await run("grep", args);
		expect(text).toContain("note.txt");
		expect(details.fileCount).toBe(1);
		expect(details.scopePath).toBe("folder with spaces");
	});

	it("grep resolves bracketed literal paths (Next.js routes) when they exist", async () => {
		// `[id]` is glob char-class syntax but here a literal directory name, which takes precedence.
		const dir = await freshDir({ "apps/[id]/page.tsx": "bracket-needle\n" });
		for (const scope of ["apps/[id]/page.tsx", "apps/[id]"]) {
			expect((await run("grep", { pattern: "bracket-needle", path: scope }, dir)).text).toContain("bracket-needle");
		}
	});

	it("grep keeps explicit files exact", async () => {
		const dir = await freshDir({
			"alpha.txt": "exact-needle alpha\n",
			"beta.txt": "exact-needle beta\n",
			"nested/alpha.txt": "exact-needle nested alpha\n",
			"nested/beta.txt": "exact-needle nested beta\n",
		});
		const { text, details } = await run("grep", { pattern: "exact-needle", path: "alpha.txt; beta.txt" }, dir);
		expect(text).toMatch(/^# alpha\.txt#[0-9A-F]{4}/m);
		expect(text).toMatch(/^# beta\.txt#[0-9A-F]{4}/m);
		expect(text).toContain("exact-needle alpha");
		expect(text).toContain("exact-needle beta");
		expect(text).not.toContain("nested");
		expect(details.fileCount).toBe(2);
		expect(details.scopePath).toBe("alpha.txt, beta.txt");
	});

	it("grep keeps directory-prefixed globs out of subdirectories", async () => {
		const dir = await freshDir({
			"root.go": "depth-needle root\n",
			"internal/awsapi/client.go": "depth-needle awsapi-root\n",
			"internal/awsapi/svc/nested.go": "depth-needle awsapi-nested\n",
			"internal/crypto_util.go": "depth-needle crypto-root\n",
			"internal/services/kms/crypto_kms.go": "depth-needle kms\n",
			"internal/roles.go": "depth-needle roles\n",
		});
		const cases: Array<[scope: string, has: string[], lacks: string[]]> = [
			["internal/awsapi/*.go", ["awsapi-root"], ["awsapi-nested"]],
			["internal/crypto*; internal/roles.go", ["crypto-root", "roles"], ["kms"]],
			// An explicit `**` under a directory prefix still recurses.
			["internal/awsapi/**/*.go", ["awsapi-root", "awsapi-nested"], []],
			// A bare glob with no directory prefix still matches at any depth, also beside a file or directory.
			["*.go", ["awsapi-nested", "kms"], []],
			["*.go; ./root.go", ["awsapi-nested"], []],
			["*.go; internal/awsapi", ["kms", "awsapi-nested"], []],
			["./*.go", ["depth-needle root"], ["awsapi-root"]],
			[path.join(dir, "*.go"), ["depth-needle root"], ["awsapi-root"]],
		];
		for (const [scope, has, lacks] of cases) {
			const { text } = await run("grep", { pattern: "depth-needle", path: scope }, dir);
			for (const part of has) expect(text).toContain(part);
			for (const part of lacks) expect(text).not.toContain(part);
		}
	});

	it("grep renders only file headings that have child lines", async () => {
		const lines = (await run("grep", { pattern: "shared-needle", path: "apps/; packages/; phases/" })).text.split(
			"\n",
		);
		for (let index = 0; index < lines.length; index += 1) {
			if (!lines[index].startsWith("#")) continue;
			const nextIndex = lines.findIndex((line, candidate) => candidate > index && line.trim().length > 0);
			expect(nextIndex, `heading ${lines[index]} should have rendered children`).toBeGreaterThan(index);
			if (lines[index].startsWith("##") || !lines[nextIndex].startsWith("##")) {
				expect(lines[nextIndex].startsWith("#")).toBe(false);
			}
		}
	});

	it("grep explains match and context gutters", async () => {
		const dir = await freshDir({ "context.txt": "#if FLAG\nneedle\n#endif\n" });
		const { text } = await run("grep", { pattern: "needle", path: "context.txt" }, dir, {
			settings: Settings.isolated({ "grep.contextBefore": 1, "grep.contextAfter": 1 }),
		});
		expect(text).toMatch(/ 1[|:]#if FLAG/);
		expect(text).toMatch(/\*2[|:]needle/);
		expect(text).toMatch(/ 3[|:]#endif/);
	});

	it("grep call card and tree selector show a single-string legacy `paths` scope", () => {
		// Hub chats and rebuilt transcripts replay calls with the pre-`path` `paths` arg as one string.
		const args = { pattern: "space-needle", paths: "folder with spaces/" };
		expect(toolCallText(new ToolCall({ id: "search-call-1", name: "grep", args }))).toContain("folder with spaces/");

		let nextId = 0;
		const node = (message: unknown, parent: SessionTreeNode | null): SessionTreeNode => {
			const created: SessionTreeNode = {
				entry: {
					type: "message",
					id: `entry-${nextId++}`,
					parentId: parent?.entry.id ?? null,
					timestamp: new Date().toISOString(),
					message: message as AgentMessage,
				},
				children: [],
			};
			parent?.children.push(created);
			return created;
		};
		const root = node({ role: "user", content: "grep", timestamp: 1 }, null);
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		const assistant = node(
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "search-call-1", name: "grep", arguments: args }],
				api: "test",
				provider: "test",
				model: "test",
				usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
				timestamp: 2,
				stopReason: "stop",
			},
			root,
		);
		const result = node(
			{
				role: "toolResult",
				toolCallId: "search-call-1",
				toolName: "grep",
				content: [{ type: "text", text: "note.txt" }],
				isError: false,
				timestamp: 3,
			},
			assistant,
		);
		const rendered = renderTreeSelector({ roots: [root], currentLeafId: result.entry.id }, { rows: 60 });
		expect(rendered).toContain("[grep: /space-needle/ in folder with spaces/]");
		expect(rendered).not.toContain("[grep: /space-needle/ in .]");
	});

	it("write reports absolute in-cwd targets relative to cwd", async () => {
		const dir = await freshDir();
		const target = path.join(dir, "written.txt");
		const { text } = await run("write", { path: target, content: "written\n" }, dir);
		expect(text).toContain("Successfully wrote 8 bytes to written.txt");
		expect(text).not.toContain(dir);
		expect(await Bun.file(target).text()).toBe("written\n");
	});

	const links = (...files: string[]) => files.map(file => path.join(tempDir, file, "grep.txt"));

	it("read expands comma-delimited paths, linking each grouped row (#11732)", async () => {
		const { text, details } = await run("read", { path: "apps/grep.txt, packages/grep.txt" });
		const note = "Note: interpreted as 2 paths: apps/grep.txt, packages/grep.txt";
		expect(text).toContain(note);
		expect(text).toContain("shared-needle apps");
		expect(text).toContain("shared-needle packages");
		expect(details.notes).toEqual([note]);
		expect(details.displayReadTargetLinks).toEqual(links("apps", "packages"));
	});

	it("flattens nested mixed-delimiter read targets and links", async () => {
		const { text, details } = await run(
			"read",
			{ path: "apps/grep.txt, packages/grep.txt; phases/grep.txt" },
			tempDir,
			{ hasEditTool: false },
		);
		for (const dir of THREE) expect(text).toContain(`shared-needle ${dir}`);
		expect(details.displayReadTargets).toEqual(["apps/grep.txt", "packages/grep.txt", "phases/grep.txt"]);
		expect(details.displayReadTargetLinks).toEqual(links(...THREE));
	});

	it("read treats semicolon lists as explicit scope before fuzzy suffix recovery", async () => {
		await Bun.write(path.join(tempDir, "decoy", "apps", "grep.txt; packages", "grep.txt"), "fuzzy-decoy\n");
		try {
			const { text } = await run("read", { path: "apps/grep.txt; packages/grep.txt" });
			expect(text).toContain("Note: interpreted as 2 paths: apps/grep.txt, packages/grep.txt");
			expect(text).toContain("shared-needle apps");
			expect(text).toContain("shared-needle packages");
			expect(text).not.toContain("fuzzy-decoy");
		} finally {
			await removeWithRetries(path.join(tempDir, "decoy"));
		}
	});

	it("read keeps readable delimited paths when peers are missing", async () => {
		const { text, details } = await run("read", { path: "missing.txt, packages/grep.txt" });
		const note = "Note: interpreted as 2 paths: missing.txt, packages/grep.txt";
		const missing = "Could not read missing.txt: Path 'missing.txt' not found";
		expect(text).toContain(note);
		expect(text).toContain("shared-needle packages");
		expect(text).toContain(`[${missing}]`);
		expect(details.notes).toEqual([note, missing]);
		// An unreadable part gets a null link; the readable peer keeps its resolved fs path (#11732).
		expect(details.displayReadTargetLinks).toEqual([null, ...links("packages")]);
	});

	it.each<ScopeCase>([
		{ path: '"packages/**/*.ts"', dirs: ["packages"], scopePath: "packages" },
		{
			path: "apps/**/*.ts; packages/**/*.ts; phases/**/*.ts",
			dirs: THREE,
			scopePath: "apps/**/*.ts, packages/**/*.ts, phases/**/*.ts",
		},
		{ path: "apps/**/*.ts, packages/**/*.ts", dirs: TWO, scopePath: "apps/**/*.ts, packages/**/*.ts" },
		{ path: "apps/**/*.ts;packages/**/*.ts", dirs: TWO, scopePath: "apps/**/*.ts, packages/**/*.ts" },
		{ path: "apps/**/*.ts packages/**/*.ts", dirs: TWO, scopePath: "apps/**/*.ts, packages/**/*.ts" },
	])("ast_grep scopes `$path` to its entries", async ({ path: scope, dirs, scopePath }) => {
		const { text, details } = await run("ast_grep", { pat: "providerOptions", path: scope });
		if (dirs.length > 1) for (const dir of dirs) expect(text).toMatch(sectionOf(dir, "ast.ts"));
		else expect(text).toContain("ast.ts");
		for (const dir of TARGETS as readonly string[]) if (!dirs.includes(dir)) expect(text).not.toContain(`# ${dir}`);
		expect(text).not.toContain("other");
		expect(details.fileCount).toBe(dirs.length);
		expect(details.scopePath).toBe(scopePath);
	});

	it("ast_edit applies across an explicit path array", async () => {
		const dir = await createSearchFixture();
		const queue = new ToolChoiceQueue();
		const { text, details } = await run(
			"ast_edit",
			{
				ops: [{ pat: "legacyWrap($A, $B)", out: "modernWrap($A, $B)" }],
				paths: ["apps/**/*.ts", "packages/**/*.ts", "phases/**/*.ts"],
			},
			dir,
			{
				getToolChoiceQueue: () => queue,
				buildToolChoice: () => ({ type: "tool" as const, name: "resolve" }),
				steer: () => {},
			},
		);
		for (const target of THREE) {
			expect(text).toMatch(new RegExp(`^# ${target}\\/\\n## ast\\.ts#[0-9A-F]{4} \\(\\d+ replacement`, "m"));
		}
		expect(text).not.toContain("# other");
		expect(details.totalReplacements).toBe(3);
		expect(details.scopePath).toBe("apps/**/*.ts, packages/**/*.ts, phases/**/*.ts");

		const invoker = queue.peekPendingInvoker();
		if (!invoker) throw new Error("Expected pending resolve invoker");
		await invoker({ action: "apply", reason: "apply multi-path ast edit" });
		for (const target of TARGETS) {
			const call = target === "other" ? "legacyWrap" : "modernWrap";
			expect(await Bun.file(path.join(dir, target, "ast.ts")).text()).toContain(
				`${call}(${target}Value, ${target}Arg)`,
			);
		}
	});

	it.each<ScopeCase>([
		{
			path: "apps/; packages/; phases/",
			dirs: THREE,
			files: ["ast.ts", "grep.txt"],
			scopePath: "apps/, packages/, phases/",
		},
		{
			path: "apps/grep.txt, packages/grep.txt",
			dirs: TWO,
			files: ["grep.txt"],
			scopePath: "apps/grep.txt, packages/grep.txt",
		},
		{
			path: "apps/grep.txt;packages/grep.txt",
			dirs: TWO,
			files: ["grep.txt"],
			scopePath: "apps/grep.txt, packages/grep.txt",
		},
		{
			path: "apps/grep.txt packages/grep.txt",
			dirs: TWO,
			files: ["grep.txt"],
			scopePath: "apps/grep.txt, packages/grep.txt",
		},
		{ path: '"packages/"', dirs: ["packages"], files: ["ast.ts", "grep.txt"], scopePath: "packages" },
		{
			path: "folder with spaces/",
			dirs: ["folder with spaces"],
			files: ["note.txt"],
			scopePath: "folder with spaces",
		},
	])("glob scopes `$path` to its entries", async ({ path: scope, dirs, files = [], scopePath }) => {
		const { text, details } = await run("glob", { path: scope });
		const listed = dirs.flatMap(dir => files.map(file => `${dir}/${file}`));
		expect(details.files).toEqual(expect.arrayContaining(listed));
		expect(details.fileCount).toBe(listed.length);
		expect(details.scopePath).toBe(scopePath);
		if (dirs.length > 1) {
			const entry = files.length > 1 ? "(?:ast\\.ts|grep\\.txt)" : files[0]!.replace(".", "\\.");
			for (const dir of dirs)
				expect(text).toMatch(new RegExp(`^# ${dir}\\/\\n${files.map(() => entry).join("\\n")}$`, "m"));
		}
		for (const dir of TARGETS as readonly string[]) if (!dirs.includes(dir)) expect(text).not.toContain(`${dir}/`);
	});

	it("glob keeps comma-delimited surviving entries when peers are missing", async () => {
		const { text, details } = await run("glob", { path: "missing.txt, packages/grep.txt" });
		expect(text).toMatch(/^# packages\/\ngrep\.txt$/m);
		expect(text).toContain("Skipped missing paths: missing.txt");
		expect(text).not.toContain("apps");
		expect(details.fileCount).toBe(1);
		expect(details.files).toEqual(["packages/grep.txt"]);
		expect(details.missingPaths).toEqual(["missing.txt"]);
	});

	it("glob keeps paths outside cwd absolute", async () => {
		const outsideDir = await fs.mkdtemp(path.join(path.dirname(tempDir), "find-outside-"));
		tempDirs.push(outsideDir);
		await Bun.write(path.join(outsideDir, "outside.txt"), "outside\n");
		const { text, details } = await run("glob", { path: outsideDir });
		const shown = outsideDir.replace(/\\/g, "/");
		expect(text).toContain(`# ${shown}/\noutside.txt`);
		expect(text).not.toContain("../");
		expect(details.fileCount).toBe(1);
		expect(details.files).toEqual([`${shown}/outside.txt`]);
		expect(details.scopePath).toBe(shown);
	});
});
