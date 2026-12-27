/** `<session file>`: blocks on appends whose worker ends in the middle of them, and prints what was reported. */
import * as path from "node:path";
import { openAppendTarget } from "@oh-my-pi/pi-coding-agent/session/session-append";
import { SessionAppendQueue } from "@oh-my-pi/pi-coding-agent/session/session-append-queue";

const NativeWorker = globalThis.Worker;
globalThis.Worker = class extends NativeWorker {
	constructor(_url: string | URL, options?: WorkerOptions) {
		super(path.join(import.meta.dir, "session-append-dying-worker.ts"), options);
	}
} as typeof Worker;
const target = openAppendTarget(process.argv.at(-1)!, "a");
const queue = new SessionAppendQueue();
const reports: string[] = [];
const push = (line: string) =>
	queue.push(
		{
			target,
			publishPath: target.path,
			starting() {},
			finished: (appended, error) => reports.push(`${line}: ${error?.message ?? appended}`),
		},
		`${line}\n`,
	);
for (const share of ["none", "half", "whole"]) {
	push(`before ${share}`);
	await queue.settled(() => true);
	push(`dies ${share}`);
	push(`after ${share}`);
	// The worker takes the line and is inside its write when this thread blocks.
	Bun.sleepSync(100);
	queue.settleSync();
}
console.log(JSON.stringify(reports));
process.exit(0);
