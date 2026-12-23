import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	runTtsrCommand,
	type TtsrCommandArgs,
	type TtsrScanArgs,
	type TtsrTestArgs,
} from "@oh-my-pi/pi-coding-agent/cli/ttsr-cli";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	getConfigRootDir,
	getProjectAgentDir,
	getProjectDir,
	removeSyncWithRetries,
	setAgentDir,
	setProjectDir,
} from "@oh-my-pi/pi-utils";

const testTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-ttsr-tests-"));
afterAll(() => removeSyncWithRetries(testTmpDir));

class ExitSignal extends Error {}

/** Runs the command with stdout captured (ANSI stripped) and process.exit turned into a throw. */
async function run(args: TtsrCommandArgs): Promise<string> {
	let stdout = "";
	const originalWrite = process.stdout.write;
	const originalExit = process.exit;
	process.exitCode = 0;
	process.stdout.write = ((chunk: string | Uint8Array) => {
		stdout += Bun.stripANSI(chunk.toString());
		return true;
	}) as typeof process.stdout.write;
	process.exit = (() => {
		throw new ExitSignal();
	}) as typeof process.exit;
	try {
		await runTtsrCommand(args);
	} catch (err) {
		if (!(err instanceof ExitSignal)) throw err;
	} finally {
		process.stdout.write = originalWrite;
		process.exit = originalExit;
	}
	return stdout;
}

const runJson = async (args: TtsrCommandArgs) => JSON.parse(await run({ ...args, json: true }));
const uniqueDir = (prefix: string) => path.join(testTmpDir, `${prefix}-${Math.random().toString(36).slice(2)}`);

type RuleSpec = [condition: string, scope: string, options?: { astCondition?: string; agents?: string[] }];

/** Writes `test-rule.md` (name "test-rule") in a fresh dir. */
async function writeRule(...[condition, scope, options = {}]: RuleSpec) {
	const quote = (value: string) => `"${value.replace(/"/g, '\\"')}"`;
	const fm = ["description: test rule", `condition: ${quote(condition)}`];
	if (options.astCondition) fm.push(`astCondition: ${quote(options.astCondition)}`);
	fm.push(`scope: [${quote(scope)}]`);
	if (options.agents) fm.push(`agents: [${options.agents.map(quote).join(", ")}]`);
	const file = path.join(uniqueDir("rule"), "test-rule.md");
	await Bun.write(file, `---\n${fm.join("\n")}\n---\nbody\n`);
	return file;
}

async function writeSnippet(content: string, ext: string): Promise<string> {
	const file = path.join(uniqueDir("snippet"), `snippet.${ext}`);
	await Bun.write(file, content);
	return file;
}

const AST_ASSERTION = "($X as { $$$BODY }).$PROP";

