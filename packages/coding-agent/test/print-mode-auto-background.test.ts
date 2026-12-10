import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { ptree, TempDir } from "@oh-my-pi/pi-utils";
import { RpcClient } from "../src/modes/rpc/rpc-client";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

interface CliFixture {
	command: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
}

/** Run the source CLI against a provider that calls Bash once and then answers with text. */
async function withBashProvider<T>(
	bashArgs: { command: string; timeout?: number },
	settings: object,
	run: (fixture: CliFixture) => Promise<T>,
): Promise<{ result: T; toolResult: string | undefined; modelInput: string }> {
	using tempDir = TempDir.createSync("omp-print-auto-bg-");
	let toolResult: string | undefined;
	let modelInput = "";
	const chunk = (delta: object, finish: string | null) =>
		`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { messages } = (await request.json()) as { messages: Array<{ role: string; content: unknown }> };
			modelInput = JSON.stringify(messages.filter(message => message.role !== "system"));
			const tool = messages.find(message => message.role === "tool");
			let body: string;
			if (tool) {
				toolResult ??= typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content);
				body = chunk({ role: "assistant", content: "done" }, null) + chunk({}, "stop");
			} else {
				const call = {
					index: 0,
					id: "call_1",
					type: "function",
					function: {
						name: "bash",
						arguments: JSON.stringify(bashArgs),
					},
				};
				body = chunk({ role: "assistant", tool_calls: [call] }, null) + chunk({}, "tool_calls");
			}
			return new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
		},
	});
	try {
		const agentDir = tempDir.join("home", ".omp", "agent");
		await Bun.write(
			path.join(agentDir, "models.yml"),
			JSON.stringify({
				providers: {
					fake: {
						baseUrl: `${server.url.origin}/v1`,
						api: "openai-completions",
						auth: "none",
						models: [
							{ id: "m", name: "M", reasoning: false, input: ["text"], contextWindow: 131072, maxTokens: 1024 },
						],
					},
				},
			}),
		);
		await Bun.write(
			path.join(agentDir, "config.yml"),
			JSON.stringify({
				modelRoles: { default: "fake/m" },
				retry: { enabled: false },
				compaction: { enabled: false },
				...settings,
			}),
		);
		const result = await run({
			command: [process.execPath, cliEntry, "--no-title", "--no-lsp", "--no-extensions"],
			cwd: tempDir.path(),
			env: {
				PATH: process.env.PATH,
				HOME: tempDir.join("home"),
				USERPROFILE: tempDir.join("home"),
				TMPDIR: process.env.TMPDIR,
				NO_COLOR: "1",
				PI_TEST_RUNTIME: "1",
			},
		});
		return { result, toolResult, modelInput };
	} finally {
		server.stop(true);
	}
}

function runPrint(bashArgs: { command: string; timeout?: number }, settings: object, extraArgs: string[]) {
	return withBashProvider(
		bashArgs,
		settings,
		({ command, cwd, env }) =>
			Bun.spawn([...command, "-p", ...extraArgs, "run it"], {
				cwd,
				env,
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
			}).exited,
	);
}

const slowForeground = { command: "sleep 0.6 && echo slow-finished", timeout: 1.3 };

describe("print mode bash auto-background", () => {
	test("keeps a slow foreground call in the foreground when async.printWake is off", async () => {
		const { result, toolResult } = await runPrint(slowForeground, { async: { printWake: false } }, []);
		expect(result).toBe(0);
		expect(toolResult).toContain("slow-finished");
		expect(toolResult).not.toContain("backgrounded");
	}, 60_000);

	// Print mode waits for the job result, so it backgrounds by default; --wait-async overrides printWake: false.
	test.each([
		{ name: "by default", settings: {}, extraArgs: [] },
		{
			name: "with --wait-async over async.printWake: false",
			settings: { async: { printWake: false } },
			extraArgs: ["--wait-async"],
		},
	])(
		"auto-backgrounds $name",
		async ({ settings, extraArgs }) => {
			const { result, toolResult } = await runPrint(slowForeground, settings, [...extraArgs, "--max-time", "30s"]);
			expect(result).toBe(0);
			expect(toolResult).toContain("[backgrounded as sleep");
		},
		60_000,
	);
});

describe("non-interactive Bash shell jobs", () => {
	test("--wait-async delivers an explicit background job before print mode exits", async () => {
		const { result, modelInput } = await runPrint(
			{ command: "(sleep 0.6; printf '%s-%s\\n' job finished) &", timeout: 5 },
			{ async: { printWake: false } },
			["--wait-async", "--max-time", "10s"],
		);
		expect(result).toBe(0);
		expect(modelInput).toContain("job-finished");
	}, 30_000);

	test("an explicit job with no timeout does not keep print mode open", async () => {
		const { result, toolResult } = await runPrint(
			{ command: "(while [[ ! -f release ]]; do sleep 0.05; done) &" },
			{},
			["--wait-async", "--max-time", "5s"],
		);
		expect(result).toBe(0);
		expect(toolResult).toContain("proc://");
	}, 30_000);

	test("RPC delivers a timed background job that finishes after the prompt returns", async () => {
		const { modelInput } = await withBashProvider(
			{
				command: "(while [[ ! -f release ]]; do sleep 0.05; done; printf '%s-%s\\n' job finished) &",
				timeout: 5,
			},
			{},
			async ({ command, cwd, env }) => {
				const client = new RpcClient({
					spawn: args => ptree.spawn([...command, ...args], { cwd, env, stdin: "pipe" }),
				});
				try {
					await client.start();
					await client.promptAndWait("run it");
					await Bun.write(path.join(cwd, "release"), "");
					await client.waitForSettled(5_000);
				} finally {
					await client.stop();
				}
			},
		);
		expect(modelInput).toContain("job-finished");
	}, 30_000);
});
