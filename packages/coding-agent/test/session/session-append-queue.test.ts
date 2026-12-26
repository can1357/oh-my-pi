import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type AppendTarget, openAppendTarget } from "@oh-my-pi/pi-coding-agent/session/session-append";
import { SessionAppendQueue } from "@oh-my-pi/pi-coding-agent/session/session-append-queue";
import { TempDir } from "@oh-my-pi/pi-utils";

const DYING_WORKER = path.join(import.meta.dir, "../fixtures/session-append-dying-worker.ts");
const DYING_WORKER_CHILD = path.join(import.meta.dir, "../fixtures/session-append-dying-worker-child.ts");
const NativeWorker = globalThis.Worker;

let temp: TempDir;
let file: string;
let target: AppendTarget;
beforeEach(() => {
	temp = TempDir.createSync("omp-append-queue-");
	file = temp.join("session.jsonl");
	target = openAppendTarget(file, "a");
});
afterEach(() => {
	globalThis.Worker = NativeWorker;
	fs.closeSync(target.fd);
	temp.removeSync();
});

type Result = [appended: boolean, error: string | undefined];

function push(queue: SessionAppendQueue, line: string, starting: () => void = () => {}): Result[] {
	const results: Result[] = [];
	queue.push(
		{ target, publishPath: file, starting, finished: (appended, error) => results.push([appended, error?.message]) },
		line,
	);
	return results;
}

describe("SessionAppendQueue", () => {
	it("finishes everything before a blocking settle returns, whatever the worker has taken", async () => {
		const queue = new SessionAppendQueue();
		push(queue, "0\n");
		await queue.settled(owner => owner.target === target);
		// Alternate between a worker that had time to take the line and one that had not.
		for (let i = 1; i <= 40; i++) {
			push(queue, `${i}a\n`);
			const last = push(queue, `${i}b\n`);
			if (i % 2) Bun.sleepSync(2);
			queue.settleSync();
			expect(last).toEqual([[true, undefined]]);
		}
		const expected = ["0", ...Array.from({ length: 40 }, (_, i) => [`${i + 1}a`, `${i + 1}b`]).flat()];
		expect(fs.readFileSync(file, "utf8").trimEnd().split("\n")).toEqual(expected);
	});

	it.each([
		["an error", new Error("lease lost"), "lease lost"],
		["a value without a string form", Object.create(null), "Non-error value thrown"],
	])(
		"does not write a line whose writer refuses to start with %s, and goes on with the next",
		async (_name, thrown, message) => {
			const queue = new SessionAppendQueue();
			const refused = push(queue, "refused\n", () => {
				throw thrown;
			});
			const next = push(queue, "next\n");
			await queue.settled(owner => owner.target === target);
			expect(refused).toEqual([[false, message]]);
			expect(next).toEqual([[true, undefined]]);
			expect(fs.readFileSync(file, "utf8")).toBe("next\n");
		},
	);

	it("writes on this thread, in order, while the OS refuses a worker, and uses one again later", async () => {
		globalThis.Worker = class {
			constructor() {
				throw new TypeError("Failed to spawn worker thread");
			}
		} as unknown as typeof Worker;
		const queue = new SessionAppendQueue();
		let starts = 0;
		const refused = ["first\n", "second\n"].map(line => push(queue, line, () => starts++));
		expect(refused).toEqual([[[true, undefined]], [[true, undefined]]]);
		expect(starts).toBe(2);
		expect(queue.settled(() => true)).toBeUndefined();
		globalThis.Worker = NativeWorker;
		const later = push(queue, "third\n");
		expect(later).toEqual([]);
		await queue.settled(() => true);
		expect(later).toEqual([[true, undefined]]);
		expect(fs.readFileSync(file, "utf8")).toBe("first\nsecond\nthird\n");
	});

	const LINES = ["none", "half", "whole"].flatMap(share => [`before ${share}`, `dies ${share}`, `after ${share}`]);

	it.each(["stayed in place", "was moved"])(
		"stores every line once when the worker ends in the middle of a write and the directory %s",
		async directory => {
			globalThis.Worker = class extends NativeWorker {
				constructor(_url: string | URL, options?: WorkerOptions) {
					super(DYING_WORKER, options);
				}
			} as typeof Worker;
			fs.closeSync(target.fd);
			target = openAppendTarget(temp.join("old", "session.jsonl"), "a");
			const now = directory === "was moved" ? "new" : "old";
			if (now === "new") fs.renameSync(temp.join("old"), temp.join("new"));
			const queue = new SessionAppendQueue();
			const results = LINES.map(line => push(queue, `${line}\n`));
			await queue.settled(owner => owner.target === target);
			expect(results).toEqual(LINES.map(() => [[true, undefined]]));
			expect(fs.readFileSync(temp.join(now, "session.jsonl"), "utf8")).toBe(`${LINES.join("\n")}\n`);
		},
	);

	// In a process of its own, which can be killed: without an end the blocking settle stops its thread for good.
	it("ends a blocking settle when the worker ends in the middle of a write, and stores every line once", async () => {
		const child = Bun.spawn([process.execPath, DYING_WORKER_CHILD, file], {
			stdout: "pipe",
			timeout: 15_000,
			killSignal: "SIGKILL",
		});
		const output = await new Response(child.stdout).text();
		expect(await child.exited).toBe(0);
		expect(JSON.parse(output)).toEqual(LINES.map(line => `${line}: true`));
		expect(fs.readFileSync(file, "utf8")).toBe(`${LINES.join("\n")}\n`);
	}, 20_000);
});