describe("omp ttsr test", () => {
	it("infers tool/edit context from a .ts file positional and defaults to text for inline snippets", async () => {
		const rule = await writeRule(": any", "tool:edit(*.ts)");
		const fromFile = await run({
			action: "test",
			test: { rule, file: await writeSnippet("const x: any = 1", "ts") },
		});
		expect(fromFile).toContain("source=tool:edit");
		expect(fromFile).toContain("Triggered");
		expect(fromFile).toContain("test-rule");

		const inline = await run({ action: "test", test: { rule, snippet: "const x: any = 1" } });
		expect(inline).toContain("source=text");
		// A tool-scoped rule does not fire under text source.
		expect(inline).toContain("No rules triggered");
	});

	it("reports JSON with matched/defined condition arrays", async () => {
		const rule = await writeRule(": any", "tool:edit(*.ts)");
		const test: TtsrTestArgs = { rule, source: "tool", filePath: "src/foo.ts", snippet: "const x: any = 1" };
		const report = await runJson({ action: "test", test });
		expect(report).toMatchObject({ source: "tool", tool: "edit" });
		expect(report.triggered).toHaveLength(1);
		expect(report.triggered[0].matched.regex).toContain(": any");
		expect(report.triggered[0].defined.regex).toContain(": any");
	});

	it("matches astCondition with a tool + .ts path", async () => {
		const rule = await writeRule("never-matches-regex-zzz", "tool:edit(*.ts)", { astCondition: AST_ASSERTION });
		const out = await run({
			action: "test",
			test: { rule, source: "tool", filePath: "src/foo.ts", snippet: "const y = (x as { z }).z;" },
		});
		expect(out).toContain("Triggered");
		expect(out).toContain("astCondition");
	});

	it("notes when a supplied file falls through to text source, unless the extension is known or --source is explicit", async () => {
		const rule = await writeRule("class", "tool:edit(*.cs)");
		const known = await runJson({ action: "test", test: { rule, file: await writeSnippet("class A {}", "cs") } });
		expect(known).toMatchObject({ source: "tool", tool: "edit" });
		expect(known.inferenceNote).toBeUndefined();
		expect(known.triggered).toHaveLength(1);

		const file = await writeSnippet("class A {}", "unknownext");
		const unknown = await runJson({ action: "test", test: { rule, file } });
		expect(unknown.source).toBe("text");
		expect(unknown.inferenceNote).toContain(".unknownext");
		expect(unknown.inferenceNote).toContain("--source tool --tool edit");
		// The tool-scoped rule is a false negative here — the note explains why.
		expect(unknown.triggered).toHaveLength(0);

		const human = await run({ action: "test", test: { rule, file } });
		expect(human).toContain("note: inferred --source text from '.unknownext'");
		expect(human).toContain("--source tool --tool edit");

		expect((await runJson({ action: "test", test: { rule, file, source: "text" } })).inferenceNote).toBeUndefined();
	});

	it("triggers for a matching --agent and rejects for a non-matching one", async () => {
		const rule = await writeRule(": any", "tool:edit(*.ts)", { agents: ["scout"] });
		const test: TtsrTestArgs = {
			rule,
			source: "tool",
			filePath: "src/foo.ts",
			snippet: "const x: any = 1",
			agent: "scout",
		};
		const out = await run({ action: "test", test });
		expect(out).toContain("Triggered");
		expect(out).toContain("agents: scout");
		expect((await runJson({ action: "test", test: { ...test, agent: "main" } })).error).toMatch(/scoped to agents/);
	});
});

it("omp ttsr list emits a JSON array of rule objects", async () => {
	const rules = await runJson({ action: "list" });
	expect(Array.isArray(rules)).toBe(true);
	// The rule set depends on user settings; only the shape is pinned.
	for (const rule of rules.slice(0, 1))
		expect(Object.keys(rule)).toEqual(expect.arrayContaining(["name", "path", "condition", "astCondition", "scope"]));
});

it("omp ttsr shows a rule's gate and onJudgeError in the listing and in test details", async () => {
	const originalCwd = getProjectDir();
	const projectDir = uniqueDir(".tmp-ttsr-gate");
	const rulesDir = path.join(getProjectAgentDir(projectDir), "rules");
	fs.mkdirSync(rulesDir, { recursive: true });
	const gatedRule = path.join(rulesDir, "gated-push.md");
	await Bun.write(
		gatedRule,
		"---\nquestion: Does the command push to a remote?\ngate: before\nonJudgeError: block\n---\nNever push.",
	);
	setProjectDir(projectDir);
	try {
		const rules = (await runJson({ action: "list" })) as Array<Record<string, unknown>>;
		expect(rules.find(r => r.name === "gated-push")).toMatchObject({ gate: "before", onJudgeError: "block" });

		const line = (await run({ action: "list" })).split("\n").find(l => l.includes("gated-push"));
		expect(line).toContain("gate: before");
		expect(line).toContain("onJudgeError: block");

		const test: TtsrTestArgs = { rule: gatedRule, snippet: "git push", source: "tool", tool: "bash" };
		const report = await runJson({ action: "test", test });
		expect(report.notTriggered[0]).toMatchObject({ gate: "before", onJudgeError: "block" });

		expect(await run({ action: "test", test: { ...test, verbose: true } })).toContain("onJudgeError: block");
	} finally {
		setProjectDir(originalCwd);
		resetSettingsForTest();
	}
});

