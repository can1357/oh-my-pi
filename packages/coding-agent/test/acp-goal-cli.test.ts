import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ClientSideConnection, ndJsonStream } from "@oh-my-pi/pi-utils/acp";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

async function runCliGoalSession(configYaml: string) {
	const root = TempDir.createSync("omp-acp-goal-cli-");
	const requestBodies: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 404 });
			const body = await request.text();
			requestBodies.push(body);
			const content = requestBodies.length === 1 ? "goal step one" : "goal step two";
			const chunk = {
				choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});

	await Bun.write(
		root.join("agent", "models.yml"),
		JSON.stringify({
			providers: {
				loopback: {
					api: "openai-completions",
					auth: "none",
					baseUrl: `${server.url.origin}/v1`,
					models: [
						{
							id: "test-model",
							name: "Test model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128_000,
							maxTokens: 4096,
						},
					],
				},
			},
		}),
	);
	await Bun.write(root.join("agent", "config.yml"), configYaml);
	await Bun.write(root.join(".omp", "config.yml"), configYaml);

	const proc = Bun.spawn(
		[
			process.execPath,
			cliEntry,
			"--mode",
			"acp",
			"--offline",
			"--no-extensions",
			"--no-title",
			"--model",
			"loopback/test-model",
		],
		{
			cwd: root.path(),
			env: {
				...process.env,
				XDG_CONFIG_HOME: root.join("xdg"),
				XDG_DATA_HOME: root.join("xdg"),
				PI_CODING_AGENT_DIR: root.join("agent"),
				PI_NO_TITLE: "1",
				NO_COLOR: "1",
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const stderr = new Response(proc.stderr).text();
	const timer = setTimeout(() => proc.kill(), 20_000);
	const goalSnapshots: unknown[] = [];
	const assistantTexts: string[] = [];
	let commandNames: string[] = [];
	let commandsReady = Promise.withResolvers<string[]>();
	const writable = new WritableStream<Uint8Array>({
		write(chunk) {
			proc.stdin.write(chunk);
			proc.stdin.flush();
		},
	});
	const client = new ClientSideConnection(
		() => ({
			requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
			sessionUpdate: async ({ update }) => {
				if (update.sessionUpdate === "available_commands_update") {
					commandNames = update.availableCommands.map(command => command.name);
					const gate = commandsReady;
					commandsReady = Promise.withResolvers<string[]>();
					gate.resolve(commandNames);
				} else if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
					assistantTexts.push(update.content.text);
				} else if (update.sessionUpdate === "session_info_update" && "_meta" in update) {
					const meta = update._meta;
					if (meta && typeof meta === "object" && "omp/goal" in meta) {
						goalSnapshots.push(meta["omp/goal"]);
					}
				}
			},
		}),
		ndJsonStream(writable, proc.stdout),
	);
	let closed = false;
	const close = async (sessionId?: string) => {
		if (closed) return;
		closed = true;
		clearTimeout(timer);
		try {
			if (sessionId) await client.closeSession({ sessionId });
			proc.stdin.end();
			expect(await proc.exited, await stderr).toBe(0);
			await client.closed;
		} finally {
			if (proc.exitCode === null) proc.kill();
			await proc.exited;
			server.stop(true);
			root.removeSync();
		}
	};
	return {
		client,
		cwd: root.path(),
		goalSnapshots,
		assistantTexts,
		nextCommandNames: (): Promise<string[]> => commandsReady.promise,
		modelCalls: () => requestBodies.length,
		close,
	};
}

describe("omp --mode acp /goal end to end", () => {
	it("runs goal continuations inside one prompt with acp opt-in and reports goal state", async () => {
		const session = await runCliGoalSession("goal:\n  continuationModes: [interactive, acp]\n");
		const { client } = session;
		let sessionId: string | undefined;
		try {
			await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
			({ sessionId } = await client.newSession({ cwd: session.cwd, mcpServers: [] }));

			const names = await session.nextCommandNames();
			expect(names).toContain("goal");
			expect(names).toContain("guided-goal");

			const turn = await client.prompt({
				sessionId,
				prompt: [{ type: "text", text: "/goal Ship the release" }],
			});
			expect(turn.stopReason).toBe("end_turn");
			expect(session.modelCalls()).toBe(2);
			expect(session.assistantTexts.join("")).toContain("goal step one");
			expect(session.assistantTexts.join("")).toContain("goal step two");
			expect(session.goalSnapshots).toContainEqual(
				expect.objectContaining({ objective: "Ship the release", status: "active" }),
			);

			const drop = await client.prompt({
				sessionId,
				prompt: [{ type: "text", text: "/goal drop" }],
			});
			expect(drop.stopReason).toBe("end_turn");
			expect(session.modelCalls()).toBe(2);
			expect(session.goalSnapshots.at(-1)).toBeNull();
		} finally {
			await session.close(sessionId);
		}
	}, 30_000);

	it("does not auto-continue goals when goal.continuationModes uses its default", async () => {
		const session = await runCliGoalSession("goal:\n  enabled: true\n");
		const { client } = session;
		let sessionId: string | undefined;
		try {
			await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
			({ sessionId } = await client.newSession({ cwd: session.cwd, mcpServers: [] }));
			const turn = await client.prompt({
				sessionId,
				prompt: [{ type: "text", text: "/goal Ship the release" }],
			});
			expect(turn.stopReason).toBe("end_turn");
			expect(session.modelCalls()).toBe(1);
			expect(session.goalSnapshots).toContainEqual(
				expect.objectContaining({ objective: "Ship the release", status: "active" }),
			);
		} finally {
			await session.close(sessionId);
		}
	}, 30_000);
});
