import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient, RpcCommandError } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { RpcBtwHistoryRecord } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { BtwHistoryRecord } from "@oh-my-pi/pi-coding-agent/session/btw-history";
import { isRecord, readJsonl, removeWithRetries } from "@oh-my-pi/pi-utils";

import { rejectionOf } from "./helpers/rejection";

const command = [process.execPath, path.join(import.meta.dir, "fixtures", "btw-rpc-agent.ts")];
const historyEntry = (sessionFile: string, id: string, ext = "json") =>
	path.join(sessionFile.replace(/\.jsonl$/, ""), "btw-history", `entry-${id}.${ext}`);

describe("RPC /btw", () => {
	let client: RpcClient | undefined;
	let directory: string | undefined;

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		if (directory) await removeWithRetries(directory);
		directory = undefined;
	});

	async function start(env: Record<string, string> = {}) {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-btw-"));
		const rpc = new RpcClient({
			command,
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", ...env },
		});
		client = rpc;
		const deltas: string[] = [];
		const records: RpcBtwHistoryRecord[] = [];
		/** Every `btw_record` frame's `inject`, in arrival order. */
		const injects: Array<string | undefined> = [];
		const waiters: Array<() => void> = [];
		const wake = () => {
			for (const resolve of waiters.splice(0)) resolve();
		};
		rpc.onBtwDelta(frame => {
			deltas.push(frame.delta);
			wake();
		});
		rpc.onBtwRecord((record, inject) => {
			records.push(record);
			injects.push(inject);
			wake();
		});
		rpc.onSessionEvent(wake);
		/** Resolves once `ready` returns a value; re-checked after every btw frame and session event. */
		const until = async <T>(ready: () => T | undefined): Promise<T> => {
			for (;;) {
				const value = ready();
				if (value !== undefined) return value;
				const { promise, resolve } = Promise.withResolvers<void>();
				waiters.push(resolve);
				await promise;
			}
		};
		/** Consumes the first `btw_record` frame for `id` whose latest turn left `running`. */
		const settled = async (id: string): Promise<RpcBtwHistoryRecord> => {
			const done = await until(() =>
				records.find(record => record.id === id && (record.followUps?.at(-1) ?? record).status !== "running"),
			);
			records.splice(records.indexOf(done), 1);
			return done;
		};
		await rpc.start();
		const slow = async () => {
			const record = await rpc.btw("slow side turn");
			await until(() => deltas[0]);
			return record;
		};
		return { rpc, deltas, injects, until, settled, slow };
	}

	test("streams a side answer into history without touching the transcript", async () => {
		const { rpc, deltas, settled } = await start();
		const started = await rpc.btw("  what is 2+2?  ");
		expect(started).toMatchObject({ question: "what is 2+2?", status: "running", answer: "" });

		const done = await settled(started.id);
		expect(done).toMatchObject({ status: "complete", answer: "Answer with 0 context messages." });
		expect(deltas.join("")).toBe("Answer with 0 context messages.");

		expect(await rpc.getBtwHistory()).toEqual([done]);
		expect((await rpc.getState()).messageCount).toBe(0);
	}, 30_000);

	test("replays earlier turns as context without emitting the topic's TUI-only title", async () => {
		const { rpc, settled } = await start();
		const first = await rpc.btw("Expanded /sitrep template");
		await settled(first.id);
		const sessionFile = (await rpc.getState()).sessionFile!;
		const title = historyEntry(sessionFile, first.id, "title");
		await Bun.write(title, "/sitrep");

		const [listed] = await rpc.getBtwHistory();
		expect(listed).toMatchObject({ id: first.id, question: "Expanded /sitrep template" });
		expect(listed).not.toHaveProperty("title");
		const followUp = await rpc.btw("second", first.id);
		expect(followUp.id).toBe(first.id);
		expect(followUp).not.toHaveProperty("title");
		const done = await settled(first.id);
		expect(done.followUps).toMatchObject([
			{ question: "second", status: "complete", answer: "Answer with 2 context messages." },
		]);
		expect(done).not.toHaveProperty("title");
		expect(await rpc.getBtwHistory()).toHaveLength(1);
		expect(await Bun.file(title).text()).toBe("/sitrep");
	}, 30_000);

	test("lists a topic's audio without its bytes, which stay with the session for follow-ups", async () => {
		const { rpc, settled } = await start();
		const topic = await rpc.btw("What is said here?");
		await settled(topic.id);
		await rpc.getBtwHistory(); // Lands the checkpoint: the settled frame can precede it.
		const entry = historyEntry((await rpc.getState()).sessionFile!, topic.id);
		const audio: NonNullable<BtwHistoryRecord["audios"]>[number] = {
			type: "audio",
			data: "UklGRg==",
			mimeType: "audio/pcm",
			format: { type: "pcm", sampleRate: 16_000 },
			durationSeconds: 2.5,
			sourcePath: "local://attached-audio-1.pcm",
		};
		// Recordings are attached in the TUI; an RPC host reads and continues the same topic.
		const recordings = entry.replace(/\.json$/, ".audio");
		await Bun.write(recordings, JSON.stringify([[audio]]));

		const described = [{ mimeType: "audio/pcm", durationSeconds: 2.5 }];
		expect((await rpc.getBtwHistory())[0]!.audios).toEqual(described);
		// One recording can outgrow a frame, and this response must not fail: the follow-up has already started.
		expect((await rpc.btw("And after that?", topic.id)).audios).toEqual(described);
		expect((await settled(topic.id)).audios).toEqual(described);
		await rpc.getBtwHistory();
		expect(await Bun.file(recordings).json()).toEqual([[audio], []]);
		expect(await Bun.file(entry).text()).not.toContain("audios");
	}, 30_000);

	test("an inject turn drafts a steering prompt that its completed frame carries parsed", async () => {
		const { rpc, injects, settled } = await start({ BTW_INJECT_SETTING: "0" });
		const asked = await rpc.btw("what should I tell it?", undefined, true);
		expect(await settled(asked.id)).toMatchObject({
			status: "complete",
			answer: "Draft below.\n<inject>\tFix the build first.  </inject>",
		});
		// Started frame has none; the completed frame carries the block as the TUI sends it.
		expect(injects).toEqual([undefined, "Fix the build first."]);

		// The flag is per turn: with btw.inject off, a follow-up without it neither asks for nor reports a block.
		await rpc.btw("and then tell it?", asked.id);
		expect((await settled(asked.id)).followUps).toMatchObject([
			{ question: "and then tell it?", status: "complete", answer: "Answer with 2 context messages." },
		]);
		expect(injects.slice(2)).toEqual([undefined, undefined]);
	}, 30_000);

	test("an omitted inject follows the btw.inject setting (default on); an explicit false overrides it", async () => {
		const { rpc, settled, injects } = await start();
		const first = await rpc.btw("what should I tell it?");
		await settled(first.id);
		const second = await rpc.btw("tell it explicitly not?", undefined, false);
		await settled(second.id);
		expect(injects).toEqual([undefined, "Fix the build first.", undefined, undefined]);
	}, 30_000);

	test("one side question runs at a time and can be cancelled", async () => {
		const { rpc, deltas, slow: startSlow, settled } = await start();
		const slow = await startSlow();
		expect(await rejectionOf(rpc.btw("another"))).toMatchObject({
			message: expect.stringContaining("still running"),
		});
		// The live partial answer is visible to a late reader.
		expect((await rpc.getBtwHistory())[0]).toMatchObject({ status: "running", answer: "Thinking" });

		expect(await rpc.cancelBtw("some-other-id")).toBe(false);
		expect(await rpc.cancelBtw(slow.id)).toBe(true);
		expect(await settled(slow.id)).toMatchObject({ status: "cancelled", answer: "Thinking" });
		expect(await rpc.cancelBtw()).toBe(false);
		// The turn was really aborted, and its late chunk never reached the host.
		expect(await Bun.file(path.join(directory!, "btw-aborted")).exists()).toBe(true);
		expect(deltas).toEqual(["Thinking"]);

		// The slot is free again; a cancelled topic accepts follow-ups.
		await rpc.btw("follow after cancel", slow.id);
		expect((await settled(slow.id)).followUps?.[0]?.status).toBe("complete");
	}, 30_000);

	test("a failed turn is recorded with its error", async () => {
		const { rpc, settled } = await start();
		const failing = await rpc.btw("please fail");
		expect(await settled(failing.id)).toMatchObject({ status: "error", error: "provider exploded" });
		expect((await rpc.getBtwHistory())[0]?.status).toBe("error");
	}, 30_000);

	test("rejects blank questions and unknown topics", async () => {
		const { rpc } = await start();
		expect(await rejectionOf(rpc.btw("   "))).toMatchObject({ message: expect.stringContaining("question") });
		expect(await rejectionOf(rpc.btw("hi", "missing"))).toMatchObject({
			message: expect.stringContaining("missing"),
		});
	}, 30_000);

	test("a session change cancels the running question; history stays with its session", async () => {
		const { rpc, slow: startSlow, settled } = await start();
		const original = (await rpc.getState()).sessionFile!;
		const slow = await startSlow();

		expect((await rpc.newSession()).cancelled).toBe(false);
		expect(await settled(slow.id)).toMatchObject({ status: "cancelled" });
		expect(await rpc.getBtwHistory()).toEqual([]);

		expect((await rpc.switchSession({ sessionPath: original })).cancelled).toBe(false);
		const history = await rpc.getBtwHistory();
		expect(history.map(record => [record.id, record.status])).toEqual([[slow.id, "cancelled"]]);
	}, 30_000);

	test("runs beside a streaming main turn", async () => {
		const { rpc, settled } = await start();
		await rpc.prompt("slow main turn");
		const side = await rpc.btw("quick side question");
		expect(await settled(side.id)).toMatchObject({ status: "complete" });
		expect((await rpc.getState()).isStreaming).toBe(true);
	}, 30_000);

	test.each(["tree", "fork"])(
		"a refused %s move leaves the side turn running",
		async move => {
			const { rpc, slow, settled } = await start();
			if (move === "fork") await rpc.prompt("slow main turn");
			const turn = await slow();
			const refusal = await rejectionOf(move === "fork" ? rpc.fork() : rpc.navigateTree("no-such-entry"));
			expect(refusal).toBeInstanceOf(RpcCommandError);
			expect(refusal).toMatchObject({ code: move === "fork" ? "session_busy" : "entry_not_found" });
			expect((await rpc.getBtwHistory())[0]).toMatchObject({ id: turn.id, status: "running" });
			expect(await rpc.cancelBtw(turn.id)).toBe(true);
			expect(await settled(turn.id)).toMatchObject({ status: "cancelled" });
		},
		30_000,
	);

	test.each([false, true])(
		"reports a failed checkpoint and resumes after recovery (removed=%s)",
		async removed => {
			const { rpc, slow, until, settled } = await start();
			const notices: string[] = [];
			rpc.onSessionEvent(event => {
				if (event.type === "notice" && event.source === "btw-history") notices.push(event.message);
			});
			const sessionFile = (await rpc.getState()).sessionFile!;
			const turn = await slow();
			const entry = historyEntry(sessionFile, turn.id);
			const running = removed ? undefined : await Bun.file(entry).text();
			await fs.rm(entry);
			await fs.mkdir(entry);
			expect(await rpc.cancelBtw()).toBe(true);
			await settled(turn.id);
			expect(await until(() => notices[0])).toContain("Could not save /btw history");

			const saved = { status: "cancelled", answer: "Thinking" };
			if (!removed) {
				expect(await rejectionOf(rpc.newSession())).toMatchObject({
					message: expect.stringContaining("/btw history could not be saved"),
				});
				expect((await rpc.getState()).sessionFile).toBe(sessionFile);
				expect((await rpc.getBtwHistory())[0]).toMatchObject(saved);
			}
			await fs.rm(entry, { recursive: true });
			if (running !== undefined) await Bun.write(entry, running);
			expect((await rpc.newSession()).cancelled).toBe(false);
			expect((await rpc.getState()).sessionFile).not.toBe(sessionFile);
			if (removed) expect(notices[1]).toContain(`/btw answer ${turn.id} was not saved`);
			else expect(await Bun.file(entry).json()).toMatchObject(saved);
		},
		30_000,
	);

	test("over raw stdio: the response precedes the turn's frames, and EOF saves a running question", async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-btw-"));
		const child = Bun.spawn(command, {
			cwd: directory,
			env: { ...process.env, PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
		});
		const frames: unknown[] = [];
		/** The value at `keys` inside a parsed frame, or `undefined` when the shape differs. */
		const at = (value: unknown, ...keys: string[]): unknown =>
			keys.reduce<unknown>((current, key) => (isRecord(current) ? current[key] : undefined), value);
		let waiter: (() => void) | undefined;
		let ended = false;
		const wake = () => waiter?.();
		const reading = (async () => {
			try {
				for await (const parsed of readJsonl<unknown>(child.stdout)) {
					frames.push(parsed);
					wake();
				}
			} finally {
				ended = true;
				wake();
			}
		})();
		const frame = async (match: (frame: unknown) => boolean) => {
			for (;;) {
				const index = frames.findIndex(match);
				if (index !== -1) return index;
				if (ended) throw new Error("RPC stdout ended before the expected frame");
				const { promise, resolve } = Promise.withResolvers<void>();
				waiter = resolve;
				await promise;
			}
		};
		const send = (command: object) => {
			child.stdin.write(`${JSON.stringify(command)}\n`);
			child.stdin.flush();
		};

		send({ id: "fail", type: "btw", question: "please fail" });
		const failed = await frame(f => at(f, "type") === "btw_record" && at(f, "record", "status") === "error");
		expect(await frame(f => at(f, "type") === "response" && at(f, "id") === "fail")).toBeLessThan(failed);

		send({ id: "state", type: "get_state" });
		const state = frames[await frame(f => at(f, "type") === "response" && at(f, "id") === "state")];
		send({ id: "slow", type: "btw", question: "slow at shutdown" });
		const started = frames[await frame(f => at(f, "type") === "response" && at(f, "id") === "slow")];
		await frame(f => at(f, "type") === "btw_delta");
		child.stdin.end();
		await child.exited;
		await reading;
		const entry = historyEntry(String(at(state, "data", "sessionFile")), String(at(started, "data", "record", "id")));
		expect(await Bun.file(entry).json()).toMatchObject({ status: "cancelled", answer: "Thinking" });
	}, 30_000);
});