it("omp ttsr list shows a command gate's command", async () => {
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const agentDir = uniqueDir("agent");
	await Bun.write(
		path.join(agentDir, "rules", "check-rm.md"),
		"---\ncondition: rm\\s\ncommand: ~/checks/check-rm.sh\ngate: before\nscope: tool:bash\n---\nNever delete.",
	);
	resetSettingsForTest();
	setAgentDir(agentDir);
	try {
		const line = (await run({ action: "list" })).split("\n").find(l => l.includes("check-rm"));
		expect(line).toContain("command: ~/checks/check-rm.sh");
		expect(line).toContain("gate: before");
	} finally {
		setAgentDir(originalAgentDir || path.join(getConfigRootDir(), "agent"));
		if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
		resetSettingsForTest();
	}
});

it("omp ttsr test loads a command gate rule and shows its command without running it", async () => {
	const dir = uniqueDir("command-rule");
	const ran = path.join(dir, "ran");
	const rule = path.join(dir, "no-rm.md");
	await Bun.write(
		rule,
		`---\ncondition: rm\\s\ncommand: touch ${ran}\ngate: before\nonJudgeError: block\nscope: tool:bash\n---\nNever delete.`,
	);
	const test: TtsrTestArgs = { rule, snippet: "rm -rf x", source: "tool", tool: "bash", verbose: true };

	const report = await runJson({ action: "test", test });
	expect(report.triggered).toHaveLength(0);
	expect(report.notTriggered[0]).toMatchObject({ gate: "before", command: `touch ${ran}`, onJudgeError: "block" });

	const text = await run({ action: "test", test });
	expect(text).toContain(`touch ${ran}`);
	expect(text).toContain("onJudgeError: block");
	expect(fs.existsSync(ran)).toBe(false);
});

