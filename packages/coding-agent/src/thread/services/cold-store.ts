/**
 * Spill files of worker sessions, opened and closed by the main thread.
 *
 * A session's cold history sits in a spill file that is closed when its store is collected. A
 * terminated worker's heap goes away without running finalizers, while its descriptors belong to
 * the process, so every spill file still open there would stay open, and keep its disk space, until
 * omp exits. Main therefore opens each file and registers it before the worker learns its
 * descriptor, so no termination can fall between the two. It closes the file when the worker reports
 * its store collected, and the rest once the thread has stopped and can no longer write to them.
 */
import { closeSpillFile, openSpillFile, type SpillFile, setSpillFileHost } from "../../session/cold-store";
import type { ThreadId } from "../identity";
import type { WorkerThreadLink } from "../protocol";
import { type RpcMethod, remoteClass } from "../rpc";
import type { ThreadService, WorkerPeer } from "../services";

/** Exported-class kind of a worker's {@link WorkerSpillFiles}. */
const SPILL_FILES_KIND = "spill-files";

/** Methods of {@link WorkerSpillFiles} a worker calls. */
export type SpillFilesProtocol = {
	open: RpcMethod<[dir: string], SpillFile>;
	close: RpcMethod<[file: SpillFile], void>;
};

/** Main-thread owner of the spill files one worker has open; crosses to that worker by reference. */
export class WorkerSpillFiles {
	readonly #files = new Map<number, SpillFile>();

	/** Open a spill file in `dir` for the worker; throws when it cannot be created. */
	open(dir: string): SpillFile {
		const file = openSpillFile(dir);
		this.#files.set(file.fd, file);
		return file;
	}

	/** Close `file`, whose store the worker collected. */
	close(file: SpillFile): void {
		if (this.#files.delete(file.fd)) closeSpillFile(file);
	}

	/** Close every file left; only once the worker's thread has stopped. */
	closeAll(): void {
		for (const file of this.#files.values()) closeSpillFile(file);
		this.#files.clear();
	}
}

/** Worker-side proxy of its {@link WorkerSpillFiles}. */
export class RemoteSpillFiles extends remoteClass<SpillFilesProtocol>()({ open: "callSync", close: "notify" }) {}

/** Boot globals of {@link coldStoreThreadService}. */
export interface ColdStoreServiceGlobals {
	/** This worker's files on main (a {@link RemoteSpillFiles} on the worker). */
	readonly files: WorkerSpillFiles;
}

/** Spill files of each running worker. */
const workerFiles = new Map<ThreadId, WorkerSpillFiles>();

function isColdStoreGlobals(value: unknown): value is { files: unknown } {
	return typeof value === "object" && value !== null && "files" in value;
}

/** Opens each worker's spill files on main and closes them, those left when its thread stops included. */
export const coldStoreThreadService = {
	name: "cold-store",

	installMain(peer: WorkerPeer): void {
		peer.link.exportClass<WorkerSpillFiles, SpillFilesProtocol>(
			SPILL_FILES_KIND,
			(value): value is WorkerSpillFiles => value instanceof WorkerSpillFiles,
			{ open: (files, dir) => files.open(dir), close: (files, file) => files.close(file) },
		);
	},

	globals(peer: WorkerPeer): ColdStoreServiceGlobals {
		const files = new WorkerSpillFiles();
		workerFiles.set(peer.threadId, files);
		return { files };
	},

	onWorkerStopped(peer: WorkerPeer): void {
		workerFiles.get(peer.threadId)?.closeAll();
		workerFiles.delete(peer.threadId);
	},

	installWorker(link: WorkerThreadLink): void {
		link.importClass<RemoteSpillFiles, SpillFilesProtocol>(SPILL_FILES_KIND, remote => new RemoteSpillFiles(remote));
	},

	boot(globals: unknown): void {
		if (!isColdStoreGlobals(globals) || !(globals.files instanceof RemoteSpillFiles)) {
			throw new Error("cold-store service: boot globals lack the main thread's spill files");
		}
		setSpillFileHost(globals.files);
	},
} satisfies ThreadService;
