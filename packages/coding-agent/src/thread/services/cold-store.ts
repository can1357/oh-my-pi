/**
 * Spill files of worker sessions, closed by the main thread.
 *
 * A session's cold history sits in a spill file that is closed when its store is collected. A
 * terminated worker's heap goes away without running finalizers, while its descriptors belong to
 * the process, so every spill file still open there would stay open, and keep its disk space, until
 * omp exits. A worker therefore reports the files it opens and never closes one itself: main closes
 * each when the worker reports its store collected, and the rest once the thread has stopped.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { closeSpillFile, type SpillFile, type SpillFileOwner, setSpillFileOwner } from "../../session/cold-store";
import type { ThreadId } from "../identity";
import type { ThreadService, WorkerPeer } from "../services";

/** Boot globals of {@link coldStoreThreadService}. */
export interface ColdStoreServiceGlobals {
	/** The worker opened `file`. */
	readonly opened: (file: SpillFile) => unknown;
	/** The store behind descriptor `fd` was collected in the worker. */
	readonly collected: (fd: number) => unknown;
}

/** Spill files each running worker has open, by descriptor. */
const openFiles = new Map<ThreadId, Map<number, SpillFile>>();

function isColdStoreGlobals(value: unknown): value is ColdStoreServiceGlobals {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof Reflect.get(value, "opened") === "function" &&
		typeof Reflect.get(value, "collected") === "function"
	);
}

/** Closes the spill files of each worker's sessions, those left when its thread stops included. */
export const coldStoreThreadService: ThreadService = {
	name: "cold-store",

	globals(peer: WorkerPeer): ColdStoreServiceGlobals {
		const files = new Map<number, SpillFile>();
		openFiles.set(peer.threadId, files);
		return {
			opened: file => {
				files.set(file.fd, file);
			},
			collected: fd => {
				const file = files.get(fd);
				if (!file) return;
				files.delete(fd);
				closeSpillFile(file);
			},
		};
	},

	onWorkerStopped(peer: WorkerPeer): void {
		const files = openFiles.get(peer.threadId);
		if (!files) return;
		openFiles.delete(peer.threadId);
		for (const file of files.values()) closeSpillFile(file);
	},

	boot(globals: unknown): void {
		if (!isColdStoreGlobals(globals)) throw new Error("cold-store service: boot globals lack the spill file owner");
		const report = (sent: unknown): void => {
			// The worker may be exiting; main closes its files once it has stopped.
			Promise.resolve(sent).catch((error: unknown) =>
				logger.debug("Worker spill file report failed", { error: String(error) }),
			);
		};
		const owner: SpillFileOwner = {
			opened: file => report(globals.opened(file)),
			collected: fd => report(globals.collected(fd)),
		};
		setSpillFileOwner(owner);
	},
};