describe("omp ttsr scan", () => {
	let originalCwd: string;
	beforeEach(() => {
		originalCwd = getProjectDir();
	});
	afterEach(() => {
		setProjectDir(originalCwd);
		resetSettingsForTest();
	});

	/** Creates a project with `files`, makes it the project dir, and runs `scan` with an isolated rule. */
	async function scan(
		files: Record<string, string | Uint8Array>,
		rule: RuleSpec | undefined,
		args: TtsrScanArgs,
		json = true,
	) {
		const projectDir = uniqueDir(".tmp-ttsr-project");
		fs.mkdirSync(projectDir, { recursive: true });
		for (const rel in files) await Bun.write(path.join(projectDir, rel), files[rel]);
		setProjectDir(projectDir);
		const command: TtsrCommandArgs = { action: "scan", scan: { ...args, rule: rule && (await writeRule(...rule)) } };
		return json ? runJson(command) : run(command);
	}

	const ANY_IN_SRC: RuleSpec = [": any", "tool:edit(src/**/*.ts)"];

	it("lists matches with --verbose and keeps the default output summary-only", async () => {
		const verbose = await scan(
			{ "src/foo.ts": "const x: any = 1;" },
			ANY_IN_SRC,
			{ directory: "src", verbose: true },
			false,
		);
		for (const text of ["TTSR scan", "Found violations/matches", "src/foo.ts", "test-rule"])
			expect(verbose).toContain(text);
		expect(process.exitCode).toBeFalsy();

		const summary = await scan({ "src/foo.ts": "const x: any = 1;" }, ANY_IN_SRC, { directory: "src" }, false);
		expect(summary).toContain("Found violations/matches");
		expect(summary).toContain("rerun with --verbose");
		expect(summary).not.toContain("src/foo.ts");
		expect(summary).not.toContain("test-rule");
	});

	it("reports no matches when files do not match rule conditions", async () => {
		expect(await scan({ "src/foo.ts": "const x: unknown = 1;" }, ANY_IN_SRC, { directory: "src" }, false)).toContain(
			"No rule matches found",
		);
		expect(process.exitCode).toBeFalsy();
	});

	it("keeps AST-only matches in the default summary when the type assertion spans whitespace", async () => {
		const out = await scan(
			{ "src/foo.ts": "const y = (x as\n{ z }).z;" },
			["never-matches-regex-zzz", "tool:edit(src/**/*.ts)", { astCondition: AST_ASSERTION }],
			{ directory: "src" },
			false,
		);
		expect(out).toContain("1 matches across 1 files");
		expect(out).not.toContain("src/foo.ts");
	});

	const GITIGNORED = {
		".git/HEAD": "",
		".gitignore": "packages/generated/\n",
		"packages/generated/ignored.ts": "const x: any = 1;",
	};
	const ANY_IN_PACKAGES: RuleSpec = [": any", "tool:edit(packages/**/*.ts)"];

	interface ScanCase {
		name: string;
		files: Record<string, string | Uint8Array>;
		rule: RuleSpec;
		args: TtsrScanArgs;
		expected: object;
	}

	it.each<ScanCase>([
		{
			name: "outputs matches as JSON",
			files: { "src/foo.ts": "const x: any = 1;" },
			rule: ANY_IN_SRC,
			args: { directory: "src" },
			expected: {
				files: [{ filePath: "src/foo.ts", matches: [{ name: "test-rule" }] }],
				summary: { totalMatches: 1 },
			},
		},
		{
			name: "respects project gitignore when scanning a subdirectory",
			files: { ...GITIGNORED, "packages/src/kept.ts": "const x: unknown = 1;" },
			rule: ANY_IN_PACKAGES,
			args: { directory: "packages" },
			expected: { files: [], summary: { totalFiles: 1, scannedFiles: 1, totalMatches: 0, gitignore: true } },
		},
		{
			name: "includes ignored files when gitignore filtering is disabled",
			files: GITIGNORED,
			rule: ANY_IN_PACKAGES,
			args: { directory: "packages", gitignore: false },
			expected: { files: [{ filePath: "packages/generated/ignored.ts" }], summary: { gitignore: false } },
		},
		{
			name: "includes hidden source files like GitHub workflows",
			files: { ".github/workflows/ci.yml": "needs-ttsr: true\n" },
			rule: ["needs-ttsr", "tool:edit(.github/**/*.yml)"],
			args: {},
			expected: { files: [{ filePath: ".github/workflows/ci.yml" }], summary: { scannedFiles: 1, totalMatches: 1 } },
		},
		{
			name: "skips files larger than the scan byte limit",
			files: { "src/large.ts": "const x: any = 1;" },
			rule: ANY_IN_SRC,
			args: { directory: "src", maxBytes: 4 },
			expected: {
				files: [],
				summary: { totalFiles: 1, scannedFiles: 0, skipped: { large: 1 }, totalMatches: 0, maxBytes: 4 },
			},
		},
		{
			name: "skips binary-looking files before text matching",
			files: { "src/blob.ts": new Uint8Array([0x63, 0x6f, 0x6e, 0x73, 0x74, 0x00]) },
			rule: ["const", "tool:edit(src/**/*.ts)"],
			args: { directory: "src" },
			expected: { files: [], summary: { totalFiles: 1, scannedFiles: 0, skipped: { binary: 1 }, totalMatches: 0 } },
		},
	])("$name", async ({ files, rule, args, expected }) => {
		expect(await scan(files, rule, args)).toMatchObject(expected);
	});

	it("honors ttsr.enabled=false for project scans", async () => {
		const result = await scan(
			{
				[path.join(path.relative(testTmpDir, getProjectAgentDir(testTmpDir)), "settings.json")]: JSON.stringify({
					ttsr: { enabled: false },
				}),
				"src/foo.ts": "const x: any = 1;",
			},
			undefined,
			{ directory: "src" },
		);
		expect(result.error).toBe("No TTSR rules registered for this project.");
	});
});
