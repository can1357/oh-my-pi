/** Compatibility adapter over `permissionService` (`permissions.redb` + Rust session grants) until PR 6 removes it. */
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { type PermissionGrantSpec, permissionService } from "../permissions";

export const APPROVAL_CACHE_FILENAME = "permissions.redb";
/** Read surface shared by the resolver's checks: which of `keys` any tier holds. */
export interface ApprovalGrantStore {
	present(keys: readonly string[]): ReadonlySet<string>;
}

/** Where a grant lives: this conversation's memory (`session`) or the shared database (`global`). */
export type ApprovalTier = "session" | "global";

function toGrantSpec(key: string, scope: "session" | "persistent"): PermissionGrantSpec {
	const sep = key.indexOf("\0");
	const tier = sep >= 0 ? key.slice(0, sep) : "";
	const target = sep >= 0 ? key.slice(sep + 1) : key;
	return {
		scope,
		key: `${tier}\0${target}`,
		fact: { kind: "path_tier", tier, target },
	};
}

function presentInRuntime(agentDir: string, sessionId: string, keys: readonly string[]): ReadonlySet<string> {
	if (keys.length === 0) return new Set();
	return new Set(permissionService.hasGrants(sessionId, keys, undefined, agentDir));
}

/** Persistent grant store for one agent directory, backed by `permissionService`. */
export class ApprovalCache implements ApprovalGrantStore {
	readonly #agentDir: string;
	readonly filePath: string;

	constructor(agentDir: string) {
		this.#agentDir = path.resolve(agentDir);
		this.filePath = path.join(this.#agentDir, APPROVAL_CACHE_FILENAME);
	}

	present(keys: readonly string[]): ReadonlySet<string> {
		return presentInRuntime(this.#agentDir, "", keys);
	}

	record(key: string, _tool: string): void {
		permissionService.recordGrants("", [toGrantSpec(key, "persistent")], undefined, this.#agentDir);
	}

	/** Delete every remembered grant; a missing database has nothing to forget. */
	clear(): void {
		permissionService.clearAllGrants(this.#agentDir);
	}
}

/** One conversation's session tier plus its agent directory's persistent store. */
export class ApprovalGrants implements ApprovalGrantStore {
	readonly #agentDir: string;
	readonly #sessionId: string | undefined;
	readonly #localSessionGrants: Set<string> | undefined;
	#clearAllGeneration: number;

	constructor(agentDir: string, sessionId?: string) {
		this.#agentDir = path.resolve(agentDir);
		this.#sessionId = sessionId;
		this.#localSessionGrants = sessionId === undefined ? new Set() : undefined;
		this.#clearAllGeneration = permissionService.clearAllGeneration;
	}

	#syncLocalSession(): void {
		if (!this.#localSessionGrants) return;
		const current = permissionService.clearAllGeneration;
		if (current !== this.#clearAllGeneration) {
			this.#localSessionGrants.clear();
			this.#clearAllGeneration = current;
		}
	}

	present(keys: readonly string[]): ReadonlySet<string> {
		if (keys.length === 0) return new Set();
		this.#syncLocalSession();
		const found = new Set(permissionService.hasGrants(this.#sessionId ?? "", keys, undefined, this.#agentDir));
		if (this.#localSessionGrants) {
			for (const key of keys) {
				if (this.#localSessionGrants.has(key)) found.add(key);
			}
		}
		return found;
	}

	record(key: string, _tool: string, tier: ApprovalTier): void {
		if (tier === "session" && this.#localSessionGrants) {
			this.#syncLocalSession();
			this.#localSessionGrants.add(key);
			return;
		}
		const scope = tier === "global" ? "persistent" : "session";
		permissionService.recordGrants(this.#sessionId ?? "", [toGrantSpec(key, scope)], undefined, this.#agentDir);
	}
}

/** Grants for one conversation; without a `sessionId` the session tier is a fresh, unshared store. */
export function getApprovalGrants(agentDir: string = getAgentDir(), sessionId?: string): ApprovalGrants {
	return new ApprovalGrants(agentDir, sessionId);
}

/** Forget every remembered approval under an agent directory: the database and every session tier. */
export function clearApprovalGrants(agentDir: string = getAgentDir()): void {
	permissionService.clearAllGrants(path.resolve(agentDir));
}
