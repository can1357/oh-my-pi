import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { readJsonl, TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

/** A model and a default role, so startup does not stop at "No default model selected". */
function writeModelConfig(agent: string): void {
	const model = {
		id: "test-model",
		name: "test-model",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 131072,
		maxTokens: 1024,
	};
	fs.writeFileSync(
		path.join(agent, "models.yml"),
		JSON.stringify({
			providers: {
				test: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", auth: "none", models: [model] },
			},
		}),
	);
	fs.writeFileSync(
		path.join(agent, "config.yml"),
		JSON.stringify({
			modelRoles: { default: "test/test-model" },
			retry: { enabled: false },
			compaction: { enabled: false },
		}),
	);
}

it("emits ready when the default sessions root is a file", async () => {
	using dir = TempDir.createSync("omp-sessions-root-");
	const home = dir.join("home");
	const agent = path.join(home, ".omp", "agent");
	fs.mkdirSync(agent, { recursive: true });
	fs.writeFileSync(path.join(agent, "sessions"), "");
	writeModelConfig(agent);
	const proc = Bun.spawn(
		[
			process.execPath,
			cliEntry,
			"--no-title",
			"--no-lsp",
			"--no-extensions",
			"--mode",
			"rpc",
			"--session-dir",
			dir.join("thread-sessions"),
		],
		{
			cwd: dir.path(),
			env: {
				PATH: process.env.PATH,
				HOME: home,
				USERPROFILE: home,
				TMPDIR: process.env.TMPDIR,
				NO_COLOR: "1",
				PI_TEST_RUNTIME: "1",
				...(process.env.PI_NATIVES_DIR ? { PI_NATIVES_DIR: process.env.PI_NATIVES_DIR } : {}),
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const abort = new AbortController();
	try {
		const first = await withTimeout(
			readJsonl<{ type?: string }>(proc.stdout, abort.signal).next(),
			20_000,
			"omp did not emit ready",
		);
		if (first.done) throw new Error(`omp exited before ready: ${await new Response(proc.stderr).text()}`);
		expect(first.value.type).toBe("ready");
	} finally {
		abort.abort();
		proc.kill();
		await proc.exited;
	}
}, 30_000);
