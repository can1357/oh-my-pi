import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs, validateGoalLaunch, validateGoalStartup } from "@oh-my-pi/pi-coding-agent/cli/args";
import { CliUsageError } from "@oh-my-pi/pi-coding-agent/cli/usage-error";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { createSessionManager, runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { setInteractiveHost, TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

async function launch(args: string[], cwd: string): Promise<{ exitCode: number; stderr: string }> {
	const proc = Bun.spawn([process.execPath, cliEntry, ...args], {
		cwd,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
	return { exitCode, stderr };
}

/** Write a minimal persisted session a launch can fork or resume. */
function writeSourceSession(dir: string): string {
	const file = path.join(dir, "src.jsonl");
	const header = { type: "session", version: 3, id: "goal-src", cwd: dir, timestamp: new Date().toISOString() };
	fs.writeFileSync(file, `${JSON.stringify(header)}\n`);
	return file;
}

/** Run the root command as an interactive launch, recording which session-resolution side channels it touched. */
async function launchInteractive(rawArgs: string[]): Promise<{ thrown: unknown; touched: string[] }> {
	using authDir = TempDir.createSync("@omp-goal-auth-");
	const authStorage = await AuthStorage.create(path.join(authDir.path(), "auth.db"));
	const touched: string[] = [];
	const parsed = { ...parseArgs(rawArgs), noExtensions: true, noSkills: true, noRules: true, noLsp: true };
	const previousHost = setInteractiveHost(false);
	const originalIsTTY = process.stdin.isTTY;
	Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
	vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
		throw new Error(`process.exit(${code})`);
	}) as typeof process.exit);
	vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	try {
		await runRootCommand(parsed, rawArgs, {
			settings: Settings.isolated({ "marketplace.autoUpdate": "off" }),
			discoverAuthStorage: async () => authStorage,
			selectSession: async () => {
				touched.push("picker");
				return null;
			},
			createForeignSessionStore: () => {
				touched.push("import");
				throw new Error("foreign store opened");
			},
			createAgentSession: async () => {
				touched.push("session");
				throw new Error("session constructed");
			},
		});
		return { thrown: undefined, touched };
	} catch (error) {
		return { thrown: error, touched };
	} finally {
		vi.restoreAllMocks();
		Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
		setInteractiveHost(previousHost);
		authStorage.close();
	}
}

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
afterEach(() => clearOmpExtensionCliRoots());

describe("--goal launch option", () => {
	it.each([
		[["--goal=Inspect the importer"], "Inspect the importer"],
		[["--goal=-inspect"], "-inspect"],
		[["--goal", "Inspect\nthen fix"], "Inspect\nthen fix"],
	])("parses %j as one objective value", (argv, goal) => {
		expect(parseArgs(argv)).toMatchObject({ goal, messages: [] });
	});

	it("rejects a flag-looking objective without letting that flag act", () => {
		const args = parseArgs(["--goal", "-p", "hello"]);
		expect(args.invalidFlagValues).toContain("--goal requires an objective.");
		expect(args.print).toBeFalsy();
	});

	it("rejects a non-interactive fork before writing the forked session", async () => {
		using dir = TempDir.createSync("@omp-goal-fork-print-");
		const source = writeSourceSession(dir.path());
		const result = await launch(
			["--no-extensions", "--session-dir", dir.path(), "--fork", source, "-p", "--goal", "do thing"],
			dir.path(),
		);
		expect(result.exitCode, result.stderr).toBe(2);
		expect(result.stderr).toContain("--goal requires an interactive terminal");
		expect(fs.readdirSync(dir.path())).toEqual(["src.jsonl"]);
	}, 30_000);

	it("rejects resume, fork, and import shapes before session resolution acts on them", async () => {
		using dir = TempDir.createSync("@omp-goal-fork-tty-");
		const source = writeSourceSession(dir.path());
		for (const shape of [
			["--fork", source],
			["--resume"],
			["--resume", source],
			["--continue"],
			["--from-claude"],
			["--from-codex"],
			["--from-agy"],
		]) {
			const { thrown, touched } = await launchInteractive(["--session-dir", dir.path(), ...shape, "--goal", "x"]);
			expect(thrown, shape.join(" ")).toBeInstanceOf(CliUsageError);
			expect((thrown as Error).message).toContain("--goal requires a fresh session");
			expect(touched, shape.join(" ")).toEqual([]);
			expect(fs.readdirSync(dir.path()), shape.join(" ")).toEqual(["src.jsonl"]);
		}
	}, 30_000);

	it("rejects positional input, plan startup, resumed sessions, and disabled goal mode", () => {
		expect(() => validateGoalStartup(parseArgs(["--goal", "x", "hello"]), true)).toThrow(
			"--goal cannot be combined with a positional message",
		);
		expect(() => validateGoalStartup(parseArgs(["--goal", "x", "--plan-yolo"]), true)).toThrow("--plan-yolo");
		expect(() => validateGoalLaunch(parseArgs(["--goal", "x", "--continue"]), true)).toThrow(
			"requires a fresh session",
		);
		expect(() => validateGoalLaunch(parseArgs(["--goal", "x"]), false)).toThrow("requires an interactive terminal");
		expect(() => validateGoalStartup(parseArgs(["--goal", "x"]), false)).toThrow("goal.enabled");
		expect(() => validateGoalStartup(parseArgs(["--goal", "x"]), true, undefined, true)).toThrow(
			"plan.defaultOnStartup",
		);
	});

	it("starts a fresh goal instead of implicitly resuming a previous transcript", async () => {
		using dir = TempDir.createSync("@omp-goal-resume-");
		const previous = SessionManager.inMemory();
		previous.appendMessage({ role: "user", content: "Earlier conversation", timestamp: Date.now() });
		const resume = vi.spyOn(SessionManager, "continueRecent").mockResolvedValue(previous);
		const settings = Settings.isolated({ autoResume: true });
		try {
			const ordinaryArgs = parseArgs([]);
			expect((await createSessionManager(ordinaryArgs, dir.path(), settings))?.getEntries()).toHaveLength(1);
			expect(ordinaryArgs.continue).toBe(true);
			const goalArgs = parseArgs(["--goal", "New objective"]);
			expect(await createSessionManager(goalArgs, dir.path(), settings)).toBeUndefined();
			expect(goalArgs.continue).toBeUndefined();
			expect(resume).toHaveBeenCalledTimes(1);
		} finally {
			resume.mockRestore();
			await previous.close();
		}
	});
});
