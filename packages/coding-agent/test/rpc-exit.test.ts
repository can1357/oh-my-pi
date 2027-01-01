import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isRecord, readJsonl, TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const FIXTURE = path.join(import.meta.dir, "fixtures", "goal-rpc-agent.ts");

describe("RPC exit", () => {
	let temp: TempDir;

	beforeEach(() => {
		temp = TempDir.createSync("omp-rpc-exit-");
	});

	afterEach(async () => {
		await temp.remove();
	});

	/** Starts omp; with the "slow" script, the first model call never answers by itself. */
	async function start(script: "slow" | "idle" = "slow") {
		const child = Bun.spawn([process.execPath, FIXTURE], {
			cwd: temp.path(),
			env: {
				...process.env,
				PI_CODING_AGENT_DIR: temp.path(),
				PI_NO_TITLE: "1",
				GOAL_RPC_SCRIPT: script,
				GOAL_RPC_PERSIST: "1",
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
		});
		const frames: Record<string, unknown>[] = [];
		let wake = Promise.withResolvers<void>();
		const read = (async () => {
			for await (const frame of readJsonl<unknown>(child.stdout)) {
				if (isRecord(frame)) frames.push(frame);
				wake.resolve();
				wake = Promise.withResolvers<void>();
			}
		})();
		const frame = (label: string, match: (frame: Record<string, unknown>) => boolean) =>
			withTimeout(
				(async () => {
					while (!frames.some(match)) await wake.promise;
				})(),
				15_000,
				`Timed out waiting for ${label}`,
			);
		await frame("ready", f => f.type === "ready");
		return {
			child,
			frames,
			frame,
			send: (...commands: object[]) => {
				for (const command of commands) child.stdin.write(`${JSON.stringify(command)}\n`);
				child.stdin.flush();
			},
			exit: async () => {
				const code = await withTimeout(child.exited, 10_000, "omp stayed alive");
				await read;
				return code;
			},
		};
	}

	const TURN = { type: "prompt", message: "start a long turn" };
	const RELOAD = { type: "prompt", message: "/reload" };

	test.each(["the client disconnects", "an extension shuts omp down"])(
		"drops a reload that waits for the turn when %s, and still answers a running bash",
		async end => {
			const rpc = await start();
			try {
				rpc.send(TURN);
				await rpc.frame("the turn", f => f.type === "turn_start");
				rpc.send(RELOAD);
				await rpc.frame("the queued reload", f => String(f.text).startsWith("Reload queued"));
				rpc.send({ id: "owed", type: "bash", command: "sleep 1; echo finished" });

				if (end === "the client disconnects") rpc.child.stdin.end();
				else rpc.send({ type: "prompt", message: "/goaltest-shutdown" });

				expect(await rpc.exit()).toBe(0);
				expect(rpc.frames.find(f => f.id === "owed")).toMatchObject({
					success: true,
					data: { output: "finished\n", exitCode: 0 },
				});
			} finally {
				rpc.child.kill("SIGKILL");
			}
		},
		30_000,
	);

	test("exits when an extension asks for it while only a waiting reload is left", async () => {
		const rpc = await start();
		try {
			rpc.send(TURN);
			await rpc.frame("the turn", f => f.type === "turn_start");
			rpc.send({ type: "prompt", message: "/goaltest-shutdown later" }, RELOAD);
			await rpc.frame("the queued reload", f => String(f.text).startsWith("Reload queued"));
			// No further frame: nothing but the request itself can start the exit.
			expect(await rpc.exit()).toBe(0);
		} finally {
			rpc.child.kill("SIGKILL");
		}
	}, 30_000);

	test("finishes a reload of an idle session sent right before the client disconnects", async () => {
		const rpc = await start("idle");
		try {
			rpc.send(RELOAD);
			rpc.child.stdin.end();
			expect(await rpc.exit()).toBe(0);
			expect(rpc.frames.map(f => f.text)).toContainEqual(expect.stringMatching(/^Reloaded/));
		} finally {
			rpc.child.kill("SIGKILL");
		}
	}, 30_000);

	test.each(["the client disconnects", "an extension shuts omp down"])(
		"gives up on a stuck project move when %s with a command waiting for it",
		async end => {
			const rpc = await start("idle");
			try {
				if (end === "an extension shuts omp down")
					rpc.send({ type: "prompt", message: "/goaltest-shutdown later" });
				rpc.send({ type: "prompt", message: "/goaltest-move stuck" });
				await rpc.frame("the freeze", f => f.message === "session frozen");
				rpc.send({ id: "stuck", type: "bash", command: "echo never" });
				// The extension's own request must be enough: no further frame follows it.
				if (end === "the client disconnects") rpc.child.stdin.end();
				expect(await rpc.exit()).toBe(1);
				expect(rpc.frames).toContainEqual(expect.objectContaining({ type: "notice", source: "project-move" }));
			} finally {
				rpc.child.kill("SIGKILL");
			}
		},
		30_000,
	);

	test("gives up on a stuck project move when an extension shuts omp down with nothing left to drain", async () => {
		const rpc = await start("idle");
		try {
			rpc.send({ type: "prompt", message: "/goaltest-shutdown later" });
			rpc.send({ type: "prompt", message: "/goaltest-move stuck" });
			await rpc.frame("the freeze", f => f.message === "session frozen");
			await Bun.sleep(700);
			// Its end is what starts the shutdown sequence, which then meets the move itself.
			rpc.send({ type: "get_state" });
			expect(await rpc.exit()).toBe(1);
			expect(rpc.frames.filter(f => f.type === "notice" && f.source === "project-move")).toHaveLength(1);
		} finally {
			rpc.child.kill("SIGKILL");
		}
	}, 30_000);

	test("waits for a project move before it closes the session", async () => {
		const rpc = await start("idle");
		try {
			rpc.send({ type: "prompt", message: "hello" });
			await rpc.frame("the turn's end", f => f.type === "session_settled");
			rpc.send({ type: "prompt", message: "/goaltest-move" });
			await rpc.frame("the freeze", f => f.message === "session frozen");
			rpc.send({ id: "owed", type: "bash", command: "echo finished" });
			rpc.child.stdin.end();

			expect(await rpc.exit()).toBe(0);
			expect(rpc.frames.find(f => f.id === "owed")).toMatchObject({ success: true, data: { output: "finished\n" } });
			const moved = path.join(temp.path(), "moved");
			const file = (await fs.readdir(moved)).find(name => name.endsWith(".jsonl"));
			expect(await Bun.file(path.join(moved, file!)).text()).toContain("hello");
		} finally {
			rpc.child.kill("SIGKILL");
		}
	}, 30_000);

	test("drops a reload that only starts to wait after the client disconnected", async () => {
		const rpc = await start();
		try {
			rpc.send(TURN, RELOAD);
			rpc.child.stdin.end();
			expect(await rpc.exit()).toBe(0);
		} finally {
			rpc.child.kill("SIGKILL");
		}
	}, 30_000);

	/** The prompt `p` was answered, and then reported aborted exactly once. */
	function expectAnsweredAsAborted(frames: Record<string, unknown>[]) {
		const answered = frames.findIndex(f => f.id === "p" && f.type === "response");
		expect(frames[answered]).toMatchObject({ success: true });
		const results = frames.filter(f => f.type === "prompt_result" && f.id === "p");
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({ status: "aborted" });
		expect(frames.indexOf(results[0])).toBeGreaterThan(answered);
	}

	test("stops a job wake held by the pause when the client disconnects, and answers the prompt waiting on it", async () => {
		const rpc = await start("idle");
		try {
			rpc.send(
				{ type: "prompt", message: "/goaltest-hold-job" },
				{ type: "set_paused", paused: true },
				{ type: "prompt", message: "/goaltest-release-job" },
			);
			await rpc.frame("the wake turn", f => f.type === "agent_start");
			rpc.send({ id: "p", type: "prompt", message: "hello" });
			rpc.child.stdin.end();

			expect(await rpc.exit()).toBe(0);
			expectAnsweredAsAborted(rpc.frames);
			// The held run was stopped, not resumed.
			expect(rpc.frames.filter(f => f.type === "paused_changed" && f.paused === false)).toHaveLength(0);
		} finally {
			rpc.child.kill("SIGKILL");
		}
	}, 30_000);

	test("stops a wake held by a pause that engages after an extension asked omp to exit", async () => {
		const rpc = await start();
		try {
			rpc.send({ type: "prompt", message: "/goaltest-wake" });
			rpc.send({ id: "stalled", type: "prompt", message: "/goaltest-await-stall" });
			await rpc.frame("the stalled model call", f => f.id === "stalled" && f.type === "response");
			rpc.send({ id: "reload", type: "prompt", message: "/reload" });
			await rpc.frame("the queued reload", f => String(f.text).startsWith("Reload queued"));
			// `p` waits for the wake turn to end before it is answered, so it is still owed a response.
			rpc.send(
				{ type: "prompt", message: "/goaltest-shutdown later" },
				{ id: "p", type: "prompt", message: "hello" },
			);
			// The exit drops the waiting reload: that report is the first frame the exit produced.
			await rpc.frame("the dropped reload", f => String(f.text).startsWith("Reload failed"));
			// Only now does the pause engage, while accepted commands still drain.
			rpc.send({ type: "set_paused", paused: true });
			await rpc.frame("the pause", f => f.type === "paused_changed" && f.paused === true);
			// The stalled call answers with a tool call, which the pause holds.
			rpc.send({ type: "prompt", message: "/goaltest-release" });

			expect(await rpc.exit()).toBe(0);
			expectAnsweredAsAborted(rpc.frames);
			expect(rpc.frames.filter(f => f.type === "paused_changed" && f.paused === false)).toHaveLength(0);
		} finally {
			rpc.child.kill("SIGKILL");
		}
	}, 30_000);
});
