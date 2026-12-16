import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { FileLock } from "@oh-my-pi/pi-natives";
import type { SessionOwnerInfo } from "./move-control";

/** A daemon grant remains reserved only while the client holds its lifetime lock. */
export interface SavedLease {
	key: string;
	profile: string;
	token: string;
	session?: SessionOwnerInfo;
}

interface LeaseRow {
	key: string;
	profile: string;
	token: string;
	session: string | null;
}

/** Lifetime tokens are private to one claim, never reused for a different holder. */
export function leaseLockPath(dir: string, token: string): string {
	return path.join(dir, "owners", token);
}

/** Persist managed claims before acknowledging them, including their move metadata. */
export class SessionLeaseStore {
	readonly #db: Database;

	constructor(dir: string) {
		this.#db = new Database(path.join(dir, "claims.db"), { create: true });
		try {
			this.#db.run("PRAGMA journal_mode = WAL");
			this.#db.run("PRAGMA synchronous = NORMAL");
			this.#db.run(
				"CREATE TABLE IF NOT EXISTS claims (key TEXT PRIMARY KEY, profile TEXT NOT NULL, token TEXT NOT NULL, session TEXT)",
			);
		} catch (error) {
			this.#db.close();
			throw error;
		}
	}

	/** Load grants before accepting requests on a successor daemon. */
	load(): SavedLease[] {
		return this.#db
			.query<LeaseRow, []>("SELECT * FROM claims")
			.all()
			.map(row => ({ ...row, session: row.session === null ? undefined : JSON.parse(row.session) }));
	}

	/** Commit a new grant or updated writer metadata. */
	save(key: string, profile: string, token: string, session?: SessionOwnerInfo): void {
		this.#db
			.query("INSERT OR REPLACE INTO claims VALUES (?, ?, ?, ?)")
			.run(key, profile, token, session ? JSON.stringify(session) : null);
	}

	/** Forget a released grant; the token is never usable again. */
	delete(key: string): void {
		this.#db.query("DELETE FROM claims WHERE key = ?").run(key);
	}

	/** Close the daemon's write handle before replacement. */
	close(): void {
		this.#db.close();
	}
}

/** Offline fallback must not overlap a live managed grant in the daemon's store. */
export function offlineLeaseHeld(dir: string, key: string): boolean {
	return readOfflineLeases(dir, [key])?.[0] ?? false;
}

/** Observe durable claims even during an outage, without taking any locks. */
export function readOfflineLeases(dir: string, keys: readonly string[]): boolean[] | undefined {
	const file = path.join(dir, "claims.db");
	if (!fs.statSync(file, { throwIfNoEntry: false })) return undefined;
	using db = new Database(file, { readonly: true });
	const lookup = db.query<{ token: string }, [string]>("SELECT token FROM claims WHERE key = ?");
	return keys.map(key => {
		const row = lookup.get(key);
		return row !== null && FileLock.isHeld(leaseLockPath(dir, row.token));
	});
}
