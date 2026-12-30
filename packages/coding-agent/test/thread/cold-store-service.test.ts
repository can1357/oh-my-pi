import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import type { SpillFile } from "../../src/session/cold-store";
import { type ColdStoreServiceGlobals, coldStoreThreadService } from "../../src/thread/services/cold-store";
import { THREAD_SERVICES } from "../../src/thread/services/index";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import { DROP, SPILL } from "../fixtures/cold-store-hook";

/** Bounds a failing run only; a file is closed within milliseconds of its worker stopping or its store going. */
const CLOSE_DEADLINE_MS = 10_000;

let worker: SubagentWorker | undefined;

afterEach(() => worker?.terminate());

/** A spill file a worker opened, told apart from a later file that reuses its descriptor. */
interface OpenedFile {
	readonly file: SpillFile;
	readonly inode: number;
}

function isOpen({ file, inode }: OpenedFile): boolean {
	try {
		return fs.fstatSync(file.fd).ino === inode;
	} catch {
		return false;
	}
}

/** A booted worker and the spill files it reported to main. */
async function spillingWorker(): Promise<{ worker: SubagentWorker; opened: OpenedFile[] }> {
	const opened: OpenedFile[] = [];
	const started = new SubagentWorker({
		entry: new URL("../fixtures/cold-store-worker.ts", import.meta.url),
		services: THREAD_SERVICES.map(service =>
			service === coldStoreThreadService
				? {
						...service,
						globals: peer => {
							const globals = service.globals?.(peer) as ColdStoreServiceGlobals;
							return {
								...globals,
								opened: (file: SpillFile) => {
									opened.push({ file, inode: fs.fstatSync(file.fd).ino });
									return globals.opened(file);
								},
							};
						},
					}
				: service,
		),
	});
	worker = started;
	await started.ready;
	return { worker: started, opened };
}

/** Whether every file is closed within the deadline; `poke` runs before each look. */
async function allClosed(files: readonly OpenedFile[], poke?: () => Promise<unknown>): Promise<boolean> {
	const deadline = Date.now() + CLOSE_DEADLINE_MS;
	while (Date.now() < deadline) {
		await poke?.();
		if (!files.some(isOpen)) return true;
		await Bun.sleep(10);
	}
	return false;
}

it("closes the spill files a worker's sessions still had open when it is terminated", async () => {
	const { worker, opened } = await spillingWorker();
	await worker.link.call("ping", SPILL);
	await worker.link.call("ping", SPILL);
	expect(opened.map(isOpen)).toEqual([true, true]);

	worker.terminate();
	expect(await allClosed(opened)).toBe(true);
}, 30_000);

it("closes a spill file whose store a running worker collected, and only that one", async () => {
	const { worker, opened } = await spillingWorker();
	await worker.link.call("ping", SPILL);
	expect(await allClosed(opened, () => worker.link.call("ping", DROP))).toBe(true);

	await worker.link.call("ping", SPILL);
	expect(opened.map(isOpen)).toEqual([false, true]);
	expect(worker.alive).toBe(true);
}, 30_000);
