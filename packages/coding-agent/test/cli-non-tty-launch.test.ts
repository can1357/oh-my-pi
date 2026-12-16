import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

// Launch-mode selection without a terminal on stdin (scripts, CI, `</dev/null`).
// Before: a bare or prompt-carrying launch chose interactive mode, booted the TUI
// against a closed stdin, and exited 129 with no output.

const repoRoot = path.resolve(import.meta.dir, "../../..");
const cliEntry = path.join(repoRoot, "packages/coding-agent/src/cli.ts");
const TTY_ERROR = "interactive mode requires a terminal";
const NOT_A_TTY = `Error: ${TTY_ERROR}, but stdin is not a TTY.`;
const BAD_MODE = 'Error: Invalid --mode value: "bogus"';
const BAD_THINKING = 'Error: Invalid --thinking value: "bogus"';
const NO_UI = "--no-ui requires --mode rpc";
const NO_API_KEY = "No API key found for anthropic.";
const MODEL_ARGS = ["--provider", "anthropic", "--model", "claude-sonnet-4-5"];

interface LaunchRun {
	exitCode: number;
	stdout: string;
	stderr: string;
}

async function launchWithoutTerminal(
	tempDir: TempDir,
	args: string[],
	{ extensionDiscovery = false }: { extensionDiscovery?: boolean } = {},
): Promise<LaunchRun> {
	const home = tempDir.join("home");
	fs.mkdirSync(home, { recursive: true });
	// An isolated home, minimal environment, and explicit authenticated model
	// keep prompts off ambient cloud credentials and keyless on-device models.
	const env: Record<string, string | undefined> = {
		PATH: process.env.PATH,
		TMPDIR: process.env.TMPDIR,
		TMP: process.env.TMP,
		TEMP: process.env.TEMP,
		SystemRoot: process.env.SystemRoot,
		WINDIR: process.env.WINDIR,
		HOME: home,
		USERPROFILE: home,
		NO_COLOR: "1",
		// CI can run on EC2 even when no credential variables are inherited.
		AWS_EC2_METADATA_DISABLED: "true",
		// Test runtime: keeps the child off the OS keychain.
		PI_TEST_RUNTIME: "1",
	};
	const discoveryArgs = extensionDiscovery ? [] : ["--no-extensions"];
	const proc = Bun.spawn([process.execPath, cliEntry, "--no-session", ...discoveryArgs, ...MODEL_ARGS, ...args], {
		cwd: tempDir.path(),
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

/**
 * Write an extension registering flag `name` that reports the value it received
 * at session start or exit — usage failures exit before any session event fires.
 */
async function writeFlagExtension(
	tempDir: TempDir,
	name: string,
	type: "string" | "boolean" = "string",
): Promise<string> {
	const extensionPath = tempDir.join(`${name}-extension.ts`);
	await Bun.write(
		extensionPath,
		`export default function (pi) {
			pi.registerFlag(${JSON.stringify(name)}, { type: ${JSON.stringify(type)} });
			let reported = false;
			const report = () => {
				if (reported) return;
				reported = true;
				process.stderr.write("EXT_FLAG=" + pi.getFlag(${JSON.stringify(name)}) + "\\n");
			};
			pi.on("session_start", report);
			process.once("exit", report);
		}`,
	);
	return extensionPath;
}

interface LaunchCase {
	name: string;
	args: string[];
	code: number;
	includes?: string[];
	excludes?: string[];
	extension?: [string, ("string" | "boolean")?];
	flagReport?: string;
	discovery?: boolean;
	stdout?: "empty" | "ready" | "no export";
}

const cases: LaunchCase[] = [
	{ name: "bare launch", args: [], code: 2, includes: [NOT_A_TTY], stdout: "empty" },
	{ name: "prompt runs headless", args: ["say ok"], code: 1, includes: [NO_API_KEY], excludes: [TTY_ERROR] },
	{
		name: "review validates the repository without a terminal",
		args: ["review", "--base", "definitely-not-a-ref"],
		code: 2,
		includes: ["not a repository"],
		excludes: [TTY_ERROR],
	},
	{ name: "invalid mode", args: ["--mode", "bogus"], code: 2, includes: [BAD_MODE], excludes: [TTY_ERROR] },
	{
		name: "extension-owned mode",
		args: ["--mode", "compact"],
		extension: ["mode"],
		code: 2,
		includes: [NOT_A_TTY],
		excludes: ["Invalid --mode value"],
		flagReport: "compact",
	},
	{
		name: "extension flag value is not a prompt",
		args: ["--spawn-peer", "reviewer"],
		extension: ["spawn-peer"],
		code: 2,
		includes: [NOT_A_TTY],
		excludes: [NO_API_KEY],
		flagReport: "reviewer",
	},
	{
		name: "file-looking flag stays data and binds once",
		args: ["--spawn-peer", "@missing.md", "say ok"],
		extension: ["spawn-peer"],
		code: 1,
		includes: [NO_API_KEY],
		excludes: [TTY_ERROR],
		flagReport: "@missing.md",
	},
	{
		name: "boolean extension flag leaves a prompt",
		args: ["--mode", "compact"],
		extension: ["mode", "boolean"],
		code: 1,
		includes: [NO_API_KEY],
		excludes: [TTY_ERROR, "Invalid --mode value"],
		flagReport: "true",
	},
	{
		name: "RPC UI accepts --no-ui",
		args: ["--mode", "rpc-ui", "--no-ui"],
		code: 0,
		excludes: [NO_UI],
		stdout: "ready",
	},
	{
		name: "invalid mode precedes --no-ui guard",
		args: ["--mode", "bogus", "--no-ui"],
		code: 2,
		includes: [BAD_MODE],
		excludes: [NO_UI],
	},
	{ name: "JSON mode rejects --no-ui", args: ["--mode", "json", "--no-ui"], code: 1, includes: [NO_UI] },
	{
		name: "ACP rejects invalid thinking with discovery off",
		args: ["--mode", "acp", "--thinking", "bogus"],
		code: 2,
		includes: [BAD_THINKING],
		stdout: "empty",
	},
	{
		name: "ACP does not bind explicit extensions at startup",
		args: ["--mode", "acp", "--thinking", "bogus"],
		extension: ["thinking"],
		code: 0,
		excludes: ["Invalid --thinking value", "EXT_FLAG="],
	},
	{
		name: "ACP defers extension flags to session cwd discovery",
		args: ["--mode", "acp", "--thinking", "bespoke"],
		discovery: true,
		code: 0,
		excludes: ["Invalid --thinking value"],
	},
	{
		name: "export validates thinking first",
		args: ["--export", "missing.jsonl", "--thinking", "bogus"],
		code: 2,
		includes: [BAD_THINKING],
		stdout: "no export",
	},
];

// Each case cold-starts the CLI graph in a child process.
for (const fixture of cases) {
	it(
		fixture.name,
		async () => {
			using tmp = TempDir.createSync("omp-non-tty-");
			const extension = fixture.extension ? ["-e", await writeFlagExtension(tmp, ...fixture.extension)] : [];
			const { exitCode, stdout, stderr } = await launchWithoutTerminal(tmp, [...extension, ...fixture.args], {
				extensionDiscovery: fixture.discovery,
			});
			expect(exitCode, stderr).toBe(fixture.code);
			for (const text of fixture.includes ?? []) expect(stderr).toContain(text);
			for (const text of fixture.excludes ?? []) expect(stderr).not.toContain(text);
			if (fixture.flagReport !== undefined)
				expect(stderr.match(/^EXT_FLAG=.*$/gm)).toEqual([`EXT_FLAG=${fixture.flagReport}`]);
			if (fixture.stdout === "empty") expect(stdout).toBe("");
			if (fixture.stdout === "no export") expect(stdout).not.toContain("Exported to:");
			if (fixture.stdout === "ready") {
				const records = stdout
					.trim()
					.split("\n")
					.map(line => JSON.parse(line));
				expect(records).toContainEqual(expect.objectContaining({ type: "ready" }));
			}
		},
		30_000,
	);
}
