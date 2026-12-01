/**
 * What each budgeted auth-gateway client spent, kept in SQLite per client
 * name so neither a token rotation, an edited limit nor a restart refills a
 * budget. Amounts are whole nanodollars, so sums meet a limit exactly.
 */
import type { Database } from "bun:sqlite";
import { initializeSqliteSchema, openSqliteDatabaseSync } from "@oh-my-pi/pi-utils";

/** Longest budget window; older spend is pruned. */
export const MAX_BUDGET_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;

export class ClientSpendLedger {
	readonly #path: string;
	#db: Database | undefined;
	#closed = false;

	/** Opened on first use; `:memory:` forgets spend on restart. */
	constructor(path: string) {
		this.#path = path;
	}

	open(): Database | undefined {
		if (this.#db || this.#closed) return this.#db;
		this.#db = this.#connect();
		return this.#db;
	}

	#connect(): Database {
		return openSqliteDatabaseSync(this.#path, db => {
			db.run("PRAGMA journal_mode = WAL");
			initializeSqliteSchema(db, () => {
				db.run(
					"CREATE TABLE IF NOT EXISTS client_spend (client TEXT NOT NULL, nanos INTEGER NOT NULL, at INTEGER NOT NULL)",
				);
				db.run("CREATE INDEX IF NOT EXISTS client_spend_client_at ON client_spend (client, at)");
				db.run("CREATE INDEX IF NOT EXISTS client_spend_at ON client_spend (at)");
			});
			return db;
		});
	}

	/**
	 * Record `nanos` spent by `client` at `at`. A request that settles after
	 * `close` (one in flight at shutdown) still counts, through its own connection.
	 */
	record(client: string, nanos: number, at: number): void {
		const db = this.open() ?? this.#connect();
		try {
			db.transaction(() => {
				db.query("INSERT INTO client_spend (client, nanos, at) VALUES (?, ?, ?)").run(client, nanos, at);
				db.query("DELETE FROM client_spend WHERE at <= ?").run(at - MAX_BUDGET_WINDOW_MS);
			})();
		} finally {
			if (db !== this.#db) db.close();
		}
	}

	/** Nanodollars `client` spent after `since`. */
	spent(client: string, since: number): number {
		const row = this.open()
			?.query<{ nanos: number | null }, [string, number]>(
				"SELECT SUM(nanos) AS nanos FROM client_spend WHERE client = ? AND at > ?",
			)
			.get(client, since);
		return row?.nanos ?? 0;
	}

	/** `client`'s spend after `since`, oldest first. */
	since(client: string, since: number): Array<{ nanos: number; at: number }> {
		return (
			this.open()
				?.query<{ nanos: number; at: number }, [string, number]>(
					"SELECT nanos, at FROM client_spend WHERE client = ? AND at > ? ORDER BY at",
				)
				.all(client, since) ?? []
		);
	}

	close(): void {
		this.#closed = true;
		this.#db?.close();
		this.#db = undefined;
	}
}
