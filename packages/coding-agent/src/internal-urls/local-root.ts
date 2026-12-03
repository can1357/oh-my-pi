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
}

const WINDOWS_LOCAL_ROOT_MAX_CHARS = 180;

function safeSessionId(options: LocalProtocolOptions): string {
	const raw = options.getSessionId?.() ?? "session";
	const safe = raw.replace(/[^a-zA-Z0-9_.-]/g, "_");
	return safe && safe !== "." && safe !== ".." ? safe : "session";
}

/**
 * Resolve the session-scoped `local://` root. Without an artifact directory or when its Windows
 * `local/` path reaches 180 characters, use `omp-local/<session id>` under `tmpDir`.
 */
export function resolveLocalRoot(
	options: LocalProtocolOptions,
	platform: NodeJS.Platform = process.platform,
	tmpDir: string = os.tmpdir(),
): string {
	const artifactsDir = options.getArtifactsDir?.();
	if (artifactsDir) {
		const candidate = path.resolve(artifactsDir, LOCAL_ROOT_DIR);
		if (platform !== "win32" || candidate.length < WINDOWS_LOCAL_ROOT_MAX_CHARS) return candidate;
	}

	// Key long Windows paths by session ID so spills remain accessible after a session moves.
	return path.join(tmpDir, "omp-local", safeSessionId(options));
}
