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

	test("waits for a project move before it closes the session", async () => {
		const rpc = await start("idle");
		try {
			rpc.send({ type: "prompt", message: "hello" });
			await rpc.frame("the turn's end", f => f.type === "session_settled");
			rpc.send({ type: "prompt", message: "/goaltest-move" });
			await rpc.frame("the freeze", f => f.message === "session frozen");
			rpc.child.stdin.end();

			expect(await rpc.exit()).toBe(0);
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
});
