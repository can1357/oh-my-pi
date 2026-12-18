/**
 * Session-scoped spill storage for truncated tool outputs and shaped originals.
 *
 * Spill `N` is the file `<N>.log` at the session's `local://` root, read back as
 * `local://<N>.log` (see `spillUrl` in `@oh-my-pi/pi-utils`).
 */
import * as fs from "node:fs/promises";
import { ChangeJournal, type ChangeInput } from "../commit/selective/journal";
import * as path from "node:path";
import { isEexist, logger, spillFileName, spillIdOfFileName, toError } from "@oh-my-pi/pi-utils";
import { publishStagedFileSync, replaceFileAtomically } from "../utils/atomic-file";
import { type ProjectPathMove, remapMovePath } from "./move-control";
import { ProjectMoveWriter } from "./project-move-writer";

/**
 * Persist an artifact only when the filesystem confirms the complete payload is
 * readable, then swap it into place atomically.
 *
 * Content is staged to a temporary sibling and verified (byte count, on-disk
 * size, readability) before an atomic `rename` publishes it. `agent://<id>`
 * discovers `${id}.md` by scanning the artifacts directory rather than reading
 * `result.outputPath`, so a direct in-place write that fell short would leave a
 * truncated file resolvable as incomplete output and a failed follow-up write
 * would destroy the prior valid artifact. Staging keeps both hazards out: on
 * any failure the temp file is removed and the existing artifact at `path` is
 * untouched.
 *
 * Returns the verified UTF-8 byte count.
 */
export async function writeArtifact(path: string, content: string): Promise<number> {
	const expectedBytes = Buffer.byteLength(content);
	const tempPath = `${path}.tmp-${crypto.randomUUID()}`;
	try {
		const writtenBytes = await Bun.write(tempPath, content);
		if (writtenBytes !== expectedBytes) {
			throw new Error(`Artifact write incomplete: wrote ${writtenBytes} of ${expectedBytes} bytes`);
		}
		const file = Bun.file(tempPath);
		if (file.size !== expectedBytes) {
			throw new Error(`Artifact size mismatch: found ${file.size} of ${expectedBytes} bytes`);
		}
		await file.slice(0, Math.min(expectedBytes, 1)).arrayBuffer();
		await replaceFileAtomically(tempPath, path);
	} catch (error) {
		// Best-effort cleanup: the write or publication error is the one to report.
		await removeStagedArtifact(tempPath);
		throw error;
	}
	return expectedBytes;
}

async function removeStagedArtifact(tempPath: string): Promise<void> {
	await fs.rm(tempPath, { force: true }).catch(cleanupError => {
		logger.warn("Failed to remove staged artifact", { tempPath, error: toError(cleanupError).message });
	});
}

async function copySpill(source: string, target: string): Promise<boolean> {
	const staging = `${target}.tmp-${crypto.randomUUID()}`;
	try {
		await fs.copyFile(source, staging);
		return publishStagedFileSync(staging, target);
	} finally {
		await removeStagedArtifact(staging);
	}
}

export interface SpillAllocation {
	id: string;
	path: string;
	finishSpill: () => Promise<string>;
}

/**
 * Spill surface shared by a session and the subagents that adopt its manager.
 * {@link ArtifactManager} implements it on the owning thread; a subagent worker
 * holds a remote implementation whose ids come from the owner
 * (`thread/services/runtime-remote.ts`), so ids stay unique across the tree.
 */
export interface ArtifactManagerApi {
	/** Absent for third-party writers that cannot promise a safe move. */
	readonly projectMoveWriter?: ProjectMoveWriter;
	adoptProjectPaths?(paths: readonly ProjectPathMove[]): void;
	/** Called when `adoptContinuation` moves the owning session's directory. */
	onContinuation?(listener: () => void): () => void;
	/** Re-root a child journal path under an earlier session directory onto the active one. */
	rebaseContinuationFile?(file: string): string;
	/** The `local://` root spills live in; may not exist until the first spill is saved. */
	readonly dir: string;
	/**
	 * The owning session's directory (`<session>` beside `<session>.jsonl`), which
	 * `getArtifactsDir()` and `resolveLocalRoot` key off; null without a session file.
	 */
	readonly sessionDir: string | null;
	waitForReady?(): Promise<void>;
	recordChange?(input: ChangeInput): void;
	/** Claim the next spill id and its file without writing content. */
	allocatePath(): Promise<{ id: string; path: string; finishSpill?(): Promise<string> }>;
	/** Save `content` as a new spill; returns its id. */
	save(content: string): Promise<string>;
	exists(id: string): Promise<boolean>;
	/** Full path of a spill file, or null when it does not exist. */
	getPath(id: string): Promise<string | null>;
}

/** Outstanding snapshots and spills hold old locations; the live manager retains only the latest one. */
export class ProjectLocation {
	#move?: { paths: readonly ProjectPathMove[]; next: ProjectLocation };

	advance(paths: readonly ProjectPathMove[]): ProjectLocation {
		const next = new ProjectLocation();
		this.#move = { paths, next };
		return next;
	}

	resolve(file: string): string {
		for (let move = this.#move; move; move = move.next.#move) file = remapMovePath(file, move.paths);
		return file;
	}
}

/**
 * Manages spill storage for a session.
 *
 * Spills get sequential ids at the session's `local://` root. That root is
 * shared with the agent's own `local://` writes, so each id's file is claimed
 * exclusively before content lands: a model-written `7.log` is skipped, never
 * clobbered. The directory is created lazily on first write.
 *
 * Subagents do not own their own `ArtifactManager`. The parent's instance is
 * adopted via `SessionManager.adoptArtifactManager`, so the whole parent +
 * subagent tree shares one id space and one root.
 */
export class ArtifactManager implements ArtifactManagerApi {
	#nextId = 0;
	#spillLocation = new ProjectLocation();
	readonly projectMoveWriter = new ProjectMoveWriter();
	#dir: string;
	#sessionDir: string | null;
	#initPromise: Promise<void> | null = null;
	#ready: Promise<void> | undefined;
	readonly #continuationListeners = new Set<() => void>();
	readonly #continuationMoves: ProjectPathMove[] = [];

