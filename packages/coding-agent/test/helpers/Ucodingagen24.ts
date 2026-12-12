import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";

export function fileToolSession(cwd: string, settings: Settings): ToolSession {
	return {
		cwd,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => null,
		getSessionId: () => null,
		getPlanModeState: () => undefined,
		settings,
	} as unknown as ToolSession;
}

const cli = new URL("../../src/cli.ts", import.meta.url).href;
const mcpFixture = path.join(import.meta.dir, "../fixtures/resources-no-templates-mcp.ts");

const CHILD_ENV_PLUMBING: Record<string, true> = {
	PATH: true,
	Path: true,
	SystemRoot: true,
	TEMP: true,
	TMPDIR: true,
	APPDATA: true,
};

/** Host env the CLI child may legitimately need; provider credentials stay out so a test
 * never resolves through the host's live API keys. The fixture pins HOME, the agent dir
 * and the test runtime itself, so host PI_* are deliberately not forwarded. */
function testChildEnv(overrides: Record<string, string>): Record<string, string> {
	const env: Record<string, string> = { ...overrides };
	for (const [key, value] of Object.entries(Bun.env)) {
		if (value === undefined || key in env) continue;
		if (key in CHILD_ENV_PLUMBING || key.startsWith("OMP_")) env[key] = value;
	}
	return env;
}
export async function withReadProject(run: (project: ReadProject) => Promise<void>): Promise<void> {
	const temp = TempDir.createSync("omp-test-read-");
	try {
		const home = temp.join();
		const projectDir = temp.join("project");
		const agentDir = temp.join("agent");
		await Promise.all([fs.mkdir(projectDir), fs.mkdir(agentDir)]);
		const probe = temp.join("probe.ts");
		await run({
			projectDir,
			agentDir,
			async read(...inputs) {
				const commands = inputs.map(input => `await runCli(${JSON.stringify(["read", input])});`);
				await Bun.write(probe, [`import { runCli } from ${JSON.stringify(cli)};`, ...commands].join("\n"));
				const child = Bun.spawn([process.execPath, probe], {
					cwd: projectDir,
					stdout: "pipe",
					stderr: "pipe",
					env: testChildEnv({
						HOME: home,
						USERPROFILE: home,
						NO_COLOR: "1",
						PI_CODING_AGENT_DIR: agentDir,
						PI_TEST_RUNTIME: "1",
					}),
				});
				const [exitCode, output, error] = await Promise.all([
					child.exited,
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				return { exitCode, output, error };
			},
		});
	} finally {
		temp.removeSync();
	}
}

interface ReadProject {
	projectDir: string;
	agentDir: string;
	read(...inputs: string[]): Promise<{ exitCode: number; output: string; error: string }>;
}

export async function writeReadMcp(
	projectDir: string,
	args = [mcpFixture],
	env?: Record<string, string>,
): Promise<void> {
	const fixture = { type: "stdio", command: process.execPath, args, env };
	await Bun.write(path.join(projectDir, ".mcp.json"), JSON.stringify({ mcpServers: { fixture } }));
}
