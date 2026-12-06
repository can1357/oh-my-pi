import { Snowflake } from "@oh-my-pi/pi-utils";
import { type CompactionEntry, CURRENT_SESSION_VERSION, type FileEntry, type SessionHeader } from "./session-entries";

/** Generate a unique short ID (8 hex chars, collision-checked) */
export function generateId(byId: { has(id: string): boolean }): string {
	for (let i = 0; i < 100; i++) {
		const id = crypto.randomUUID().slice(-8);
		if (!byId.has(id)) return id;
	}
	return Snowflake.next(); // fallback to full snowflake id
}

/** A compaction as a v1 file holds it: the entry it keeps from is named by file index. */
type V1Compaction = Omit<CompactionEntry, "firstKeptEntryId"> & {
	firstKeptEntryId?: string;
	firstKeptEntryIndex?: number;
};

/** v2 → v3 for one entry: rename the hookMessage role to custom. Mutates in place. */
function migrateEntryV2ToV3(entry: FileEntry): void {
	if (entry.type === "session") {
		entry.version = 3;
		return;
	}

	if (entry.type === "message") {
		const msg = entry.message as { role?: string };
		if (msg.role === "hookMessage") {
			(entry.message as { role: string }).role = "custom";
		}
	}
}

/** True for a non-header entry without an id: a session whose entries all look like this predates ids. */
export function lacksEntryId(entry: FileEntry): boolean {
	return entry.type !== "session" && (typeof entry.id !== "string" || entry.id.length === 0);
}

/**
 * Whether the entry ids of a session under `header` decide its v1 → v2
 * migration: a version below 2 (or none) always takes it; any other version,
 * even one that is not a number, takes it only when the session is
 * "unindexed" (see {@link EntryIdPresence}).
 */
export function entryIdsDecideMigration(header: SessionHeader | undefined): boolean {
	return !((header?.version ?? 1) < 2);
}

/**
 * Whether a transcript's body entries carry ids. It is "unindexed" when it
 * has non-header entries and none of them has an id, so it may predate ids
 * altogether (see {@link migrateToCurrentVersion}).
 */
export class EntryIdPresence {
	#sawEntry = false;
	#sawId = false;

	/** Observe `entry`; true when a non-header entry has an id, settling the verdict as indexed. */
	add(entry: FileEntry): boolean {
		if (entry.type === "session") return false;
		this.#sawEntry = true;
		if (lacksEntryId(entry)) return false;
		this.#sawId = true;
		return true;
	}

	/** Whether the entries observed so far form a non-empty body without ids. */
	get unindexed(): boolean {
		return this.#sawEntry && !this.#sawId;
	}
}

/**
 * The migrations a session needs, applied one entry at a time in file order:
 * a streamed load migrates each entry as it arrives, and
 * {@link migrateToCurrentVersion} migrates a whole file's entries the same
 * way. `header` is the file's first header, if it has one; `unindexed` is
 * whether the file has non-header entries and none of them has an id (see
 * {@link lacksEntryId}); a current-version file needs it to decide.
 */
export class SessionEntryMigration {
	readonly #header: SessionHeader | undefined;
	readonly #v1ToV2: boolean;
	readonly #v2ToV3: boolean;
	readonly #ids = new Set<string>();
	#prevId: string | null = null;
	/** The id each entry seen so far was given, `null` for a header, by file index. */
	readonly #seenIds: (string | null)[] = [];
	/** Compactions waiting for a later record's original id, keyed by its file index. */
	#pendingKeptEntries?: Map<number, V1Compaction[]>;

	constructor(header: SessionHeader | undefined, unindexed: boolean) {
		this.#header = header;
		const version = header?.version ?? 1;
		this.#v1ToV2 = !entryIdsDecideMigration(header) || unindexed;
		this.#v2ToV3 = version < 3;
		this.needed = !(version >= CURRENT_SESSION_VERSION && !unindexed);
	}

	/** Assign one v1 entry its id and parent, and resolve compaction indexes in file order. */
	#migrateV1ToV2(entry: FileEntry): void {
		const position = this.#seenIds.length;
		const byTarget = this.#pendingKeptEntries;
		if (byTarget) {
			const pending = byTarget.get(position);
			if (pending && entry.type !== "session") {
				for (const compaction of pending) compaction.firstKeptEntryId = entry.id;
			}
			byTarget.delete(position);
		}
		if (entry.type === "session") {
			entry.version = 2;
			this.#seenIds.push(null);
			return;
		}

		entry.id = generateId(this.#ids);
		this.#ids.add(entry.id);
		entry.parentId = this.#prevId;
		this.#prevId = entry.id;

		if (entry.type === "compaction") {
			const compaction = entry as V1Compaction;
			const index = compaction.firstKeptEntryIndex;
			if (typeof index === "number") {
				if (index === position) {
					// The compaction itself already holds its new id.
					compaction.firstKeptEntryId = entry.id;
				} else if (index > position && Number.isInteger(index)) {
					// A later non-header record supplies its original id when it arrives.
					const targets = (this.#pendingKeptEntries ??= new Map());
					const waiting = targets.get(index);
					if (waiting) waiting.push(compaction);
					else targets.set(index, [compaction]);
				} else {
					// Earlier entries have new ids; headers and invalid indexes leave the anchor alone.
					const id = this.#seenIds[index];
					if (id !== undefined && id !== null) compaction.firstKeptEntryId = id;
				}
				delete compaction.firstKeptEntryIndex;
			}
		}
		this.#seenIds.push(entry.id);
	}

	/** Whether this session needs any migration; {@link migrate} is a no-op otherwise. */
	readonly needed: boolean;

	/** Migrate the next entry in file order, the header first. */
	migrate(entry: FileEntry): void {
		if (!this.needed) return;
		if (this.#v1ToV2) this.#migrateV1ToV2(entry);
		if (this.#v2ToV3) migrateEntryV2ToV3(entry);
		// Only the file's first header: v1 → v2 leaves any later one at version 2.
		else if (entry === this.#header) entry.version = CURRENT_SESSION_VERSION;
	}
}

/**
 * Run all necessary migrations to bring entries to current version.
 * Mutates entries in place. Returns true if any migration was applied.
 */
export function migrateToCurrentVersion(entries: FileEntry[]): boolean {
	const header = entries.find(e => e.type === "session") as SessionHeader | undefined;
	const entryIds = new EntryIdPresence();
	for (const entry of entries) {
		if (entryIds.add(entry)) break;
	}
	const migration = new SessionEntryMigration(header, entryIds.unindexed);
	if (!migration.needed) return false;
	for (const entry of entries) migration.migrate(entry);
	return true;
}

/** Exported for testing */
export function migrateSessionEntries(entries: FileEntry[]): void {
	migrateToCurrentVersion(entries);
}
