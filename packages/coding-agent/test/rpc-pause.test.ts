import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "./helpers/rejection";

const FIXTURE = path.join(import.meta.dir, "fixtures", "pause-rpc-agent.ts");

describe("RPC set_paused", () => {
	let temp: TempDir;
	let client: RpcClient;
	let changes: boolean[];

	beforeEach(async () => {
		temp = TempDir.createSync("omp-rpc-pause-");
		client = new RpcClient({ command: [process.execPath, FIXTURE], cwd: temp.path(), env: env() });
		await client.start();
		changes = [];
		client.onPausedChanged(paused => changes.push(paused));
	});

	afterEach(async () => {
		await client.stop();
		await temp.remove();
	});

	const env = () => ({ PI_CODING_AGENT_DIR: temp.path(), PI_NO_TITLE: "1" });

	/** Resolves with the next session event `match` accepts. Subscribe before the action that causes it. */
	function next(label: string, match: (event: AgentSessionEvent) => boolean): Promise<AgentSessionEvent> {
		const seen = Promise.withResolvers<AgentSessionEvent>();
		const unsubscribe = client.onSessionEvent(event => {
			if (!match(event)) return;
			unsubscribe();
			seen.resolve(event);
		});
		return withTimeout(seen.promise, 15_000, `Timed out waiting for ${label}`);
	}

	const roles = async () => (await client.getMessages()).map(message => message.role);

	/** Pause while a model call runs, then let it answer with a tool call. Resolves with the turn held before that tool. */
	async function pauseBeforeTool(): Promise<void> {
		const running = next("the model call", event => event.type === "notice" && event.source === "pausetest");
		await client.prompt("work");
		await running;
		expect(await client.setPaused(true)).toBe(true);

		const answered = next("the answer", event => event.type === "message_end" && event.message.role === "assistant");
		await client.prompt("/pausetest-answer");
		await answered;
	}

	test("lets a running model call finish, holds its tool, and goes on after the resume", async () => {
		expect((await client.getState()).paused).toBe(false);
		await pauseBeforeTool();

		expect(await client.getState()).toMatchObject({ paused: true, isStreaming: true });
		expect(await roles()).not.toContain("toolResult");

		const ended = next("the end of the turn", event => event.type === "agent_end");
		expect(await client.setPaused(false)).toBe(false);
		await ended;
		expect((await roles()).slice(-3)).toEqual(["assistant", "toolResult", "assistant"]);
		expect((await client.getState()).paused).toBe(false);
		expect(changes).toEqual([true, false]);
	}, 30_000);

	test("abort ends a held turn and keeps the pause, which then holds the next prompt", async () => {
		await pauseBeforeTool();
		await client.abort();
		expect(await client.getState()).toMatchObject({ paused: true, isStreaming: false });

		const before = await roles();
		await client.prompt("hello");
		expect(await client.getState()).toMatchObject({ paused: true, isStreaming: true });
		// The turn has not started, so its prompt is not in the transcript yet.
		expect(await roles()).toEqual(before);

		const ended = next("the end of the turn", event => event.type === "agent_end");
		await client.setPaused(false);
		await ended;
		expect(await roles()).toEqual([...before, "user", "assistant"]);
	}, 30_000);

	test("keeps a held prompt in the transcript when it is aborted", async () => {
		await client.setPaused(true);
		await client.prompt("hello");
		await client.abort();
		expect(await roles()).toEqual(["user", "assistant"]);
	}, 30_000);

	test("does not report omp's own hold, and reports a resume made during one", async () => {
		await client.prompt("/pausetest-hold");
		expect((await client.getState()).paused).toBe(false);

		await client.setPaused(true);
		await client.setPaused(true);
		expect(await client.setPaused(false)).toBe(false);
		expect((await client.getState()).paused).toBe(false);
		await client.prompt("/pausetest-release");
		await client.getState();
		expect(changes).toEqual([true, false]);
	}, 30_000);

	test("refuses a value that is not a boolean", async () => {
		expect(await rejectionOf(client.setPaused("no" as unknown as boolean))).toMatchObject({
			message: expect.stringMatching(/requires boolean paused/),
		});
		expect((await client.getState()).paused).toBe(false);
	}, 30_000);

	test.each([
		{ end: "the client disconnects", held: "model call", reload: false, move: false },
		{ end: "the client disconnects", held: "tool", reload: false, move: false },
		{ end: "the client disconnects", held: "tool", reload: true, move: false },
		{ end: "an extension shuts omp down", held: "tool", reload: true, move: false },
		{ end: "the client disconnects", held: "tool", reload: false, move: true },
		{ end: "the client disconnects", held: "tool", reload: true, move: true },
	])(
		"exits when $end with a $held held (/reload waiting: $reload, project moving: $move)",
		async ({ end, held, reload, move }) => {
			const child = Bun.spawn([process.execPath, FIXTURE], {
				cwd: temp.path(),
				env: { ...process.env, ...env() },
				stdin: "pipe",
				stdout: "pipe",
				stderr: "ignore",
			});
			try {
				const lines = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
				let text = "";
				const until = (part: string) =>
					withTimeout(
						(async () => {
							while (!text.includes(part)) {
								const { value, done } = await lines.read();
								if (done) throw new Error(`stdout closed before ${part}`);
								text += value;
							}
						})(),
						15_000,
						`Timed out waiting for ${part}`,
					);
				const send = (command: object) => {
					child.stdin.write(`${JSON.stringify(command)}\n`);
					child.stdin.flush();
				};

				await until('"type":"ready"');
				if (held === "tool") {
					send({ type: "prompt", message: "work" });
					await until("model call running");
					send({ type: "set_paused", paused: true });
					send({ type: "prompt", message: "/pausetest-answer" });
					await until('"stopReason":"toolUse"');
				} else {
					send({ type: "set_paused", paused: true });
					send({ type: "prompt", message: "hello" });
					await until('"type":"agent_start"');
				}

				if (reload) {
					send({ type: "prompt", message: "/reload" });
					await until("Reload queued");
				}
				// A running bash would refuse the move.
				const bash = reload && !move;
				if (bash) send({ id: "owed", type: "bash", command: "sleep 1; echo finished" });
				if (move) {
					send({ type: "prompt", message: "/pausetest-move" });
					await until("session frozen");
				}
				if (end === "the client disconnects") child.stdin.end();
				else send({ type: "prompt", message: "/pausetest-shutdown" });
				// Dispose needs the output read to the end.
				const rest = (async () => {
					for (let read = await lines.read(); !read.done; read = await lines.read()) text += read.value;
				})();
				expect(await withTimeout(child.exited, 15_000, "omp stayed alive")).toBe(0);
				await rest;
				if (move) {
					// omp waited for the move, and closed the transcript in its new place.
					expect(await fs.readdir(temp.path())).not.toContain("sessions");
					const [file] = (await fs.readdir(path.join(temp.path(), "moved"))).filter(name =>
						name.endsWith(".jsonl"),
					);
					expect(await Bun.file(path.join(temp.path(), "moved", file!)).text()).toContain('"read-1"');
				}
				if (bash) {
					// Work that does not depend on the held turn still finishes and answers.
					const owed = text.split("\n").find(line => line.includes('"id":"owed"'));
					expect(JSON.parse(owed!)).toMatchObject({ success: true, data: { output: "finished\n", exitCode: 0 } });
				}
			} finally {
				child.kill("SIGKILL");
			}
		},
		45_000,
	);
});
