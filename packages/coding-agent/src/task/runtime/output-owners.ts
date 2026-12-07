/**
 * Owner provenance for published agent outputs, retained after the live
 * registry ref is gone. A retired external handle still leaves its `<id>.md`
 * artifact on disk; the registry cannot answer who may read it, so the
 * spawning root session is remembered per artifact directory.
 */
import * as path from "node:path";

interface DirectoryOwner {
	readonly rootSessionKey: string;
	readonly ownerSessionKey?: string;
}

const directoryOwners = new Map<string, DirectoryOwner>();

/** Remember the root session that owns outputs under `artifactsDir`. */
export function rememberAgentArtifactsOwner(
	artifactsDir: string,
	rootSessionKey: string | undefined,
	ownerSessionKey?: string,
): void {
	if (!rootSessionKey) return;
	directoryOwners.set(path.resolve(artifactsDir), { rootSessionKey, ownerSessionKey });
}

/** Root session that owns the directory containing `filePath`, if known. */
export function agentOutputOwnerForPath(filePath: string): string | undefined {
	return directoryOwners.get(path.dirname(path.resolve(filePath)))?.rootSessionKey;
}

/** Drop provenance for one artifact directory. */
export function forgetAgentArtifactsOwner(artifactsDir: string): void {
	directoryOwners.delete(path.resolve(artifactsDir));
}

/** Drop provenance for every external output owned by one AgentSession. */
export function forgetAgentArtifactsOwnerForSession(ownerSessionKey: string): void {
	for (const [dir, owner] of directoryOwners) {
		if (owner.ownerSessionKey === ownerSessionKey) directoryOwners.delete(dir);
	}
}

/** Test-only: drop retained output provenance. */
export function resetAgentOutputOwnersForTests(): void {
	directoryOwners.clear();
}
