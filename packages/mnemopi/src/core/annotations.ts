import type { Database } from "bun:sqlite";

import { dbPath } from "../config";
import { closeQuietly, openDatabase, transaction } from "../db";

const ENTITY_STOP_WORD_VALUES = [
	"assistant",
	"user",
	"skill",
	"review",
	"target",
	"class",
	"level",
	"signals",
	"phase",
	"api",
	"pi",
	"summary",
	"added",
	"active",
	"be",
	"not",
	"whether",
	"all",
	"no",
	"replying",
	"ai",
	"memory",
	"mnemopi",
	"conversation",
	"fact",
	"false",
	"true",
	"none",
	"null",
	"signal",
	"hermes",
	"agent",
	"model",
	"system",
	"note",
	"task",
	"project",
	"result",
	"output",
	"input",
	"data",
	"step",
	"process",
	"point",
	"way",
	"thing",
	"time",
	"work",
] as const;

const ANNOTATION_KIND_VALUES = ["mentions", "fact", "occurred_on", "has_source"] as const;

export type AnnotationKind = (typeof ANNOTATION_KIND_VALUES)[number] | (string & {});

export const ENTITY_STOP_WORDS: ReadonlySet<string> = new Set(ENTITY_STOP_WORD_VALUES);
export const ANNOTATION_KINDS: ReadonlySet<string> = new Set(ANNOTATION_KIND_VALUES);

export interface AnnotationRow {
	readonly id: number;
	readonly memory_id: string;
	readonly kind: string;
	readonly value: string;
	readonly source: string | null;
	readonly confidence: number | null;
	readonly created_at: string | null;
}

export interface AnnotationStoreOptions {
	readonly dbPath?: string;
	readonly db_path?: string;
	readonly db?: Database;
	readonly conn?: Database;
}

type SqlValue = string | number | bigint | null;

function normalizeRow(row: AnnotationRow): AnnotationRow {
	return {
		id: Number(row.id),
		memory_id: row.memory_id,
		kind: row.kind,
		value: row.value,
		source: row.source,
		confidence: row.confidence === null ? null : Number(row.confidence),
		created_at: row.created_at,
	};
}

function isNoisyMention(value: string): boolean {
	const words = value.split(/\s+/).filter(Boolean);
	if (words.length === 0) return false;
	for (const word of words) {
		if (ENTITY_STOP_WORDS.has(word.toLowerCase())) return true;
	}
	return false;
}

export function filterCleanMentions<T extends { readonly value?: string | null }>(rows: readonly T[]): T[] {
	return rows.filter(row => !isNoisyMention(row.value ?? ""));
}
export function initAnnotationsWithConn(db: Database): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS annotations (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			memory_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			value TEXT NOT NULL,
			source TEXT,
			confidence REAL DEFAULT 1.0,
			created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
		)
	`);
	db.exec("CREATE INDEX IF NOT EXISTS idx_annot_memory_kind ON annotations(memory_id, kind)");
	db.exec("CREATE INDEX IF NOT EXISTS idx_annot_kind_value ON annotations(kind, value)");
	db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_annot_unique ON annotations(memory_id, kind, value)");
}
export class AnnotationStore {
	readonly dbPath: string;
	readonly db: Database;
	readonly conn: Database;
	private readonly ownsConnection: boolean;

	constructor(options: AnnotationStoreOptions | string = {}) {
		if (typeof options === "string") {
			this.dbPath = options;
			this.db = openDatabase(options);
			this.ownsConnection = true;
		} else {
			const shared = options.conn ?? options.db;
			this.dbPath = options.dbPath ?? options.db_path ?? dbPath();
			this.db = shared ?? openDatabase(this.dbPath);
			this.ownsConnection = shared === undefined;
		}
		this.conn = this.db;
		initAnnotationsWithConn(this.db);
	}

	close(): void {
		if (this.ownsConnection) closeQuietly(this.db);
	}

	add(memoryId: string, kind: string, value: string, source = "", confidence = 1.0): number {
		const result = this.db.run(
			"INSERT OR IGNORE INTO annotations (memory_id, kind, value, source, confidence) VALUES (?, ?, ?, ?, ?)",
			[memoryId, kind, value, source, confidence],
		);
		return Number(result.lastInsertRowid);
	}

	addMany(
		memoryId: string,
		kind: string,
		values: readonly string[] | null | undefined,
		source = "",
		confidence = 1.0,
	): number {
		if (!values || values.length === 0) return 0;
		const rows = values.filter(value => value.length > 0 && value.trim().length > 0);
		if (rows.length === 0) return 0;
		using insert = this.db.prepare(
			"INSERT OR IGNORE INTO annotations (memory_id, kind, value, source, confidence) VALUES (?, ?, ?, ?, ?)",
		);
		transaction(this.db, () => {
			for (const value of rows) insert.run(memoryId, kind, value, source, confidence);
		});
		return rows.length;
	}
	queryByMemory(memoryId: string, kind?: string | null): AnnotationRow[] {
		const sql =
			kind === null || kind === undefined
				? "SELECT * FROM annotations WHERE memory_id = ? ORDER BY created_at ASC, id ASC"
				: "SELECT * FROM annotations WHERE memory_id = ? AND kind = ? ORDER BY created_at ASC, id ASC";
		using statement = this.db.prepare(sql);
		const rows = kind === null || kind === undefined ? statement.all(memoryId) : statement.all(memoryId, kind);
		return (rows as AnnotationRow[]).map(normalizeRow);
	}
	queryByKind(
		kind: string,
		options: {
			readonly value?: string | null;
			readonly memory_id?: string | null;
			readonly memoryId?: string | null;
			readonly filter_noise?: boolean;
			readonly filterNoise?: boolean;
		} = {},
	): AnnotationRow[] {
		const conditions = ["kind = ?"];
		const params: SqlValue[] = [kind];
		if (options.value !== null && options.value !== undefined) {
			conditions.push("value = ?");
			params.push(options.value);
		}
		const memoryId = options.memory_id ?? options.memoryId;
		if (memoryId !== null && memoryId !== undefined) {
			conditions.push("memory_id = ?");
			params.push(memoryId);
		}
		using statement = this.db.prepare(
			`SELECT * FROM annotations WHERE ${conditions.join(" AND ")} ORDER BY created_at ASC, id ASC`,
		);
		const rows = statement.all(...params) as AnnotationRow[];
		const normalized = rows.map(normalizeRow);
		const filterNoise = options.filter_noise ?? options.filterNoise ?? true;
		return filterNoise && kind === "mentions" ? filterCleanMentions(normalized) : normalized;
	}
	getDistinctValues(kind: string): string[] {
		using statement = this.db.prepare("SELECT DISTINCT value FROM annotations WHERE kind = ? ORDER BY value");
		const rows = statement.all(kind) as { value: string }[];
		return rows.map(row => row.value);
	}
}
