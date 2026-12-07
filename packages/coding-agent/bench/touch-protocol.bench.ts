/**
 * Paired folder pulls on a private ovnfs mount: no reporting vs Go → omp daemon → native session.
 * Times the real pull RPC, then the session flush separately. Excludes daemon startup, Go CLI launch,
 * source fixture writes, and journal/diff rendering. Needs a built ovnfs and mount permission.
 *
 * Run: `bun packages/coding-agent/bench/touch-protocol.bench.ts /path/to/ovnfs [samples]`
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $ } from "bun";
import { TouchSession } from "@oh-my-pi/pi-natives";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { isolateDaemonForSmokeTest } from "../src/daemon/client";
import { openDaemonTouch } from "../src/daemon/touch-client";
import { callSocket, socketFeatures } from "../src/ovnfs/client";
import { initWorktreeFixture } from "../test/helpers/git-worktree";

const KIB = 1024;
const MIB = 1024 * KIB;
const WARMUP = 2;
const samples = Number(process.argv[3] ?? 12);
if (!Number.isSafeInteger(samples) || samples < 1) throw new Error("samples must be a positive integer");
const binary = process.argv[2] ?? Bun.which("ovnfs");
if (!binary) throw new Error("Supply the path to a built ovnfs");

interface PullArgs {
	checkout: string;
	touch?: { socket: string; id: string };
}

interface PullReply {
	applied: { path: string }[];
	conflicts: unknown[];
}

interface Timing {
	off: number;
	on: number;
	flush: number;
}

function percentile(values: number[], p: number): string {
	values.sort((a, b) => a - b);
	const rank = Math.ceil(p * values.length) - 1;
	// With an even number of alternating off-first/on-first pairs, neither
	// central observation gets to represent both orders by itself.
	const ns = p === 0.5 && values.length % 2 === 0 ? (values[rank] + values[rank + 1]) / 2 : values[rank];
	return (ns / 1e6).toFixed(3);
}

async function pull(socket: string, args: PullArgs, options?: { allowNoop: boolean }): Promise<void> {
	const reply = await callSocket<PullReply>(socket, "pull", args, AbortSignal.timeout(10_000));
	if (
		reply.conflicts.length !== 0 ||
		(reply.applied.length === 0
			? !options?.allowNoop
			: reply.applied.length !== 1 || reply.applied[0].path !== "lesson.txt")
	) {
		throw new Error(`Unexpected pull result: ${JSON.stringify(reply)}`);
	}
}

async function measure(
	socket: string,
	file: string,
	tracked: PullArgs,
	session: TouchSession,
	workload: { size: number; edit: number; text: boolean },
): Promise<void> {
	const { size, edit, text } = workload;
	const baseline = Buffer.alloc(size, 0x61);
	if (!text) baseline[0] = 0;
	const off = { checkout: "untracked" };
	await Bun.write(file, baseline);
	// Seed identical checkouts without counting the previous workload's preimage.
	await pull(socket, off, { allowNoop: true });
	await pull(socket, { checkout: tracked.checkout }, { allowNoop: true });

	const handle = await fs.open(file, "r+");
	const patches = [Buffer.alloc(edit, 0x62), Buffer.alloc(edit, 0x61)];
	const offset = Math.floor((size - edit) / 2);
	const timing: Timing[] = [];
	try {
		for (let sample = 0; sample < WARMUP + samples; sample++) {
			const patch = patches[sample % patches.length];
			const { bytesWritten } = await handle.write(patch, 0, patch.length, offset);
			if (bytesWritten !== edit) throw new Error("Short fixture write");
			const t: Timing = { off: 0, on: 0, flush: 0 };
			// Alternate which pull runs first against the same source edit; both can reuse cached scans and blobs.
			for (const args of sample % 2 === 0 ? [off, tracked] : [tracked, off]) {
				const start = Bun.nanoseconds();
				await pull(socket, args);
				const done = Bun.nanoseconds();
				if (args === off) {
					t.off = done - start;
					continue;
				}
				t.on = done - start;
				const changes = await session.flush();
				t.flush = Bun.nanoseconds() - done;
				const [change] = changes;
				const prior = patches[(sample + 1) % patches.length][0];
				const valid = text
					? changes.length === 1 && change.before?.[offset] === prior && change.after?.[offset] === patch[0]
					: changes.length === 0;
				if (!valid) {
					throw new Error(`Incorrect session snapshot for ${size} B file, ${edit} B edit, text=${text}`);
				}
			}
			if (sample >= WARMUP) timing.push(t);
		}
	} finally {
		await handle.close();
	}
	const overhead = timing.map(t => t.on + t.flush - t.off);
	console.log(
		[
			text ? "text" : "binary",
			size,
			edit,
			percentile(
				timing.map(t => t.off),
				0.5,
			),
			percentile(
				timing.map(t => t.on),
				0.5,
			),
			percentile(
				timing.map(t => t.flush),
				0.5,
			),
			percentile(overhead, 0.5),
			percentile(overhead, 0.95),
		].join("\t"),
	);
}

await using temp = await TempDir.create("@otp-");
const { cwd: repo } = await initWorktreeFixture(temp, []);
const command = [binary, "--state", temp.join("state"), "--mount", temp.join("mnt")];
const restore = await isolateDaemonForSmokeTest();
try {
	const status: unknown = JSON.parse((await $`${command} --json start`.quiet()).text());
	if (!isRecord(status) || typeof status.socket !== "string") throw new Error("ovnfs start did not return a socket");
	const socket = status.socket;
	if (!(await socketFeatures(socket)).has("touch.splice")) throw new Error("ovnfs daemon does not report splices");
	for (const name of ["tracked", "untracked"]) await callSocket(socket, "new", { dir: repo, name });
	const route = await openDaemonTouch("bench-ovnfs-pull");
	if (!route) throw new Error("Could not register a daemon touch route");
	try {
		const session = TouchSession.open(route.id);
		try {
			const file = path.join(repo, "lesson.txt");
			const tracked: PullArgs = { checkout: "tracked", touch: { socket: route.sock, id: route.id } };
			console.log(
				`Mounted ovnfs pull, ${samples} matched samples per row, ms; extra = (on RPC + session flush) − off RPC per pair.`,
			);
			console.log("kind\tfile B\tedit B\toff p50\ton p50\tflush p50\textra p50\textra p95");
			for (const size of [4 * KIB, 64 * KIB, MIB, 4 * MIB]) {
				for (const edit of [1, KIB, size])
					await measure(socket, file, tracked, session, { size, edit, text: true });
			}
			await measure(socket, file, tracked, session, { size: 4 * MIB, edit: 1, text: false });
		} finally {
			await session.close();
		}
	} finally {
		route.close();
	}
} finally {
	try {
		await $`${command} stop`.quiet().nothrow();
	} finally {
		await restore();
	}
}
