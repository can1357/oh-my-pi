/**
 * Where a session's `local://` root lives. Dependency-free (it reads its folder name from the import-free
 * `session/artifacts-dir-entries`) so the session manager can place spills (`local://<N>.log`) there without
 * importing the protocol handler.
 */
import * as os from "node:os";
import * as path from "node:path";
import { LOCAL_ROOT_DIR } from "../session/artifacts-dir-entries";

export interface LocalProtocolOptions {
	getArtifactsDir?: () => string | null;
	getSessionId?: () => string | null;
	/** Exact `local://` root when `getArtifactsDir`/`getSessionId` do not imply it (e.g. an adopted manager's root). */
	getLocalRoot?: () => string | null;
	/** Settles once the pending artifact copy into the current session's local root (if any) has finished. */
	ready?: () => Promise<void>;
	/**
	 * Capture the root and the completion of the artifact copy seeding it in one synchronous step, so a
	 * session switch cannot pair one session's folder with another session's copy. Cross-thread bridges
	 * supply this so a worker read makes one round-trip instead of separate getter calls.
	 */
	capture?: () => LocalProtocolCapture;
}

/** A session's `local://` root and its pending artifact copy completion, captured together. */
export interface LocalProtocolCapture {
	readonly artifactsDir: string | null;
	readonly sessionId: string | null;
	readonly root: string;
	readonly done: Promise<void>;
}

const WINDOWS_LOCAL_ROOT_MAX_CHARS = 180;

function safeSessionId(options: LocalProtocolOptions): string {
	const raw = options.getSessionId?.() ?? "session";
	const safe = raw.replace(/[^a-zA-Z0-9_.-]/g, "_");
	return safe && safe !== "." && safe !== ".." ? safe : "session";
}

/** Resolve the session-scoped local:// root, shortening long Windows artifact paths before writes hit MAX_PATH. */
export function resolveLocalRoot(options: LocalProtocolOptions, platform: NodeJS.Platform = process.platform): string {
	const localRoot = options.getLocalRoot?.();
	if (localRoot) return path.resolve(localRoot);
	const artifactsDir = options.getArtifactsDir?.();
	if (artifactsDir) {
		const candidate = path.resolve(artifactsDir, LOCAL_ROOT_DIR);
		if (platform !== "win32" || candidate.length < WINDOWS_LOCAL_ROOT_MAX_CHARS) return candidate;
	}

	// Key long Windows paths by session ID so spills remain accessible after a session moves.
	return path.join(os.tmpdir(), "omp-local", safeSessionId(options));
}

/**
 * Capture the `local://` root and its pending artifact copy's completion in one synchronous turn, so
 * `root` is the folder that copy seeds even if the session switches while `done` is awaited. `done` is
 * pre-handled against unhandled rejection; callers awaiting it still observe any failure.
 */
export function captureLocalRoot(options: LocalProtocolOptions, platform?: NodeJS.Platform): LocalProtocolCapture {
	if (options.capture) {
		const captured = options.capture();
		captured.done.catch(() => {});
		return captured;
	}
	const artifactsDir = options.getArtifactsDir?.() ?? null;
	const sessionId = options.getSessionId?.() ?? null;
	const localRoot = options.getLocalRoot?.() ?? null;
	const root = path.resolve(
		resolveLocalRoot(
			{ getArtifactsDir: () => artifactsDir, getSessionId: () => sessionId, getLocalRoot: () => localRoot },
			platform,
		),
	);
	let done: Promise<void>;
	try {
		done = Promise.resolve(options.ready?.());
	} catch (error) {
		done = Promise.reject(error);
	}
	done.catch(() => {});
	return { root, artifactsDir, sessionId, done };
}

/** Resolve the session's `local://` root after its pending artifact copy finishes (when one is pending). */
export async function readyLocalRoot(options: LocalProtocolOptions, platform?: NodeJS.Platform): Promise<string> {
	const { root, done } = captureLocalRoot(options, platform);
	await done;
	return root;
}
