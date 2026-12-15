import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ClientSideConnection, ndJsonStream } from "@oh-my-pi/pi-utils/acp";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");
const generatedTitle = "🧪 FLAKY: Fix flaky park tests";
const userTitle = "My park tests";

describe("ACP CLI session titles", () => {
	it.each([
		{ mode: "emits a generated title by default", flags: [], noTitleEnv: undefined, autoTitle: true },
		{ mode: "honors --no-title", flags: ["--no-title"], noTitleEnv: undefined, autoTitle: false },
		{ mode: "honors PI_NO_TITLE=1", flags: [], noTitleEnv: "1", autoTitle: false },
	])(
		"$mode and accepts a client rename",
		async ({ flags, noTitleEnv, autoTitle }) => {
			await using root = TempDir.createSync("omp-acp-cli-titles-");
			const requests: string[] = [];
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					if (new URL(request.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 404 });
					const titleRequest = (await request.text()).includes("<title-request>");
					requests.push(titleRequest ? "title" : "prompt");
					const content = titleRequest
						? '<title emoji="🧪" code="FLAKY">Fix flaky park tests</title>'
						: "I found the flaky park test.";
					const chunk = {
						choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					};
					return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
						headers: { "content-type": "text/event-stream" },
					});
				},
			});
			try {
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
				await Bun.write(root.join(".omp", "config.yml"), "title:\n  icons: emoji\n");
				const proc = Bun.spawn(
					[
						process.execPath,
						cliEntry,
						"--mode",
						"acp",
						"--offline",
						"--no-extensions",
						"--no-tools",
						"--model",
						"loopback/test-model",
						...flags,
					],
					{
						cwd: root.path(),
						env: {
							...process.env,
							XDG_CONFIG_HOME: root.join("xdg"),
							XDG_DATA_HOME: root.join("xdg"),
							PI_CODING_AGENT_DIR: root.join("agent"),
							PI_NO_TITLE: noTitleEnv,
							NO_COLOR: "1",
						},
						stdin: "pipe",
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const stderr = new Response(proc.stderr).text();
				const timer = setTimeout(() => proc.kill(), 15_000);
				const titleReceived = Promise.withResolvers<void>();
				const titles: string[] = [];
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
							if (update.sessionUpdate !== "session_info_update" || !update.title) return;
							titles.push(update.title);
							if (update.title === generatedTitle) titleReceived.resolve();
						},
					}),
					ndJsonStream(writable, proc.stdout),
				);
				try {
					await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
					const { sessionId } = await client.newSession({ cwd: root.path(), mcpServers: [] });
					const turn = await client.prompt({
						sessionId,
						prompt: [{ type: "text", text: "Fix the flaky park tests." }],
					});
					expect(turn.stopReason).toBe("end_turn");
					if (autoTitle) {
						await Promise.race([
							titleReceived.promise,
							client.closed.then(() => {
								throw new Error(`ACP exited without the generated title: ${titles.join(", ")}`);
							}),
						]);
					}
					expect(await client.setSessionTitle({ sessionId, title: " My\npark tests " })).toEqual({
						title: userTitle,
					});
					const { sessions } = await client.listSessions({});
					expect(sessions.find(session => session.sessionId === sessionId)?.title).toBe(userTitle);
					await client.closeSession({ sessionId });
					proc.stdin.end();
					expect(await proc.exited, await stderr).toBe(0);
					await client.closed;
					expect(titles).toEqual(autoTitle ? [generatedTitle, userTitle] : [userTitle]);
					expect(requests).toEqual(autoTitle ? ["prompt", "title"] : ["prompt"]);
				} finally {
					clearTimeout(timer);
					if (proc.exitCode === null) proc.kill();
					await proc.exited;
				}
			} finally {
				server.stop(true);
			}
		},
		25_000,
	);
});