	/**
	 * @param dir The `local://` root that holds spill files. Created lazily on first save.
	 * @param sessionDir The owning session's directory, carried for adopting subagents.
	 * @param ready Settles once `dir` is seeded (a session move copying the previous
	 *   session's files in the background). Id scans and lookups wait for it,
	 *   so new ids never collide with copied ones. Must not reject.
	 */
	constructor(dir: string, sessionDir: string | null, ready?: Promise<void>) {
		this.#dir = dir;
		this.#sessionDir = sessionDir;
		this.#ready = ready;
	}

	get dir(): string {
		return this.#dir;
	}

	get sessionDir(): string | null {
		return this.#sessionDir;
	}

	/** Rebind in place: nested sessions and published RPC handles keep the same manager. */
	adoptProjectPaths(paths: readonly ProjectPathMove[]): void {
		this.#dir = remapMovePath(this.#dir, paths);
		if (this.#sessionDir) this.#sessionDir = remapMovePath(this.#sessionDir, paths);
		this.#spillLocation = this.#spillLocation.advance(paths);
	}

	adoptContinuation(dir: string, sessionDir: string | null, ready: Promise<void>): void {
		const previous = this.#sessionDir;
		this.#dir = dir;
		this.#sessionDir = sessionDir;
		this.#ready = ready;
		this.#initPromise = null;
		if (previous !== null && sessionDir !== null && previous !== sessionDir) {
			this.#continuationMoves.push({ from: previous, to: sessionDir });
			for (const listener of this.#continuationListeners) listener();
		}
	}

	onContinuation(listener: () => void): () => void {
		this.#continuationListeners.add(listener);
		return () => {
			this.#continuationListeners.delete(listener);
		};
	}

	rebaseContinuationFile(file: string): string {
		for (const move of this.#continuationMoves) file = remapMovePath(file, [move]);
		return file;
	}

	recordChange(input: ChangeInput): void {
		const dir = this.#sessionDir;
		if (!dir || input.path.startsWith(dir + path.sep)) return;
		const ready = this.#ready;
		ChangeJournal.at(dir).recordChange(input, () => ready);
	}

	async waitForReady(): Promise<void> {
		let ready: Promise<void> | undefined;
		do {
			ready = this.#ready;
			await ready;
		} while (ready !== this.#ready);
	}

	async #initialize(dir: string): Promise<void> {
		await this.#ready;
		if (dir !== this.#dir) return;
		await fs.mkdir(dir, { recursive: true });
		const files = await fs.readdir(dir);
		if (dir !== this.#dir) return;
		for (const file of files) {
			const id = spillIdOfFileName(file);
			if (id !== undefined && id >= this.#nextId) this.#nextId = id + 1;
		}
	}

	async #finishSpill(id: string, source: string, location: ProjectLocation): Promise<string> {
		// Renames move the open file itself. A continuation only copied its prefix.
		source = location.resolve(source);
		if (source === path.join(this.#dir, spillFileName(id))) return id;
		using _writer = this.projectMoveWriter.enter();
		return (await this.#claimSpill(source)).id;
	}

	async allocatePath(): Promise<SpillAllocation> {
		using _writer = this.projectMoveWriter.enter();
		const { id, path: filePath } = await this.#claimSpill();
		const location = this.#spillLocation;
		return { id, path: filePath, finishSpill: () => this.#finishSpill(id, filePath, location) };
	}

	async #claimSpill(source?: string): Promise<{ id: string; path: string }> {
		for (;;) {
			const dir = this.#dir;
			this.#initPromise ??= this.#initialize(dir);
			const initializing = this.#initPromise;
			try {
				await initializing;
			} catch (error) {
				if (this.#initPromise === initializing) this.#initPromise = null;
				if (dir !== this.#dir) continue;
				throw error;
			}
			if (dir !== this.#dir) continue;
			const id = String(this.#nextId++);
			const filePath = path.join(dir, spillFileName(id));
			try {
				if (source === undefined) {
					const handle = await fs.open(filePath, "wx");
					await handle.close();
				} else if (!(await copySpill(source, filePath))) continue;
				if (dir === this.#dir) return { id, path: filePath };
			} catch (err) {
				if (dir === this.#dir && !isEexist(err)) throw err;
			}
		}
	}

	async save(content: string): Promise<string> {
		using _writer = this.projectMoveWriter.enter();
		for (;;) {
			const allocation = await this.allocatePath();
			const dir = this.#dir;
			if (allocation.path !== path.join(dir, spillFileName(allocation.id))) continue;
			await writeArtifact(allocation.path, content);
			if (dir === this.#dir) return allocation.id;
		}
	}

	async exists(id: string): Promise<boolean> {
		return (await this.getPath(id)) !== null;
	}

	async getPath(id: string): Promise<string | null> {
		for (;;) {
			const dir = this.#dir;
			await this.#ready;
			if (dir !== this.#dir) continue;
			const filePath = path.join(dir, spillFileName(id));
			const stat = await fs.stat(filePath).catch(() => undefined);
			if (dir === this.#dir) return stat?.isFile() ? filePath : null;
		}
	}
}
