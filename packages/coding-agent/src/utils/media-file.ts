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

const STREAM_HASH_CHUNK_BYTES = 1024 * 1024;

async function hashFilePrefix(filePath: string): Promise<string> {
	const hasher = new Bun.CryptoHasher("sha256");
	const handle = await fsp.open(filePath, "r");
	try {
		const buffer = Buffer.allocUnsafe(STREAM_HASH_CHUNK_BYTES);
		while (true) {
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
			if (bytesRead === 0) break;
			hasher.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
		}
	} finally {
		await handle.close();
	}
	return hasher.digest("hex").slice(0, 16);
}

/**
 * Keep a durable copy of an attached video or audio file inside the session's `local://`
 * root so client-side `video_read` calls and reloaded turns keep working even if the user
 * moves or deletes the original file. Uses `COPYFILE_FICLONE` (zero-copy CoW clone on APFS/
 * btrfs/xfs, falling back to a regular copy elsewhere). Returns undefined when the session
 * has no artifacts directory or the copy fails.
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
		const hash = await hashFilePrefix(absolutePath);
		const url = `local://attached-${kind}-${hash}${ext}`;
		const filePath = InternalUrlRouter.instance().locateSync(url, {
			localProtocolOptions: {
				getArtifactsDir: () => artifactsDir,
				getSessionId: () => sessionId,
			},
		});
		if (filePath === undefined) return undefined;
		if (!(await Bun.file(filePath).exists())) {
			await fsp.mkdir(path.dirname(filePath), { recursive: true });
			const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
			try {
				await fsp.copyFile(absolutePath, tempPath, fs.constants.COPYFILE_FICLONE);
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
