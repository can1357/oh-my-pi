import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { withFileMutationQueue } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-coding-agent-shim";

const SERIAL = ["start:op1", "end:op1", "start:op2", "end:op2"];

/** Queues two operations; the first blocks (then optionally throws) until released. Returns observed event orders. */
async function runBlockedPair(first: string, second: string, firstThrows = false) {
	const events: string[] = [];
	const gate = Promise.withResolvers<void>();
	const op1 = withFileMutationQueue(first, async () => {
		events.push("start:op1");
		await gate.promise;
		events.push("end:op1");
		if (firstThrows) throw new Error("mutation error in op1");
		return 1;
	});
	const op2 = withFileMutationQueue(second, async () => {
		events.push("start:op2", "end:op2");
		return 2;
	});
	// One macrotask lets every runnable queued operation start.
	await new Promise<void>(resolve => setImmediate(resolve));
	const beforeRelease = [...events];
	gate.resolve();
	const results = await Promise.allSettled([op1, op2]);
	return { beforeRelease, final: events, results };
}

describe("legacy shim withFileMutationQueue export", () => {
	let tmpDir: string;
	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-file-mutation-queue-"));
	});
	afterEach(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	it("serializes operations on the same file and returns each result", async () => {
		const target = path.join(tmpDir, "same.txt");
		const { beforeRelease, final, results } = await runBlockedPair(target, target);
		expect(beforeRelease).toEqual(["start:op1"]);
		expect(final).toEqual(SERIAL);
		expect(results).toEqual([
			{ status: "fulfilled", value: 1 },
			{ status: "fulfilled", value: 2 },
		]);
	});

	it("runs operations on different files concurrently", async () => {
		const { beforeRelease } = await runBlockedPair(path.join(tmpDir, "a.txt"), path.join(tmpDir, "b.txt"));
		expect(beforeRelease).toEqual(["start:op1", "start:op2", "end:op2"]);
	});

	it("does not deadlock subsequent operations when an earlier operation throws", async () => {
		const target = path.join(tmpDir, "throw.txt");
		const { final, results } = await runBlockedPair(target, target, true);
		expect(final).toEqual(SERIAL);
		expect(results[0]).toMatchObject({ status: "rejected", reason: new Error("mutation error in op1") });
		expect(results[1]).toEqual({ status: "fulfilled", value: 2 });
	});

	it("serializes existing and uncreated files reached through directory symlinks", async () => {
		const realDir = path.join(tmpDir, "real");
		const linkDir = path.join(tmpDir, "link");
		await fs.mkdir(realDir, { recursive: true });
		try {
			await fs.symlink(realDir, linkDir, "dir");
		} catch {
			return;
		}
		await Bun.write(path.join(realDir, "existing.txt"), "hello");
		for (const [first, second] of [
			[path.join(realDir, "existing.txt"), path.join(linkDir, "existing.txt")],
			[path.join(linkDir, "new-file.txt"), path.join(realDir, "new-file.txt")],
		]) {
			const { beforeRelease, final } = await runBlockedPair(first, second);
			expect(beforeRelease).toEqual(["start:op1"]);
			expect(final).toEqual(SERIAL);
		}
	});
});
