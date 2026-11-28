import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

interface ChatMessage {
	role: string;
	content: unknown;
}

/**
 * Runs `omp -p` against a scripted OpenAI-compatible server: the first request answers with one
 * foreground `bash` call that outlives the auto-background threshold, every later one with text.
 * Returns the bash tool result the model received.
 */
async function runSlowBashCall(
	settings: object,
	extraArgs: string[],
): Promise<{ exitCode: number; toolResult: string | undefined }> {
	using tempDir = TempDir.createSync("@omp-print-auto-bg-");
	let toolResult: string | undefined;
	const chunk = (delta: object, finish: string | null) =>
		`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { messages } = (await request.json()) as { messages: ChatMessage[] };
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
					function: { name: "bash", arguments: JSON.stringify({ command: "sleep 2 && echo slow-finished" }) },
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
				bash: { autoBackground: { enabled: true, thresholdMs: 500 } },
				...settings,
			}),
		);
		const proc = Bun.spawn(
			[process.execPath, cliEntry, "--no-title", "--no-lsp", "--no-extensions", "-p", ...extraArgs, "run it"],
			{
				cwd: tempDir.path(),
				env: {
					PATH: process.env.PATH,
					HOME: tempDir.join("home"),
					USERPROFILE: tempDir.join("home"),
					TMPDIR: process.env.TMPDIR,
					NO_COLOR: "1",
					PI_TEST_RUNTIME: "1",
				},
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
			},
		);
		const exitCode = await proc.exited;
		return { exitCode, toolResult };
	} finally {
		server.stop(true);
	}
}

describe("print mode bash auto-background", () => {
	test("keeps a slow foreground call in the foreground when async.printWake is off", async () => {
		const { exitCode, toolResult } = await runSlowBashCall({ async: { printWake: false } }, []);
		expect(exitCode).toBe(0);
		expect(toolResult).toContain("slow-finished");
		expect(toolResult).not.toContain("backgrounded");
	}, 60_000);

	test("auto-backgrounds by default, since print mode waits for the job result", async () => {
		const { exitCode, toolResult } = await runSlowBashCall({}, ["--max-time", "30s"]);
		expect(exitCode).toBe(0);
		expect(toolResult).toContain("[backgrounded as bg_1");
	}, 60_000);

	test("--wait-async overrides async.printWake: false", async () => {
		const { exitCode, toolResult } = await runSlowBashCall({ async: { printWake: false } }, [
			"--wait-async",
			"--max-time",
			"30s",
		]);
		expect(exitCode).toBe(0);
		expect(toolResult).toContain("[backgrounded as bg_1");
	}, 60_000);
});
