import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { removeWithRetries, TempDir } from "@oh-my-pi/pi-utils";
import {
	__resetProfileSnapshotForTests,
	APP_NAME,
	getActiveProfile,
	getAgentDbPath,
	getAgentDir,
	setAgentDir,
	setProfile,
	VERSION,
} from "@oh-my-pi/pi-utils/dirs";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import { createProductionChildEnv } from "../../../scripts/test-env";
import { runCli } from "../src/cli";
import * as profileAliasCli from "../src/cli/profile-alias";

const repoRoot = path.resolve(import.meta.dir, "..", "..", "..");
const cliEntry = path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts");

async function runProbe(args: string[], marker: string, env: Record<string, string | undefined>, cwd: string) {
	const probe = path.join(cwd, "probe.ts");
	await Bun.write(
		probe,
		[
			`import { runCli } from ${JSON.stringify(url.pathToFileURL(cliEntry).href)};`,
			`await runCli(${JSON.stringify(args)});`,
			`process.stdout.write(${marker});`,
		].join("\n"),
	);
	const home = path.join(cwd, "home");
	using production = createProductionChildEnv();
	const proc = Bun.spawn([process.execPath, probe], {
		cwd: repoRoot,
		stdout: "pipe",
		stderr: "pipe",
		// As production: a test process reads no agent dir's .env.
		env: {
			...production.env,
			HOME: home,
			USERPROFILE: home,
			PI_CONFIG_DIR: ".test-config",
			PI_NO_TITLE: "1",
			NO_COLOR: "1",
			OMP_PROFILE: undefined,
			PI_PROFILE: undefined,
			PI_CODING_AGENT_DIR: undefined,
			OMP_PROFILE_BOOTSTRAP_SENTINEL: undefined,
			...env,
		},
	});
	// Awaited here, so the child has exited before its home is removed.
	return await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
}

const ENV_KEYS = ["PI_CONFIG_DIR", "OMP_PROFILE", "PI_PROFILE", "PI_CODING_AGENT_DIR"] as const;

