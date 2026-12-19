/**
 * Contract: when the RPC client goes away (stdin closes), RPC mode disposes the session, and the steer and follow-up
 * messages it acknowledged behind a running turn are saved in the session file, not lost with the process.
 */
import { expect, test } from "bun:test";
import * as path from "node:path";
import type { RpcCommand } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isRecord, readJsonl, TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const WAIT_MS = 10_000;

test("saves the steer and follow-up an RPC client queued behind a running turn when it disconnects", async () => {
	await using dir = await TempDir.create("omp-rpc-queued-close-");
	const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures", "queued-close-rpc-agent.ts")], {
		cwd: dir.path(),
		env: { ...Bun.env, PI_CODING_AGENT_DIR: dir.path(), PI_NO_TITLE: "1" },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "inherit",
	});
	const frames: Record<string, unknown>[] = [];
	const reader = readJsonl<unknown>(child.stdout)[Symbol.asyncIterator]();
	const until = (description: string, done: () => boolean, timeoutMs = WAIT_MS) =>
		withTimeout(
			(async () => {
				while (!done()) {
					const next = await reader.next();
					if (next.done) throw new Error(`RPC output ended while waiting for ${description}`);
					if (isRecord(next.value)) frames.push(next.value);
				}
			})(),
			timeoutMs,
			`RPC timed out waiting for ${description}`,
		);
	const send = async (command: RpcCommand) => {
		child.stdin.write(`${JSON.stringify(command)}\n`);
		await child.stdin.flush();
	};
	const responseTo = (id: string) => frames.find(frame => frame.type === "response" && frame.id === id);

	try {
		// Cold Bun child startup loads RPC dependencies before emitting `ready`.
		await until("ready", () => frames.some(frame => frame.type === "ready"), 20_000);
		await send({ type: "prompt", id: "P", message: "long turn" });
		// Once the turn's request is out, the steer waits behind it instead of joining the first poll.
		await until("the turn to start", () => frames.some(frame => frame.type === "turn_start"));
		await send({ type: "steer", id: "S", message: "use the new API instead" });
		await send({ type: "follow_up", id: "F", message: "then run the tests" });
		await until("both commands to be answered", () => responseTo("S") !== undefined && responseTo("F") !== undefined);
		expect([responseTo("S")?.success, responseTo("F")?.success]).toEqual([true, true]);

		child.stdin.end();
		expect(await withTimeout(child.exited, WAIT_MS, "RPC fixture did not exit")).toBe(0);
	} finally {
		child.kill("SIGKILL");
		await child.exited;
	}

	const files = await Array.fromAsync(new Bun.Glob("**/*.jsonl").scan({ cwd: path.join(dir.path(), "sessions") }));
	expect(files).toHaveLength(1);
	const saved = await SessionManager.open(path.join(dir.path(), "sessions", files[0]!));
	const userTexts = saved.getBranch().flatMap(entry => {
		if (entry.type !== "message" || entry.message.role !== "user") return [];
		const { content } = entry.message;
		return [
			typeof content === "string" ? content : content.map(part => (part.type === "text" ? part.text : "")).join(""),
		];
	});
	expect(userTexts).toEqual(["long turn", "use the new API instead", "then run the tests"]);
}, 30_000);
