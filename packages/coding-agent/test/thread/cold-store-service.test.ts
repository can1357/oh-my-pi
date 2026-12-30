import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import type { SpillFile } from "../../src/session/cold-store";
import { RpcClosedError } from "../../src/thread/rpc";
import { coldStoreThreadService } from "../../src/thread/services/cold-store";
import { THREAD_SERVICES } from "../../src/thread/services/index";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import { DROP, SPILL } from "../fixtures/cold-store-hook";

/** Bounds a failing run only; a file is closed within milliseconds of its worker stopping or its store going. */
const CLOSE_DEADLINE_MS = 10_000;

let worker: SubagentWorker | undefined;

afterEach(() => worker?.terminate());

/** A spill file opened for a worker; the inode tells it apart from a later file on the same descriptor. */
interface OpenedFile {
	readonly fd: number;
	readonly inode: number;
}

function isOpen({ fd, inode }: OpenedFile): boolean {
	try {
		return fs.fstatSync(fd).ino === inode;
	} catch {
		return false;
	}
}

/** A booted worker and the spill files main opened for it; `onOpen` runs before the worker gets its descriptor. */
async function spillingWorker(
	onOpen?: (worker: SubagentWorker) => void,
): Promise<{ worker: SubagentWorker; opened: OpenedFile[] }> {
	const opened: OpenedFile[] = [];
	const observed = {
		...coldStoreThreadService,
		globals: (peer: SubagentWorker) => {
			const globals = coldStoreThreadService.globals(peer);
			const open = globals.files.open.bind(globals.files);
			globals.files.open = (dir: string): SpillFile => {
				const file = open(dir);
				opened.push({ fd: file.fd, inode: fs.fstatSync(file.fd).ino });
				onOpen?.(peer);
				return file;
			};
			return globals;
		},
	};
	const started = new SubagentWorker({
		entry: new URL("../fixtures/cold-store-worker.ts", import.meta.url),
		services: THREAD_SERVICES.map(service => (service === coldStoreThreadService ? observed : service)),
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

it("closes a spill file whose worker is terminated before it learns the descriptor", async () => {
	const { worker, opened } = await spillingWorker(peer => peer.terminate());
	// Not `expect().rejects`: on Bun 1.4 the worker's sync call is not served while that waits.
	const failure = await worker.link.call("ping", SPILL).catch((error: unknown) => error);
	expect(failure).toBeInstanceOf(RpcClosedError);
	expect(opened).toHaveLength(1);
	expect(await allClosed(opened)).toBe(true);
}, 30_000);

it("closes the spill file of a store a running worker collected, and leaves its other files open", async () => {
	const { worker, opened } = await spillingWorker();
	await worker.link.call("ping", SPILL);
	await worker.link.call("ping", SPILL);
	const [kept, dropped] = opened;
	if (!kept || !dropped) throw new Error("the worker opened fewer than two spill files");

	expect(await allClosed([dropped], () => worker.link.call("ping", DROP))).toBe(true);
	expect(isOpen(kept)).toBe(true);
	expect(worker.alive).toBe(true);
}, 30_000);
