import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isolatedCliEnv } from "./helpers/Ucodingagen29";

// #12441: a drained event loop with a pending command must not report success.
// #13470: a beforeExit that ends with resumed I/O must not fail a completed command.
const repoRoot = path.resolve(import.meta.dir, "../../..");
const cliEntry = path.join(repoRoot, "packages/coding-agent/src/cli.ts");
const settingsUrl = new URL("../src/config/settings.ts", import.meta.url).href;
const DIAGNOSTIC = "ended before completing";

/** How the preload drives `Settings.init`: untouched, stalled forever, or resumed after a drain. */
type SettingsInitMode = "real" | "stall" | "resume-after-drain" | "exit-after-drain";

const SETTINGS_INIT_PRELOADS: Record<Exclude<SettingsInitMode, "real">, string[]> = {
	// Settings initialization never settles and holds no handle.
	stall: ["Settings.init = () => Promise.withResolvers<never>().promise;"],
	// Work is pending with no live handle when `beforeExit` fires, then the loop runs on and completes it.
	"resume-after-drain": [
		"const init = Settings.init;",
		"Settings.init = options => {",
		"\tconst gate = Promise.withResolvers<void>();",
		'\tprocess.once("beforeExit", () => setImmediate(gate.resolve));',
		"\treturn gate.promise.then(() => init.call(Settings, options));",
		"};",
	],
	// The loop runs on after `beforeExit` and the process exits explicitly with the entry pending.
	// The child needs a real ref'd handle here to resume its loop; the short delay only keeps the
	// explicit exit on a later loop turn than the drain, as any resumed command's exit would be.
	"exit-after-drain": [
		"Settings.init = () => {",
		'\tprocess.once("beforeExit", () => setTimeout(() => process.exit(0), 20));',
		"\treturn Promise.withResolvers<never>().promise;",
		"};",
	],
};

interface ConfigSetRun {
	exitCode: number;
	stdout: string;
	stderr: string;
	configPath: string;
}

async function runConfigSet(tempDir: TempDir, settingsInit: SettingsInitMode): Promise<ConfigSetRun> {
	const home = tempDir.join("home");
	fs.mkdirSync(home);
	const preloadArgs: string[] = [];
	if (settingsInit !== "real") {
		const preloadPath = tempDir.join("settings-init.ts");
		await Bun.write(
			preloadPath,
			[`import { Settings } from ${JSON.stringify(settingsUrl)};`, ...SETTINGS_INIT_PRELOADS[settingsInit]].join(
				"\n",
			),
		);
		preloadArgs.push("--preload", preloadPath);
	}
	const proc = Bun.spawn(
		[process.execPath, ...preloadArgs, cliEntry, "config", "set", "collab.autoStart", "control"],
		{ cwd: tempDir.path(), env: isolatedCliEnv(home), stdin: "ignore", stdout: "pipe", stderr: "pipe" },
	);
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { exitCode, stdout, stderr, configPath: path.join(home, ".omp", "agent", "config.yml") };
}

// Each case cold-starts the CLI graph in a child process; the budget covers that transpile.
describe("one-shot CLI command settlement", () => {
	it.each(["real", "resume-after-drain"] as const)(
		"writes config and exits 0 (%s)",
		async mode => {
			using tempDir = TempDir.createSync("@omp-cli-settled-");
			const run = await runConfigSet(tempDir, mode);
			expect(run.exitCode, run.stderr).toBe(0);
			expect(run.stdout).toContain("Set collab.autoStart = control");
			expect(run.stderr).not.toContain(DIAGNOSTIC);
			expect(Bun.YAML.parse(await Bun.file(run.configPath).text())).toMatchObject({
				collab: { autoStart: "control" },
			});
		},
		30_000,
	);

	it("exits 1 with a diagnostic when a command never settles", async () => {
		using tempDir = TempDir.createSync("@omp-cli-unsettled-");
		const run = await runConfigSet(tempDir, "stall");
		expect(run.exitCode, run.stderr).toBe(1);
		expect(run.stderr).toContain(`\`omp config\` ${DIAGNOSTIC}`);
		expect(run.stderr).not.toContain("collab.autoStart");
		expect(run.stdout).toBe("");
		expect(fs.existsSync(run.configPath)).toBe(false);
	}, 30_000);

	it("keeps an explicit exit's code when the loop resumed after a premature beforeExit", async () => {
		using tempDir = TempDir.createSync("@omp-cli-exited-");
		const run = await runConfigSet(tempDir, "exit-after-drain");

		expect(run.exitCode, run.stderr).toBe(0);
		expect(run.stderr).not.toContain(DIAGNOSTIC);
	}, 30_000);
});
