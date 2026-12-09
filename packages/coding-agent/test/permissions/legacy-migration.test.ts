import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NativePermissionRuntime } from "@oh-my-pi/pi-natives";
import {
	clearLegacyApprovalCacheDb,
	migrateLegacyApprovalCacheIfNeeded,
	readLegacyApprovalGrants,
} from "../../src/permissions/legacy-migration";
import type { PermissionGrantSpec } from "../../src/permissions/types";

const LEGACY_KEYS = ["exec\0/repo/bin", "write\0/repo/src"];

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

/** An agent dir holding only a legacy `approval-cache.db` with {@link LEGACY_KEYS}. */
function makeLegacyAgentDir(): string {
	const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-legacy-migration-"));
	tempDirs.push(agentDir);
	const db = new Database(path.join(agentDir, "approval-cache.db"));
	try {
		db.run("CREATE TABLE grants (key TEXT PRIMARY KEY)");
		for (const key of LEGACY_KEYS) db.run("INSERT INTO grants (key) VALUES (?)", [key]);
	} finally {
		db.close();
	}
	return agentDir;
}

function persistentKeys(agentDir: string): string[] {
	const grants = JSON.parse(new NativePermissionRuntime(agentDir).listGrants("s")) as PermissionGrantSpec[];
	return grants
		.filter(g => g.scope === "persistent")
		.map(g => g.key)
		.sort();
}

describe("legacy approval-cache.db migration", () => {
	it("imports once when two first starts both read the legacy cache before either imports", () => {
		const agentDir = makeLegacyAgentDir();
		const first = readLegacyApprovalGrants(agentDir);
		const second = readLegacyApprovalGrants(agentDir);
		expect(first?.map(g => g.key).sort()).toEqual(LEGACY_KEYS);
		const imported = [first, second].map(grants =>
			new NativePermissionRuntime(agentDir).importLegacyGrantsOnce(JSON.stringify(grants)),
		);
		expect(imported).toEqual([true, false]);
		expect(persistentKeys(agentDir)).toEqual(LEGACY_KEYS);
	});

	it("never resurrects grants forgotten after another process migrated", () => {
		const agentDir = makeLegacyAgentDir();
		// A concurrent first start read the legacy rows before this process migrated.
		const stale = readLegacyApprovalGrants(agentDir);
		const runtime = new NativePermissionRuntime(agentDir);
		migrateLegacyApprovalCacheIfNeeded(agentDir, runtime);
		expect(persistentKeys(agentDir)).toEqual(LEGACY_KEYS);

		// `/forget-approvals`.
		runtime.clearAllGrants();
		clearLegacyApprovalCacheDb(agentDir);

		expect(new NativePermissionRuntime(agentDir).importLegacyGrantsOnce(JSON.stringify(stale))).toBe(false);
		expect(persistentKeys(agentDir)).toEqual([]);
	});

	it("still migrates when permissions.redb exists without a committed migration", () => {
		const agentDir = makeLegacyAgentDir();
		// An earlier start created permissions.redb but stopped before the legacy import committed.
		const unrelated: PermissionGrantSpec = {
			scope: "persistent",
			key: "read\0/elsewhere",
			fact: { kind: "path_tier", tier: "read", target: "/elsewhere" },
		};
		new NativePermissionRuntime(agentDir).recordGrant("", JSON.stringify(unrelated));
		expect(fs.existsSync(path.join(agentDir, "permissions.redb"))).toBe(true);

		migrateLegacyApprovalCacheIfNeeded(agentDir, new NativePermissionRuntime(agentDir));
		expect(persistentKeys(agentDir)).toEqual([...LEGACY_KEYS, unrelated.key].sort());
	});
});
