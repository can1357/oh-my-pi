import { describe, expect, setDefaultTimeout, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

setDefaultTimeout(30_000);

const sourceDir = path.resolve(import.meta.dir, "../src");
const SONNET = "anthropic/claude-sonnet-4-5";
const OPUS = "anthropic/claude-opus-4-5";

/**
 * Runs real CLI startup in a child process confined to a fixture HOME and reports the model it hands
 * the session: the fixture's session factory records `options.model` and stops before any turn.
 */
async function startupModel(args: string[]): Promise<string | undefined> {
	using temp = TempDir.createSync("omp-preset-startup-");
	const script = `
		import { parseArgs } from ${JSON.stringify(path.join(sourceDir, "cli/args.ts"))};
		import { runRootCommand } from ${JSON.stringify(path.join(sourceDir, "main.ts"))};
		import { Settings } from ${JSON.stringify(path.join(sourceDir, "config/settings.ts"))};
		import { AuthStorage } from ${JSON.stringify(path.join(sourceDir, "session/auth-storage.ts"))};
		const args = ["--no-title", "--no-skills", "--no-rules", "--no-lsp", "--no-prewalk", "--no-session",
			...${JSON.stringify(args)}, "-p", "hello"];
		const settings = Settings.isolated({
			enabledModels: [${JSON.stringify(SONNET)}, ${JSON.stringify(OPUS)}],
			modelPresets: { deep: { modelRoles: { default: ${JSON.stringify(OPUS)} } } },
			retry: { enabled: false, modelFallback: false }, compaction: { enabled: false },
			marketplace: { autoUpdate: "off" }, telemetry: { otlpExportEnabled: false }
		});
		// Config, not a runtime override (which \`isolated\` writes): a launch override would outrank the preset.
		settings.setModelRole("default", ${JSON.stringify(SONNET)});
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "fixture-only");
		const stop = new Error("fixture captured the startup options");
		let observation = {};
		try {
			await runRootCommand(parseArgs(args), args, {
				settings, discoverAuthStorage: async () => authStorage,
				createAgentSession: async options => {
					observation.model = options.model && options.model.provider + "/" + options.model.id;
					throw stop;
				}
			});
		} catch (error) {
			if (error !== stop) observation.error = error instanceof Error ? error.message : String(error);
		} finally {
			authStorage.close();
		}
		console.log("OBSERVATION_PRESET:" + JSON.stringify(observation));
		process.exit(0);
	`;
	const home = temp.join("home");
	const proc = Bun.spawn([process.execPath, "--eval", script], {
		cwd: temp.path(),
		env: {
			PATH: process.env.PATH,
			HOME: home,
			USERPROFILE: home,
			PI_CODING_AGENT_DIR: path.join(home, ".omp", "agent"),
			PI_TEST_RUNTIME: "1",
			TMPDIR: process.env.TMPDIR,
			TMP: process.env.TMP,
			TEMP: process.env.TEMP,
			SystemRoot: process.env.SystemRoot,
			WINDIR: process.env.WINDIR,
			NO_COLOR: "1",
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		signal: AbortSignal.timeout(20_000),
	});
	try {
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		if (exitCode !== 0) throw new Error(`Startup fixture exited ${exitCode}: ${stderr}\n${stdout}`);
		const line = stdout.split("\n").find(row => row.startsWith("OBSERVATION_PRESET:"));
		if (!line) throw new Error(`Startup fixture produced no observation: ${stderr}\n${stdout}`);
		const observation = JSON.parse(line.slice("OBSERVATION_PRESET:".length)) as { model?: string; error?: string };
		if (observation.error) throw new Error(`Startup failed: ${observation.error}`);
		return observation.model;
	} finally {
		proc.kill();
		await proc.exited;
	}
}

describe("startup on a model preset", () => {
	// Startup resolves the scope and default model before the session exists; the preset must already decide them.
	test("--preset decides the startup default model inside an enabledModels scope", async () => {
		expect(await startupModel([])).toBe(SONNET);
		expect(await startupModel(["--preset", "deep"])).toBe(OPUS);
	});
});
