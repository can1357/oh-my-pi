import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { InternalUrlRouter } from "../internal-urls";

/** Minimal session contract needed to keep and locate session-owned media files under `local://`. */
export interface MediaFileSession {
	getArtifactsDir(): string | null;
	getSessionId(): string;
}

export interface PersistedSessionMediaFile {
	/** Relocation-safe `local://` URL resolved against the session's current artifacts root. */
	readonly url: string;
	/** Current filesystem path of the kept copy. */
	readonly filePath: string;
}

const FILE_KEY_SAMPLE_BYTES = 1024 * 1024;
/** Larger files are kept only where the filesystem clones them without copying bytes. */
const MAX_COPIED_MEDIA_BYTES = 256 * 1024 * 1024;

/** Key of a file's current content from its size, modification time, first and last MiB: a clip read must not scan the whole source. */
async function mediaFileKey(filePath: string, stat: fs.Stats): Promise<string> {
	const file = Bun.file(filePath);
	const hasher = new Bun.CryptoHasher("sha256").update(`${stat.size}:${stat.mtimeMs}\n`);
	hasher.update(await file.slice(0, FILE_KEY_SAMPLE_BYTES).arrayBuffer());
	const tail = Math.max(FILE_KEY_SAMPLE_BYTES, stat.size - FILE_KEY_SAMPLE_BYTES);
	if (tail < stat.size) hasher.update(await file.slice(tail, stat.size).arrayBuffer());
	return hasher.digest("hex").slice(0, 16);
}

/**
 * Keep a durable copy of an attached video or audio file inside the session's `local://`
 * root so client-side `video_read` calls and reloaded turns keep working even if the user
 * moves or deletes the original file. Uses `COPYFILE_FICLONE` (zero-copy CoW clone on APFS/
 * btrfs/xfs, falling back to a regular copy elsewhere, up to {@link MAX_COPIED_MEDIA_BYTES}).
 * Returns undefined when the session has no artifacts directory or the copy fails.
 */
export async function persistSessionMediaFile(
	absolutePath: string,
	kind: "video" | "audio",
	session: Partial<MediaFileSession> | undefined,
): Promise<PersistedSessionMediaFile | undefined> {
	if (!session || typeof session.getArtifactsDir !== "function" || typeof session.getSessionId !== "function") {
		return undefined;
	}
	const artifactsDir = session.getArtifactsDir();
	if (!artifactsDir) return undefined;
	const sessionId = session.getSessionId();
	try {
		const ext = path
			.extname(absolutePath)
			.toLowerCase()
			.replace(/[^.a-z0-9]/g, "");
		const stat = await fsp.stat(absolutePath);
		const hash = await mediaFileKey(absolutePath, stat);
		const url = `local://attached-${kind}-${hash}${ext}`;
		const filePath = InternalUrlRouter.instance().locateSync(url, {
			localProtocolOptions: {
				getArtifactsDir: () => artifactsDir,
				getSessionId: () => sessionId,
			},
		});
		if (filePath === undefined) return undefined;
		if (!(await Bun.file(filePath).exists())) {
			// Bun on Windows ignores COPYFILE_FICLONE_FORCE and copies every byte.
			if (stat.size > MAX_COPIED_MEDIA_BYTES && process.platform === "win32") return undefined;
			await fsp.mkdir(path.dirname(filePath), { recursive: true });
			const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
			try {
				const { COPYFILE_FICLONE, COPYFILE_FICLONE_FORCE } = fs.constants;
				const mode = stat.size > MAX_COPIED_MEDIA_BYTES ? COPYFILE_FICLONE_FORCE : COPYFILE_FICLONE;
				await fsp.copyFile(absolutePath, tempPath, mode);
				await fsp.rename(tempPath, filePath);
			} catch (error) {
				await fsp.unlink(tempPath).catch(() => {});
				if (!(await Bun.file(filePath).exists())) throw error;
			}
		}
		return { url, filePath };
	} catch (error) {
		logger.warn("Failed to persist session media file", {
			kind,
			path: absolutePath,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

/**
 * Resolve a stored media path (`local://` URL or filesystem path) back to an existing local file path.
 * Returns undefined if a `local://` URL cannot be located for the current session.
 */
export function resolveSessionMediaPath(
	sourcePath: string,
	session: Partial<MediaFileSession> | undefined,
): string | undefined {
	const router = InternalUrlRouter.instance();
	if (!router.canHandle(sourcePath)) return sourcePath;
	if (!session || typeof session.getArtifactsDir !== "function" || typeof session.getSessionId !== "function") {
		return undefined;
	}
	try {
		return router.locateSync(sourcePath, {
			localProtocolOptions: {
				getArtifactsDir: () => session.getArtifactsDir!(),
				getSessionId: () => session.getSessionId!(),
			},
		});
	} catch {
		return undefined;
	}
}
