/**
 * `omp acp` has no local terminal overlay, so a `pty: true` bash call from the model must still run
 * its command and hand the output back.
 */
import { expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type Client, ClientSideConnection, ndJsonStream } from "@oh-my-pi/pi-utils/acp";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

interface ChatRequest {
	messages: { role: string; content: unknown }[];
}

/** A loopback OpenAI-compatible provider that calls `bash` with `args` once, then ends the turn. */
function bashCallingProvider(args: { command: string; pty: boolean }) {
	const toolResults: string[] = [];
	const call = {
		index: 0,
		id: "call_1",
		type: "function",
		function: { name: "bash", arguments: JSON.stringify(args) },
	};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { messages }: ChatRequest = JSON.parse(await request.text());
			const result = messages.find(message => message.role === "tool");
			if (result) toolResults.push(JSON.stringify(result.content));
			const choice = result
				? { index: 0, delta: { role: "assistant", content: "done" }, finish_reason: "stop" }
				: { index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" };
			const chunk = {
				id: "chunk",
				object: "chat.completion.chunk",
				created: 1,
				model: "loopback-model",
				choices: [choice],
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	return { server, toolResults };
}

const client: Client = {
	requestPermission: async ({ options }) => ({
		outcome: { outcome: "selected", optionId: options.find(option => option.kind === "allow_once")!.optionId },
	}),
	sessionUpdate: async () => {},
};

test("a pty bash call over ACP runs without a terminal and returns its output", async () => {
	using temp = TempDir.createSync("omp-acp-bash-pty-");
	const home = temp.join("home");
	const { server, toolResults } = bashCallingProvider({ command: "echo pty-$((40 + 2))", pty: true });
	const loopback = {
		baseUrl: `${server.url.origin}/v1`,
		api: "openai-completions",
		auth: "none",
		models: [{ id: "loopback-model", reasoning: false }],
	};
	await Bun.write(path.join(home, ".omp", "agent", "models.yml"), JSON.stringify({ providers: { loopback } }));
	const proc = Bun.spawn([process.execPath, cliEntry, "acp"], {
		cwd: temp.path(),
		env: {
			PATH: Bun.env.PATH,
			HOME: home,
			USERPROFILE: home,
			TMPDIR: Bun.env.TMPDIR,
			OMP_DAEMON_DIR: temp.join("daemon"),
			NO_COLOR: "1",
			PI_TEST_RUNTIME: "1",
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
	});
	try {
		const stdin = new WritableStream<Uint8Array>({
			async write(chunk) {
				proc.stdin.write(chunk);
				await proc.stdin.flush();
			},
		});
		const connection = new ClientSideConnection(() => client, ndJsonStream(stdin, proc.stdout));
		// Form elicitation is what gives the session a tool UI, and with it the PTY gate something to accept.
		await connection.initialize({ protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } });
		const { sessionId } = await connection.newSession({ cwd: temp.path(), mcpServers: [] });
		await connection.prompt({ sessionId, prompt: [{ type: "text", text: "Run it." }] });

		expect(toolResults).toHaveLength(1);
		expect(toolResults[0]).toContain("pty-42");
		expect(toolResults[0]).toContain("[pty unavailable; ran without]");
	} finally {
		proc.kill("SIGKILL");
		await proc.exited;
		server.stop(true);
	}
}, 60_000);