describe("global --profile flag", () => {
	let configDir = "";
	let originalProfile: string | undefined;
	let originalAgentDir = "";
	let originalEnv: Array<string | undefined>;

	beforeEach(() => {
		originalProfile = getActiveProfile();
		originalAgentDir = getAgentDir();
		originalEnv = ENV_KEYS.map(key => process.env[key]);
		configDir = `.omp-profile-cli-test-${Snowflake.next()}`;
		process.env.PI_CONFIG_DIR = configDir;
		process.exitCode = 0;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		setProfile(undefined);
		const oldConfig = originalEnv[0];
		if (oldConfig === undefined) delete process.env.PI_CONFIG_DIR;
		else process.env.PI_CONFIG_DIR = oldConfig;
		if (originalProfile) setProfile(originalProfile);
		else if (originalEnv[3] !== undefined) setAgentDir(originalAgentDir);
		for (const [index, key] of ENV_KEYS.entries()) {
			const value = originalEnv[index];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		__resetProfileSnapshotForTests();
		process.exitCode = 0;
		await removeWithRetries(path.join(os.homedir(), configDir));
	});

	it.each(["flag", "environment"])("activates a profile from the %s before dispatch", async source => {
		const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		const argv = ["--version"];
		if (source === "flag") argv.unshift("--profile=work");
		else {
			setProfile(undefined);
			process.env.OMP_PROFILE = "work";
			delete process.env.PI_PROFILE;
		}
		await runCli(argv);
		expect(process.exitCode).toBe(0);
		expect(write.mock.calls.map(([chunk]) => String(chunk)).join("")).toContain(`${APP_NAME}/${VERSION}`);
		expect(getActiveProfile()).toBe("work");
		const agent = path.join(os.homedir(), configDir, "profiles", "work", "agent");
		expect(getAgentDir()).toBe(agent);
		expect(getAgentDbPath()).toBe(path.join(agent, "agent.db"));
	});

	it.each([
		["no profile given", {}],
		["another profile inherited from the environment", { OMP_PROFILE: "home" }],
	] as const)(
		"resumes a session file in the profile that owns it with %s (#22120)",
		async (_case, env) => {
			using root = TempDir.createSync("omp-profile-cli-resume-");
			const file = root.join("home", ".test-config", "profiles", "work", "agent", "sessions", "s.jsonl");
			const [stdout, stderr, exit] = await runProbe(
				["--resume", file, "--help"],
				'"\\nPROFILE=" + process.env.OMP_PROFILE',
				env,
				root.path(),
			);
			expect(exit, stderr).toBe(0);
			expect(stdout).toContain("PROFILE=work");
			if ("OMP_PROFILE" in env) expect(stderr).toContain('Resuming in profile "work"');
			else expect(stderr).not.toContain("Resuming in profile");
		},
		30_000,
	);

	it("refuses an explicit --profile other than the session file's owner", async () => {
		using root = TempDir.createSync("omp-profile-cli-resume-conflict-");
		const file = root.join("home", ".test-config", "profiles", "work", "agent", "sessions", "s.jsonl");
		const [, stderr, exit] = await runProbe(
			["--profile", "home", `--resume=${file}`, "--help"],
			'""',
			{},
			root.path(),
		);
		expect(exit).toBe(1);
		expect(stderr).toContain('belongs to profile "work"');
	}, 30_000);

	it("installs a shell alias and exits before command dispatch", async () => {
		const installSpy = vi.spyOn(profileAliasCli, "installProfileAlias").mockResolvedValue({
			shell: "bash",
			configPath: "/home/me/.bashrc",
			aliasName: "omp-work",
			profile: "work",
			command: "omp --profile=work",
			reloadedWith: ". '/home/me/.bashrc'",
		});
		const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

		await runCli(["--profile", "work", "--alias", "omp-work", "--version"]);

		expect(process.exitCode).toBe(0);
		expect(installSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				profile: "work",
				aliasName: "omp-work",
			}),
		);
		const output = outSpy.mock.calls.map(call => String(call[0] ?? "")).join("\n");
		expect(output).toContain("Created omp-work");
		expect(output).not.toContain(`${APP_NAME}/${VERSION}`);
	});

	it("rejects missing profile values without dispatching", async () => {
		const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

		await runCli(["--profile", "--version"]);

		expect(process.exitCode).toBe(1);
		expect(errSpy.mock.calls.map(call => String(call[0] ?? "")).join("\n")).toContain(
			"--profile requires a profile name",
		);
		expect(outSpy).not.toHaveBeenCalled();
	});

	it("loads the profile's agent .env before command modules import pi-utils env", async () => {
		using root = TempDir.createSync("omp-profile-cli-env-");
		const config = root.join("home", ".test-config");
		await Promise.all([
			Bun.write(path.join(config, "agent", ".env"), "OMP_PROFILE_BOOTSTRAP_SENTINEL=default\n"),
			Bun.write(path.join(config, "profiles", "work", "agent", ".env"), "OMP_PROFILE_BOOTSTRAP_SENTINEL=work\n"),
		]);
		const [stdout, stderr, exit] = await runProbe(
			["--profile", "work", "--help"],
			'"\\nSENTINEL=" + (Bun.env.OMP_PROFILE_BOOTSTRAP_SENTINEL ?? "")',
			{},
			root.path(),
		);
		expect(exit, stderr).toBe(0);
		expect(stdout).toContain("SENTINEL=work");
		expect(stdout).not.toContain("SENTINEL=default");
	}, 30_000);

	it("handles an invalid OMP_PROFILE at dispatch instead of crashing the module import", async () => {
		using root = TempDir.createSync("omp-profile-cli-env-bad-");
		const [stdout, stderr, exit] = await runProbe(["--version"], '"HANDLED"', { OMP_PROFILE: ".." }, root.path());
		expect(stdout, stderr).toContain("HANDLED");
		expect(stderr).toContain("Invalid OMP profile");
		expect(exit).toBe(1);
	}, 30_000);
});
