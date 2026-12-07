/**
 * Owner provenance for published agent outputs, retained after the live
 * registry ref is gone. A retired external handle still leaves its `<id>.md`
 * artifact on disk; the registry cannot answer who may read it, so the
 * spawning root session is remembered here for `agent://` access checks.
 */
const owners = new Map<string, string>();

/** Remember the root session that owns `agentId`'s published output. */
export function rememberAgentOutputOwner(agentId: string, sessionKey: string | undefined): void {
	if (sessionKey) owners.set(agentId, sessionKey);
}

/** Root session that owns `agentId`'s published output, if known. */
export function agentOutputOwner(agentId: string): string | undefined {
	return owners.get(agentId);
}

/** Test-only: drop retained output provenance. */
export function resetAgentOutputOwnersForTests(): void {
	owners.clear();
}
