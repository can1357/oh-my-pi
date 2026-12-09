import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import type { NativePermissionRuntime } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import type { PermissionGrantSpec } from "./types";

const LEGACY_DB_FILENAME = "approval-cache.db";

/**
 * Grants in legacy `<agentDir>/approval-cache.db` (`${tier}\0${target}` keys), or `undefined` when
 * there is no legacy cache or it holds no grants. Whether they were already migrated is decided by
 * Rust's committed migration marker, never by `permissions.redb` existing: a first start interrupted
 * after redb created its file but before the import committed must still migrate.
 */
export function readLegacyApprovalGrants(agentDir: string): PermissionGrantSpec[] | undefined {
	const legacyPath = path.join(agentDir, LEGACY_DB_FILENAME);
	if (!fs.existsSync(legacyPath)) return undefined;
	const db = new Database(legacyPath, { readonly: true });
	try {
		const grants: PermissionGrantSpec[] = [];
		for (const row of db.query<{ key: string }, []>("SELECT key FROM grants").all()) {
			if (typeof row.key !== "string") continue;
			const sep = row.key.indexOf("\0");
			if (sep <= 0) continue;
			const tier = row.key.slice(0, sep);
			const target = row.key.slice(sep + 1);
			if (tier !== "read" && tier !== "write" && tier !== "exec") continue;
			if (target.length === 0) continue;
			grants.push({ scope: "persistent", key: row.key, fact: { kind: "path_tier", tier, target } });
		}
		return grants.length > 0 ? grants : undefined;
	} finally {
		db.close();
	}
}

/**
 * One-shot migration of legacy `approval-cache.db` grants into `permissions.redb`. The import and the
 * test-and-set of Rust's migration marker share one redb write transaction (`clearAllGrants` sets the
 * marker too), so concurrent first starts import once and grants forgotten meanwhile stay forgotten.
 * Leaves `approval-cache.db` intact on disk for safe rollback.
 */
export function migrateLegacyApprovalCacheIfNeeded(agentDir: string, runtime: NativePermissionRuntime): void {
	try {
		const grants = readLegacyApprovalGrants(agentDir);
		if (grants) runtime.importLegacyGrantsOnce(JSON.stringify(grants));
	} catch (err) {
		logger.warn("permissions: legacy approval-cache.db migration failed; continuing cleanly", {
			agentDir,
			err: String(err),
		});
	}
}

/**
 * Clear legacy `approval-cache.db` rows if the file still exists (called by
 * `/forget-approvals` alongside `runtime.clearAllGrants()` so cleared grants
 * are never re-imported).
 */
export function clearLegacyApprovalCacheDb(agentDir: string): void {
	const legacyPath = path.join(agentDir, LEGACY_DB_FILENAME);
	if (!fs.existsSync(legacyPath)) return;
	let db: Database | undefined;
	try {
		db = new Database(legacyPath);
		db.run("PRAGMA busy_timeout = 1000");
		db.run("DELETE FROM grants");
	} catch (err) {
		logger.warn("permissions: failed to clear legacy approval-cache.db", {
			legacyPath,
			err: String(err),
		});
	} finally {
		db?.close();
	}
}
