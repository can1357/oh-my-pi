/**
 * Owner provenance for published agent outputs, retained after the live
 * registry ref is gone. A retired external handle still leaves its `<id>.md`
 * artifact on disk; the registry cannot answer who may read it, so the
 * spawning root session is remembered per artifact directory.
 */
import * as path from "node:path";

const directoryOwners = new Map<string, string>();

/** Remember the root session that owns outputs under `artifactsDir`. */
export function rememberAgentArtifactsOwner(artifactsDir: string, sessionKey: string | undefined): void {
	if (sessionKey) directoryOwners.set(path.resolve(artifactsDir), sessionKey);
}

/** Root session that owns `filePath`, using the longest matching artifact directory. */
export function agentOutputOwnerForPath(filePath: string): string | undefined {
	const target = path.resolve(filePath);
	let bestDir = "";
	let owner: string | undefined;
	for (const [dir, candidate] of directoryOwners) {
		if (target !== dir && !target.startsWith(`${dir}${path.sep}`)) continue;
		if (dir.length > bestDir.length) {
			bestDir = dir;
			owner = candidate;
		}
	}
	return owner;
}

/** Test-only: drop retained output provenance. */
export function resetAgentOutputOwnersForTests(): void {
	directoryOwners.clear();
}
