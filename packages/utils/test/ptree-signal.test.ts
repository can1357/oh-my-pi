import type { FileSink } from "bun";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { AbortError, type ChildProcess, exec, spawn } from "@oh-my-pi/pi-utils/ptree";

const BLOCK_FOREVER = `${JSON.stringify(process.execPath)} -e 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)'`;
const IDLE = [process.execPath, "-e", "console.log('ready'); setInterval(() => {}, 1000)"];
const onWindows = process.platform === "win32";

async function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	await promise;
}

/** Runs `fn` and one more turn, asserts no rejection went unhandled meanwhile, and returns `fn`'s result. */
async function expectNoUnhandledRejection<T>(fn: () => Promise<T>): Promise<T> {
	const unhandled: unknown[] = [];
	const onUnhandled = (err: unknown) => unhandled.push(err);
	process.on("unhandledRejection", onUnhandled);
	try {
		const result = await fn();
		await nextTurn();
		expect(unhandled).toEqual([]);
		return result;
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
}

/**
 * Spawns `/bin/sh -c "<blocker> & echo $! > pid; <tail>"` so a descendant holds the pipes past the root's exit, runs
 * `body` with the child and (once readable) the orphan, then kills the orphan and settles `body`'s pending work.
 */
async function withPipeHoldingOrphan(
	tail: string,
	options: { detached?: boolean; stdin?: "pipe"; blockerStderr?: boolean },
	body: (child: ChildProcess, controller: AbortController, orphan: () => Promise<Process>) => Promise<void>,
): Promise<void> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-utils-abort-"));
	const pidFile = path.join(dir, "pid");
	const controller = new AbortController();
	const blocker = options.blockerStderr ? BLOCK_FOREVER : `${BLOCK_FOREVER} 2>/dev/null`;
	using child = spawn(["/bin/sh", "-c", `${blocker} & echo $! > '${pidFile}'; ${tail}`], {
		detached: options.detached,
		stdin: options.stdin,
		signal: controller.signal,
	});
	let orphan: Process | null = null;
	try {
		await body(child, controller, async () => {
			orphan = Process.fromPid(Number.parseInt(await Bun.file(pidFile).text(), 10));
			if (!orphan) throw new Error("the fixture must expose its pipe-holding descendant");
			return orphan;
		});
	} finally {
		const held = orphan as Process | null;
		if (held) {
			held.killTree(9);
			await held.waitForExit();
		}
		await fs.rm(dir, { recursive: true, force: true });
	}
}

describe("ptree signal abort handling", () => {
	it("does not trigger unhandledRejection when spawned with a pre-aborted signal", async () => {
		using child = spawn(IDLE, { signal: AbortSignal.abort(new Error("pre-aborted")) });
		await expectNoUnhandledRejection(async () => {
			await child.nothrow().text();
			await child.proc.exited;
		});
		expect(child.exitReason).toBeInstanceOf(AbortError);
	});

	it("does not trigger unhandledRejection when exec is called with an aborted signal and allowAbort", async () => {
		const result = await expectNoUnhandledRejection(() =>
			exec(IDLE, { signal: AbortSignal.abort(new Error("pre-aborted")), allowAbort: true }),
		);
		expect(result.ok).toBe(false);
		expect(result.exitError).toBeInstanceOf(AbortError);
	});

	it("does not trigger unhandledRejection when signal aborts mid-execution", async () => {
		const controller = new AbortController();
		using child = spawn(IDLE, { signal: controller.signal });
		await expectNoUnhandledRejection(async () => {
			// A child that never started would pass the checks too, so read its first line before aborting.
			const reader = child.stdout.getReader();
			expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready");
			reader.releaseLock();
			controller.abort(new Error("aborted mid-run"));
			await child.nothrow().text();
			await child.proc.exited;
		});
		expect(child.exitReason).toBeInstanceOf(AbortError);
	});

	it.each(["kill", "dispose"] as const)(
		"does not trigger unhandledRejection when %s ends the process before anyone waits",
		async how => {
			// The process exits from the kill while nobody waits on it yet: a caller that waits later, or never, must not
			// get its exit as an unhandled rejection.
			const child = spawn(IDLE);
			await expectNoUnhandledRejection(async () => {
				// The child must be running when the kill lands; a child that never started would pass the abort checks
				// below too, so the test reads its first line before it kills it.
				const reader = child.stdout.getReader();
				expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready");
				reader.releaseLock();
				if (how === "kill") child.kill(new AbortError(new Error("stop"), ""));
				else child[Symbol.dispose]();
				await child.proc.exited;
			});
			expect(await child.wait().catch((error: unknown) => error)).toBeInstanceOf(AbortError);
		},
	);

	// Collection starts only after root exit and stderr EOF detached the signal listener, so the read must re-arm
	// cancellation for inherited pipes; without a detached group, reader cutoff alone must release wait().
	it.skipIf(onWindows).each([false, true])(
		"aborts a read started after the root exits (detached: %s)",
		async detached => {
			await withPipeHoldingOrphan("echo token", { detached }, async (child, controller, orphan) => {
				await child.exited;
				const descendant = await orphan();
				await nextTurn();
				const outcome = child.wait({ allowAbort: true });
				controller.abort("abort inherited output");
				expect(child.exitReason).toBeInstanceOf(AbortError);
				const result = await outcome;
				expect(result.exitError).toBeInstanceOf(AbortError);
				expect(result.stdout).toBe("token\n");
				if (detached)
					expect(await descendant.waitForExit(), "the detached descendant must be terminated").toBe(true);
			});
		},
	);

	it.skipIf(onWindows)(
		"aborts wait() when cancelled after root exit and stderr closure before wait() starts",
		async () => {
			await withPipeHoldingOrphan("echo token", { detached: true }, async (child, controller, orphan) => {
				await child.exited;
				const descendant = await orphan();
				await nextTurn();
				// Cancel while no pipe reader is active, then start wait().
				controller.abort("abort before wait starts");
				const outcome = child.wait({ allowAbort: true });
				expect(child.exitReason).toBeInstanceOf(AbortError);
				expect((await outcome).exitError).toBeInstanceOf(AbortError);
				expect(await descendant.waitForExit(), "the detached descendant must be terminated").toBe(true);
			});
		},
	);

	it.skipIf(onWindows)("aborts a byte read started after the root exits", async () => {
		await withPipeHoldingOrphan("printf token", {}, async (child, controller, orphan) => {
			await child.exited;
			await orphan();
			await nextTurn();
			const outcome = child.bytes().then(
				() => undefined,
				(reason: unknown) => reason,
			);
			controller.abort("abort inherited byte output");
			expect(child.exitReason).toBeInstanceOf(AbortError);
			expect(await outcome).toBeInstanceOf(AbortError);
		});
	});

	// The root exits cleanly once its stdin closes; its descendant keeps stdout and stderr open, so no later pipe
	// event re-arms the signal after the root's exit.
	it.skipIf(onWindows)("keeps abort armed across the root's exit while a read is open", async () => {
		await withPipeHoldingOrphan(
			"read _ || :",
			{ detached: true, stdin: "pipe", blockerStderr: true },
			async (child, controller, orphan) => {
				// The read is open before the root exits, so the abort listener must stay attached through that exit.
				const outcome = child.wait({ allowAbort: true });
				(child.stdin as FileSink).end();
				expect(await child.exited).toBe(0);
				const descendant = await orphan();
				controller.abort("abort while a read is open");
				expect(child.exitReason).toBeInstanceOf(AbortError);
				expect((await outcome).exitError).toBeInstanceOf(AbortError);
				expect(await descendant.waitForExit(), "the detached descendant must be terminated").toBe(true);
			},
		);
	});
});
