import type { Database } from "bun:sqlite";
import { closeQuietly, type DatabasePath, openDatabase, transaction } from "../db";

export interface Gist {
	readonly id: string;
	readonly text: string;
	readonly timestamp: string;
	readonly participants: readonly string[];
	readonly location: string | null;
	readonly emotion: string | null;
	readonly timeScope: string | null;
}

export interface Fact {
	readonly id: string;
	readonly subject: string;
	readonly predicate: string;
	readonly object: string;
	readonly timestamp: string;
	readonly confidence: number;
	readonly temporalQualifier?: string | null;
	/** Memory the fact was extracted from (`facts.source_msg_id`), when stored. */
	readonly memoryId?: string | null;
}

export interface GraphEdge {
	readonly source: string;
	readonly target: string;
	readonly edgeType: string;
	readonly weight: number;
	readonly timestamp: string;
}

export interface RelatedMemory {
	readonly memoryId: string;
	readonly edgeType: string;
	readonly weight: number;
	readonly depth: number;
}

export interface GraphStats {
	readonly gists: number;
	readonly facts: number;
	readonly edges: number;
	readonly totalNodes: number;
}

export interface IngestOptions {
	readonly sessionId?: string;
	readonly linkExisting?: boolean;
	readonly minLinkScore?: number;
	readonly extractEntities?: boolean;
}

export interface IngestResult {
	readonly memoryId: string;
	readonly gist: Gist;
	readonly facts: readonly Fact[];
	readonly edges: readonly GraphEdge[];
}

export interface EpisodicGraphOptions {
	readonly db?: Database;
	readonly dbPath?: DatabasePath;
}

interface CountRow {
	readonly count: number;
}

interface GistRow {
	readonly id: string;
	readonly text: string;
	readonly timestamp: string | null;
	readonly participants_json: string | null;
	readonly location: string | null;
	readonly emotion: string | null;
	readonly time_scope: string | null;
	readonly memory_id: string | null;
}

interface FactRow {
	readonly fact_id: string;
	readonly session_id: string | null;
	readonly subject: string;
	readonly predicate: string;
	readonly object: string;
	readonly timestamp: string | null;
	readonly source_msg_id: string | null;
	readonly confidence: number | null;
}

interface EdgeRow {
	readonly source: string;
	readonly target: string;
	readonly edge_type: string;
	readonly weight: number;
	readonly timestamp: string | null;
}

interface LinkRow {
	readonly id: number;
	readonly target: string;
	readonly edge_type: string;
	readonly weight: number;
}

const EXTRACT_FACTS_MAX_CONTENT_LEN = 4096;
const MAX_FACTS_PER_MEMORY = 5;
const DEFAULT_LINK_THRESHOLD = 0.35;
/**
 * Links a memory keeps per link type (`related_to`, `references`, and `ctx` to another memory). Uncapped, each
 * memory linked to every similar one and the edge table grew quadratically with the bank (#22061).
 */
export const MAX_LINKS_PER_TYPE = 8;
/** Candidates each lookup (lexical, shared entity) contributes when a memory is linked. */
const LINK_CANDIDATE_LIMIT = 128;
/** Content tokens the lexical candidate lookup searches for. */
const LINK_QUERY_TOKENS = 64;
/** Edges {@link EpisodicGraph.findRelatedMemories} follows per node and hop, strongest first. */
const RELATED_EDGES_PER_NODE = 64;
/** `graph_meta` key holding the last source {@link EpisodicGraph.compactLinks} trimmed. */
const LINK_COMPACTION_CURSOR = "link_compaction_cursor";
/** `graph_meta` key set once {@link EpisodicGraph.compactLinks} has visited every source. */
const LINK_COMPACTION_DONE = "link_compaction_done";

/** SQL predicate: the row of table `alias` is neither superseded nor expired at the bound time. */
function liveSql(alias: string): string {
	return `${alias}.superseded_by IS NULL AND (${alias}.valid_until IS NULL OR ${alias}.valid_until > ?)`;
}

/** FTS5 query matching any of the first `limit` searchable `tokens`, each as a quoted phrase. */
function ftsAnyOf(tokens: Iterable<string>, limit: number): string {
	const phrases: string[] = [];
	for (const token of tokens) {
		// A token of only `-`/`_` is an empty phrase to FTS5's tokenizer, which rejects it.
		if (!/[\p{L}\p{N}]/u.test(token)) continue;
		phrases.push(`"${token}"`);
		if (phrases.length >= limit) break;
	}
	return phrases.join(" OR ");
}

/** Link order: strongest first, ties by target id so ingest and compaction keep the same links. */
function byLinkStrength(left: { weight: number; target: string }, right: { weight: number; target: string }): number {
	return right.weight - left.weight || (left.target < right.target ? -1 : left.target > right.target ? 1 : 0);
}

/** Clause connector that ends a fact object, so the next clause is never swallowed into it. */
const CLAUSE_BREAK = String.raw`(?:and|but|or|nor|yet|then|because|so|while|which|that|who|whom|whose|when|where|if|since|although|though|unless|until|whereas)\b`;
/** Optional leading article; must be a whole word, so `active` never loses its `a` and `an` never splits. */
const ARTICLE = String.raw`(?:(?:an?|the)\s+)?`;
/** Fact subject: from the first capitalized word up to the predicate. */
const SUBJECT = String.raw`\b([A-Z][a-zA-Z\s]+?)`;
/**
 * Start of another extractable clause (`Bob is …`, `Bob Jones is …`, `the runtime has …`). Catches clauses
 * joined by a connector missing from {@link CLAUSE_BREAK}, so their whole subject is left for the next match.
 */
const NEXT_CLAUSE = String.raw`${ARTICLE}(?:[A-Z][a-zA-Z\d]*[ \t]+)*[a-zA-Z\d]+\s+(?:is|has|uses?|using|used|works?)\b`;

/**
 * Captures a whole phrase of `word`s up to punctuation, a line break, a clause connector, or the
 * subject of another clause. Connectors may start an object (for example, `that permission`) but
 * terminate it after the first token.
 * Each word must end on a token boundary; a phrase whose first word does not yields no match.
 */
function phrase(word: string): string {
	const token = String.raw`${word}(?:['-]${word})*\b`;
	return String.raw`(${token}(?:[ \t]+(?!${CLAUSE_BREAK}|${NEXT_CLAUSE})${token})*)`;
}

const IS_FACT = new RegExp(String.raw`${SUBJECT}\s+is\s+${ARTICLE}${phrase("[a-zA-Z]+")}`, "g");
const HAS_FACT = new RegExp(String.raw`${SUBJECT}\s+has\s+${ARTICLE}${phrase(String.raw`[a-zA-Z\d]+`)}`, "g");
const USES_FACT = new RegExp(String.raw`${SUBJECT}\s+(?:uses?|using|used)\s+${ARTICLE}${phrase("[a-zA-Z]+")}`, "g");
const WORKS_AT_FACT = new RegExp(
	String.raw`${SUBJECT}\s+works?\s+(?:at|for|with)\s+([A-Z][a-zA-Z]*(?:[ \t]+[A-Z][a-zA-Z]*)*)\b`,
	"g",
);

function nowIso(): string {
	return new Date().toISOString();
}

function unique(values: Iterable<string>, limit = Number.MAX_SAFE_INTEGER): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of values) {
		const value = raw.trim();
		if (value.length === 0) continue;
		const key = value.toLocaleLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(value);
		if (out.length >= limit) break;
	}
	return out;
}

/** A capitalized word or two-word name in any cased script; see {@link extractProperNouns}. */
const PROPER_NOUN = /(?<![\p{L}\p{N}_])(\p{Lu}\p{Ll}+(?:\s+\p{Lu}\p{Ll}+)?)(?![\p{L}\p{N}_])/gu;
/**
 * Markers that may come before a sentence opener on its line: whitespace (never a line break), markdown and
 * list markers, `1.` or `1)`, and a `[role: …]` tag. Anchored, so it reads only the run at the line start.
 */
const SENTENCE_MARKERS = /^(?:[^\S\n]|[#>*+_-]|\d+[.)]|\[[^\]\n]*\])*/;
/** Sentence ends: the last non-space character before a sentence opener, closing marks aside. */
const SENTENCE_END = ".!?:;…";
/** Closing quotes and brackets that may follow a sentence end, as in `(Done.)`. */
const CLOSING_MARKS = "\"'”’)]}»";

/** Where the sentence markers that start the line at `lineStart` end. */
function markerRunEnd(text: string, lineStart: number): number {
	return lineStart + (SENTENCE_MARKERS.exec(text.slice(lineStart))?.[0].length ?? 0);
}

/**
 * Whether the match at `index` opens a sentence on its line. Only markers come before it exactly when it starts
 * where the marker run ends: a capital letter is no marker unless it sits inside a `[…]` tag, and a match
 * inside a tag is before the run's end. `markerEnd` is read once per line, so the cost stays linear.
 * Elsewhere it opens one after a sentence end, looking past any closing quotes or brackets.
 */
function opensSentence(text: string, lineStart: number, markerEnd: number, index: number): boolean {
	if (index === markerEnd) return true;
	const before = text.slice(lineStart, index).trimEnd();
	let end = before.length - 1;
	while (end >= 0 && CLOSING_MARKS.includes(before.charAt(end))) end--;
	return end >= 0 && SENTENCE_END.includes(before.charAt(end));
}

/**
 * Capitalized proper nouns of at most two words, in any cased script (Latin, Greek,
 * Cyrillic, Vietnamese, …), deduplicated case-insensitively. Gist participants are
 * stored with this extractor and the polyphonic graph voice looks gists up with it, so
 * a query entity matches a stored participant exactly (`findGistsByParticipant`).
 * Unicode property escapes and `\p{L}`-based lookaround boundaries replace `[A-Z][a-z]+`
 * and ASCII `\b`, which matched no non-English name (issues #7918, #16723).
 */
export function extractProperNouns(text: string): string[] {
	return unique(Array.from(text.matchAll(PROPER_NOUN), match => match[1] ?? ""));
}

function parseJsonStringArray(value: string | null): string[] {
	if (value === null || value === "") return [];
	try {
		const parsed: unknown = JSON.parse(value);
		if (!Array.isArray(parsed)) return [];
		const strings: string[] = [];
		for (const item of parsed) {
			if (typeof item === "string") strings.push(item);
		}
		return strings;
	} catch {
		return [];
	}
}

function rowToGist(row: GistRow): Gist {
	return {
		id: row.id,
		text: row.text,
		timestamp: row.timestamp ?? "",
		participants: parseJsonStringArray(row.participants_json),
		location: row.location,
		emotion: row.emotion,
		timeScope: row.time_scope,
	};
}

function rowToFact(row: FactRow): Fact {
	return {
		id: row.fact_id,
		subject: row.subject,
		predicate: row.predicate,
		object: row.object,
		timestamp: row.timestamp ?? "",
		confidence: row.confidence ?? 0.5,
		temporalQualifier: null,
		memoryId: row.source_msg_id,
	};
}

function edgeFromRow(row: EdgeRow): GraphEdge {
	return {
		source: row.source,
		target: row.target,
		edgeType: row.edge_type,
		weight: row.weight,
		timestamp: row.timestamp ?? "",
	};
}

function clampWeight(weight: number): number {
	if (!Number.isFinite(weight)) return 1;
	if (weight < 0) return 0;
	if (weight > 1) return 1;
	return weight;
}

function lowerSet(values: readonly (string | null)[]): Set<string> {
	const out = new Set<string>();
	for (const value of values) {
		if (value === null) continue;
		const normalized = value.trim().toLocaleLowerCase();
		if (normalized.length > 0) out.add(normalized);
	}
	return out;
}

const CONTENT_STOPWORDS = new Set([
	"the",
	"and",
	"for",
	"with",
	"that",
	"this",
	"from",
	"into",
	"onto",
	"about",
	"was",
	"were",
	"are",
	"is",
	"has",
	"have",
	"had",
	"she",
	"he",
	"they",
	"them",
	"their",
	"our",
	"new",
]);

function contentTokenSet(text: string): Set<string> {
	const out = new Set<string>();
	for (const match of text.toLocaleLowerCase().matchAll(/[\p{L}\p{N}_-]+/gu)) {
		const token = match[0] ?? "";
		if (token.length < 3 || CONTENT_STOPWORDS.has(token)) continue;
		out.add(token);
	}
	return out;
}

function jaccard(left: Set<string>, right: Set<string>): number {
	if (left.size === 0 || right.size === 0) return 0;
	let intersection = 0;
	for (const item of left) {
		if (right.has(item)) intersection++;
	}
	return intersection / (left.size + right.size - intersection);
}

function overlapScore(left: Set<string>, right: Set<string>): number {
	if (left.size === 0 || right.size === 0) return 0;
	let hits = 0;
	for (const item of left) {
		if (right.has(item)) hits++;
	}
	return hits / Math.max(left.size, right.size);
}

export class EpisodicGraph {
	readonly db: Database;
	readonly dbPath: DatabasePath;
	readonly ownsConnection: boolean;

	constructor(options: EpisodicGraphOptions = {}) {
		this.dbPath = options.dbPath ?? ":memory:";
		this.db = options.db ?? openDatabase(this.dbPath);
		this.ownsConnection = options.db === undefined;
		this.initTables();
	}

	private initTables(): void {
		this.db.run(`
			CREATE TABLE IF NOT EXISTS gists (
				id TEXT PRIMARY KEY,
				text TEXT NOT NULL,
				timestamp TEXT,
				participants_json TEXT,
				location TEXT,
				emotion TEXT,
				time_scope TEXT,
				memory_id TEXT,
				created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
			)
		`);
		this.db.run(`
			CREATE TABLE IF NOT EXISTS facts (
				fact_id TEXT PRIMARY KEY,
				session_id TEXT DEFAULT 'default',
				subject TEXT NOT NULL,
				predicate TEXT NOT NULL,
				object TEXT NOT NULL,
				timestamp TEXT,
				source_msg_id TEXT,
				confidence REAL DEFAULT 0.5,
				created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
			)
		`);
		this.db.run("CREATE INDEX IF NOT EXISTS idx_facts_subject ON facts(subject)");
		this.db.run("CREATE INDEX IF NOT EXISTS idx_facts_predicate ON facts(predicate)");
		this.db.run("CREATE INDEX IF NOT EXISTS idx_facts_object ON facts(object)");
		this.db.run("CREATE INDEX IF NOT EXISTS idx_facts_source_msg ON facts(source_msg_id)");
		this.db.run(`
			CREATE TABLE IF NOT EXISTS graph_edges (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				source TEXT NOT NULL,
				target TEXT NOT NULL,
				edge_type TEXT NOT NULL,
				weight REAL DEFAULT 1.0,
				timestamp TEXT,
				created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
				UNIQUE(source, target, edge_type)
			)
		`);
		this.db.run("CREATE INDEX IF NOT EXISTS idx_edges_source ON graph_edges(source)");
		this.db.run("CREATE INDEX IF NOT EXISTS idx_edges_target ON graph_edges(target)");
		// Every edge read filters by endpoint. Given an `edge_type` index, SQLite searched every edge of the type
		// and sorted them instead of using the endpoint indexes: one recall read the whole `ctx` table (#22061).
		this.db.run("DROP INDEX IF EXISTS idx_edges_type");
		this.db.run("CREATE TABLE IF NOT EXISTS graph_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
	}

	extractGist(content: string, memoryId: string): Gist {
		return {
			id: `gist_${memoryId}`,
			text: this.createSummary(content),
			timestamp: nowIso(),
			participants: this.extractParticipants(content),
			location: this.extractLocation(content),
			emotion: this.extractEmotion(content),
			timeScope: this.extractTemporalScope(content),
		};
	}
	extractFacts(content: string, memoryId: string): Fact[] {
		const bounded =
			content.length > EXTRACT_FACTS_MAX_CONTENT_LEN ? content.slice(0, EXTRACT_FACTS_MAX_CONTENT_LEN) : content;
		const facts: Fact[] = [];
		const pushFact = (subject: string, predicate: string, object: string, confidence: number): void => {
			const cleanSubject = subject.trim();
			const cleanObject = object.trim();
			if (cleanSubject.length <= 2 || cleanObject.length <= 2 || facts.length >= MAX_FACTS_PER_MEMORY) return;
			facts.push({
				id: `fact_${memoryId}_${facts.length}`,
				subject: cleanSubject,
				predicate,
				object: cleanObject,
				timestamp: nowIso(),
				confidence,
				temporalQualifier: null,
			});
		};

		for (const match of bounded.matchAll(IS_FACT)) pushFact(match[1] ?? "", "is", match[2] ?? "", 0.7);
		for (const match of bounded.matchAll(HAS_FACT)) pushFact(match[1] ?? "", "has", match[2] ?? "", 0.6);
		for (const match of bounded.matchAll(USES_FACT)) pushFact(match[1] ?? "", "uses", match[2] ?? "", 0.6);
		for (const match of bounded.matchAll(WORKS_AT_FACT)) pushFact(match[1] ?? "", "works_at", match[2] ?? "", 0.7);
		return facts;
	}
	storeGist(gist: Gist, memoryId: string): void {
		this.db.run(
			`INSERT OR REPLACE INTO gists
				(id, text, timestamp, participants_json, location, emotion, time_scope, memory_id)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				gist.id,
				gist.text,
				gist.timestamp,
				JSON.stringify(gist.participants),
				gist.location,
				gist.emotion,
				gist.timeScope,
				memoryId,
			],
		);
	}
	storeFact(fact: Fact, memoryId: string, sessionId = "default"): void {
		this.db.run(
			`INSERT OR REPLACE INTO facts
				(fact_id, session_id, subject, predicate, object, timestamp, source_msg_id, confidence)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			[fact.id, sessionId, fact.subject, fact.predicate, fact.object, fact.timestamp, memoryId, fact.confidence],
		);
	}
	getFact(id: string): Fact | null {
		const row = this.db.query("SELECT * FROM facts WHERE fact_id = ?").get(id) as FactRow | null;
		return row === null ? null : rowToFact(row);
	}
	addEdge(edge: GraphEdge): void {
		this.db.run(
			`INSERT INTO graph_edges (source, target, edge_type, weight, timestamp)
				VALUES (?, ?, ?, ?, ?)
				ON CONFLICT(source, target, edge_type) DO UPDATE SET
					weight = excluded.weight,
					timestamp = excluded.timestamp`,
			[edge.source, edge.target, edge.edgeType, clampWeight(edge.weight), edge.timestamp],
		);
	}
	findRelatedMemories(memoryId: string, depth = 2, edgeType = "", minWeight = 0): RelatedMemory[] {
		const results: RelatedMemory[] = [];
		let currentLevel = new Set([memoryId]);
		const seen = new Set([memoryId]);
		const maxDepth = Math.max(0, Math.trunc(depth));
		const threshold = clampWeight(minWeight);

		for (let hop = 1; hop <= maxDepth; hop++) {
			const nextLevel = new Set<string>();
			for (const mem of currentLevel) {
				const rows =
					edgeType.length > 0
						? (this.db
								.query(
									`SELECT source, target, edge_type, weight FROM graph_edges
								 WHERE (source = ? OR target = ?) AND edge_type = ? AND weight >= ?
								 ORDER BY weight DESC, id
								 LIMIT ?`,
								)
								.all(mem, mem, edgeType, threshold, RELATED_EDGES_PER_NODE) as EdgeRow[])
						: (this.db
								.query(
									`SELECT source, target, edge_type, weight FROM graph_edges
								 WHERE (source = ? OR target = ?) AND weight >= ?
								 ORDER BY weight DESC, id
								 LIMIT ?`,
								)
								.all(mem, mem, threshold, RELATED_EDGES_PER_NODE) as EdgeRow[]);
				for (const row of rows) {
					const neighbor = row.source === mem ? row.target : row.source;
					if (seen.has(neighbor)) continue;
					seen.add(neighbor);
					nextLevel.add(neighbor);
					results.push({
						memoryId: neighbor,
						edgeType: row.edge_type,
						weight: row.weight,
						depth: hop,
					});
				}
			}
			currentLevel = nextLevel;
		}
		return results;
	}
	/**
	 * Edges touching any of `nodeIds` in one query, strongest first, at most `limit` rows.
	 * Batched frontier expansion for bounded traversals; see {@link findRelatedMemories}
	 * for the per-node walk.
	 */
	findEdgesTouching(nodeIds: readonly string[], edgeType: string, minWeight: number, limit: number): GraphEdge[] {
		const max = Math.max(0, Math.trunc(limit));
		if (nodeIds.length === 0 || max === 0) return [];
		const placeholders = nodeIds.map(() => "?").join(", ");
		const rows = this.db
			.query(
				`SELECT source, target, edge_type, weight, timestamp FROM graph_edges
				 WHERE (source IN (${placeholders}) OR target IN (${placeholders})) AND edge_type = ? AND weight >= ?
				 ORDER BY weight DESC, id
				 LIMIT ?`,
			)
			.all(...nodeIds, ...nodeIds, edgeType, clampWeight(minWeight), max) as EdgeRow[];
		return rows.map(edgeFromRow);
	}
	findFactsBySubject(subject: string): Fact[] {
		const rows = this.db
			.query("SELECT * FROM facts WHERE subject = ? ORDER BY confidence DESC, timestamp DESC")
			.all(subject) as FactRow[];
		return rows.map(rowToFact);
	}
	findGistsByParticipant(participant: string): Gist[] {
		const rows = this.db
			.query(
				`SELECT * FROM gists
				 WHERE EXISTS (
					SELECT 1 FROM json_each(iif(json_valid(participants_json), participants_json, '[]'))
					WHERE value = ? COLLATE NOCASE
				 )
				 ORDER BY timestamp DESC`,
			)
			.all(participant) as GistRow[];
		return rows.map(rowToGist);
	}
	ingestMemory(content: string, memoryId: string, options: IngestOptions = {}): IngestResult {
		const sessionId = options.sessionId ?? "default";
		const linkExisting = options.linkExisting ?? true;
		const minLinkScore = options.minLinkScore ?? DEFAULT_LINK_THRESHOLD;
		const extractEntities = options.extractEntities ?? true;
		const gist = this.extractGist(content, memoryId);
		const facts = extractEntities ? this.extractFacts(content, memoryId) : [];
		// One transaction for every gist/fact/edge write: autocommitted, each
		// `addEdge` paid its own WAL commit (an fsync), so linking a memory
		// against a large bank blocked the caller's event loop for seconds (#14998).
		return transaction(this.db, () => {
			const edges: GraphEdge[] = [];
			const timestamp = nowIso();

			this.storeGist(gist, memoryId);
			const gistEdge = { source: memoryId, target: gist.id, edgeType: "ctx", weight: 1, timestamp };
			this.addEdge(gistEdge);
			edges.push(gistEdge);

			for (const fact of facts) {
				this.storeFact(fact, memoryId, sessionId);
				const edge = {
					source: gist.id,
					target: fact.id,
					edgeType: "rel",
					weight: fact.confidence,
					timestamp,
				};
				this.addEdge(edge);
				edges.push(edge);
			}

			if (linkExisting) {
				for (const edge of this.#selectLinks(memoryId, content, minLinkScore, timestamp)) {
					this.addEdge(edge);
					edges.push(edge);
				}
				// A re-ingested memory keeps its earlier links too; hold it to the cap across both.
				this.#trimLinks(memoryId);
			}

			return { memoryId, gist, facts, edges };
		});
	}
	getStats(): GraphStats {
		const gists = this.count("gists");
		const facts = this.count("facts");
		const edges = this.count("graph_edges");
		return { gists, facts, edges, totalNodes: gists + facts };
	}
	close(): void {
		if (this.ownsConnection) closeQuietly(this.db);
	}

	private count(table: "gists" | "facts" | "graph_edges"): number {
		const row = this.db.query(`SELECT COUNT(*) AS count FROM ${table}`).get() as CountRow;
		return row.count;
	}

	private extractParticipants(content: string): string[] {
		// `\p{L}` boundaries, not ASCII `\b`: with `i`, `\b` matched the trailing `i` of
		// words like Vietnamese `tôi` as the pronoun `I` (issue #16723).
		const pronouns = Array.from(
			content.matchAll(/(?<![\p{L}\p{N}_])(I|you|we|they|he|she|it|me|us|them|him|her)(?![\p{L}\p{N}_])/giu),
			match => match[1] ?? "",
		);
		// Sentence openers (`The`, `It`) are capitalized too, so text order alone lets them fill the cap
		// before a name used later. A name used mid-sentence anywhere goes first; text order holds in each group.
		// Matches come in ascending order, so each line's marker run is read once, when the line is reached:
		// searching back from every match would rescan a long line for each capitalized word.
		let lineStart = 0;
		let markerEnd = markerRunEnd(content, 0);
		let nextNewline = content.indexOf("\n");
		const names = Array.from(content.matchAll(PROPER_NOUN), match => {
			const index = match.index ?? 0;
			while (nextNewline !== -1 && nextNewline < index) {
				lineStart = nextNewline + 1;
				markerEnd = markerRunEnd(content, lineStart);
				nextNewline = content.indexOf("\n", lineStart);
			}
			const name = match[1] ?? "";
			return {
				name,
				key: name.toLocaleLowerCase(),
				midSentence: !opensSentence(content, lineStart, markerEnd, index),
			};
		});
		const midSentenceKeys = new Set(names.filter(n => n.midSentence).map(n => n.key));
		const ranked = [
			...names.filter(n => midSentenceKeys.has(n.key)),
			...names.filter(n => !midSentenceKeys.has(n.key)),
		].map(n => n.name);
		return unique([...ranked, ...pronouns], 5);
	}

	private extractTemporalScope(content: string): string | null {
		const patterns: readonly [RegExp, string][] = [
			[/\b(yesterday|today|tomorrow|now|soon|later|earlier)\b/i, "point_in_time"],
			[/\b(last\s+week|last\s+month|last\s+year|next\s+week)\b/i, "point_in_time"],
			[/\b(since|from|starting)\b.*\b(until|to|through|end)\b/i, "duration"],
			[/\b(between|from)\b.*\b(and|to)\b/i, "range"],
			[/\b\d{1,2}:\d{2}\s*(AM|PM|am|pm)?\b/, "point_in_time"],
			[/\b\d{4}-\d{2}-\d{2}\b/, "point_in_time"],
		];
		for (const [pattern, scope] of patterns) {
			if (pattern.test(content)) return scope;
		}
		return null;
	}

	private extractLocation(content: string): string | null {
		const properPlace =
			/\b(?:at|in|from)\s+([A-Z][a-zA-Z\s]+?)(?:\s+(?:yesterday|today|tomorrow|now|last|next|on|at)\b|$)/.exec(
				content,
			);
		if (properPlace?.[1] !== undefined) return properPlace[1].trim();
		const genericPlace = /\b(office|home|work|school|hospital|store|restaurant|building|room)\b/i.exec(content);
		return genericPlace?.[1] ?? null;
	}

	private extractEmotion(content: string): string | null {
		const lower = content.toLocaleLowerCase();
		if (
			["happy", "excited", "great", "awesome", "love", "enjoy", "glad", "pleased"].some(word => lower.includes(word))
		)
			return "positive";
		if (["sad", "angry", "frustrated", "upset", "hate", "disappointed", "worried"].some(word => lower.includes(word)))
			return "negative";
		if (["fine", "okay", "alright", "normal", "standard"].some(word => lower.includes(word))) return "neutral";
		return null;
	}

	private createSummary(content: string): string {
		const firstSentence = content.split(/[.!?]+/, 1)[0]?.trim() ?? "";
		if (firstSentence.length > 10) return firstSentence.slice(0, 100);
		return content.slice(0, 100).trim();
	}

	/**
	 * Applies the per-source link cap ({@link MAX_LINKS_PER_TYPE}) to edges written before ingest enforced it
	 * (#22061), resuming where the previous call stopped. Visits sources in key order, one transaction each,
	 * until `budgetMs` has elapsed, so a caller on a latency-sensitive path bounds its stall.
	 *
	 * @returns true once every source has been visited; later calls then return true at once.
	 */
	compactLinks(budgetMs: number): boolean {
		if (this.#meta(LINK_COMPACTION_DONE) !== null) return true;
		const deadline = performance.now() + budgetMs;
		let cursor = this.#meta(LINK_COMPACTION_CURSOR);
		for (;;) {
			const next = (
				cursor === null
					? this.db.query("SELECT source FROM graph_edges ORDER BY source LIMIT 1").get()
					: this.db.query("SELECT source FROM graph_edges WHERE source > ? ORDER BY source LIMIT 1").get(cursor)
			) as { source: string } | null;
			if (next === null) {
				this.#setMeta(LINK_COMPACTION_DONE, "1");
				return true;
			}
			const source = next.source;
			transaction(this.db, () => {
				this.#trimLinks(source);
				this.#setMeta(LINK_COMPACTION_CURSOR, source);
			});
			cursor = source;
			if (performance.now() >= deadline) return false;
		}
	}

	/**
	 * Link edges from `memoryId` to the memories most like it: the strongest {@link MAX_LINKS_PER_TYPE} each of
	 * `related_to` (lexical Jaccard ≥ `minLinkScore`), `references` (shared fact entities) and `ctx` (the lexical
	 * score, else the entity score, ≥ `minLinkScore`). Candidates come from bounded lexical and shared-entity
	 * lookups rather than a scan of the bank, so linking costs the same on a large bank as on a small one.
	 */
	#selectLinks(memoryId: string, content: string, minLinkScore: number, timestamp: string): GraphEdge[] {
		const sourceTokens = contentTokenSet(content);
		const sourceFacts = this.db
			.query("SELECT subject, object FROM facts WHERE source_msg_id = ?")
			.all(memoryId) as FactRow[];
		const candidates = this.#linkCandidates(memoryId, sourceTokens, sourceFacts, timestamp);
		if (candidates.size === 0) return [];
		const sourceEntities = lowerSet(sourceFacts.flatMap(row => [row.subject, row.object]));
		const targetEntities = this.#factEntities([...candidates.keys()]);
		const related: GraphEdge[] = [];
		const references: GraphEdge[] = [];
		const ctx: GraphEdge[] = [];
		const link = (target: string, edgeType: string, weight: number): GraphEdge => ({
			source: memoryId,
			target,
			edgeType,
			weight,
			timestamp,
		});
		for (const [target, targetContent] of candidates) {
			const lexical = Math.round(jaccard(sourceTokens, contentTokenSet(targetContent)) * 1000) / 1000;
			const entity = Math.round(overlapScore(sourceEntities, targetEntities.get(target) ?? new Set()) * 1000) / 1000;
			if (lexical >= minLinkScore) related.push(link(target, "related_to", lexical));
			if (entity > 0) references.push(link(target, "references", entity));
			const ctxWeight = lexical >= minLinkScore ? lexical : entity >= minLinkScore ? entity : null;
			if (ctxWeight !== null) ctx.push(link(target, "ctx", ctxWeight));
		}
		return [related, references, ctx].flatMap(links => links.sort(byLinkStrength).slice(0, MAX_LINKS_PER_TYPE));
	}

	/**
	 * Memories `memoryId` may link to, with the text linking scores. Lexical candidates are the best full-text
	 * matches for its tokens in a Beam store (the most recent gists in a graph-only store); entity candidates are
	 * memories whose facts name one of its fact subjects or objects. Each lookup is capped at
	 * {@link LINK_CANDIDATE_LIMIT}, and only memories live in some tier qualify.
	 */
	#linkCandidates(
		memoryId: string,
		tokens: ReadonlySet<string>,
		facts: readonly FactRow[],
		now: string,
	): Map<string, string> {
		const ids = new Set<string>();
		const beam = this.#isBeamStore();
		if (beam) {
			const match = ftsAnyOf(tokens, LINK_QUERY_TOKENS);
			if (match.length > 0) {
				const working = this.db
					.query(
						`SELECT f.id AS id FROM fts_working f
						 WHERE f.fts_working MATCH ? AND f.id != ?
						   AND EXISTS (SELECT 1 FROM working_memory w WHERE w.id = f.id AND ${liveSql("w")})
						 ORDER BY f.rank LIMIT ?`,
					)
					.all(match, memoryId, now, LINK_CANDIDATE_LIMIT) as { id: string }[];
				const episodic = this.db
					.query(
						`SELECT e.id AS id FROM fts_episodes f JOIN episodic_memory e ON e.rowid = f.rowid
						 WHERE f.fts_episodes MATCH ? AND e.id != ? AND ${liveSql("e")}
						 ORDER BY f.rank LIMIT ?`,
					)
					.all(match, memoryId, now, LINK_CANDIDATE_LIMIT) as { id: string }[];
				for (const row of working) ids.add(row.id);
				for (const row of episodic) ids.add(row.id);
			}
		} else {
			const recent = this.db
				.query(
					"SELECT memory_id FROM gists WHERE memory_id IS NOT NULL AND memory_id != ? ORDER BY rowid DESC LIMIT ?",
				)
				.all(memoryId, LINK_CANDIDATE_LIMIT) as { memory_id: string }[];
			for (const row of recent) ids.add(row.memory_id);
		}
		const entities = [...new Set(facts.flatMap(row => [row.subject, row.object]))];
		if (entities.length > 0) {
			const placeholders = entities.map(() => "?").join(", ");
			const sharing = this.db
				.query(
					`SELECT DISTINCT source_msg_id FROM facts
					 WHERE (subject IN (${placeholders}) OR object IN (${placeholders}))
					   AND source_msg_id IS NOT NULL AND source_msg_id != ?
					 LIMIT ?`,
				)
				.all(...entities, ...entities, memoryId, LINK_CANDIDATE_LIMIT) as { source_msg_id: string }[];
			for (const row of sharing) ids.add(row.source_msg_id);
		}
		const candidates = new Map<string, string>();
		for (const id of ids) {
			const text = beam ? this.#liveContent(id, now) : this.#gistText(id);
			if (text !== null) candidates.set(id, text);
		}
		return candidates;
	}

	/** A memory's live working row text, else its live episodic row text; `null` when neither tier holds it live. */
	#liveContent(memoryId: string, now: string): string | null {
		const working = this.db
			.query(`SELECT content FROM working_memory w WHERE w.id = ? AND ${liveSql("w")}`)
			.get(memoryId, now) as { content: string } | null;
		if (working !== null) return working.content;
		const episodic = this.db
			.query(`SELECT content FROM episodic_memory e WHERE e.id = ? AND ${liveSql("e")}`)
			.get(memoryId, now) as { content: string } | null;
		return episodic?.content ?? null;
	}

	#gistText(memoryId: string): string | null {
		const gist = this.db.query("SELECT text FROM gists WHERE memory_id = ?").get(memoryId) as {
			text: string;
		} | null;
		return gist?.text ?? null;
	}

	/** Lowercased fact subjects and objects of each memory in `memoryIds`, read in one query. */
	#factEntities(memoryIds: readonly string[]): Map<string, Set<string>> {
		const entities = new Map<string, Set<string>>();
		if (memoryIds.length === 0) return entities;
		const placeholders = memoryIds.map(() => "?").join(", ");
		const rows = this.db
			.query(`SELECT source_msg_id, subject, object FROM facts WHERE source_msg_id IN (${placeholders})`)
			.all(...memoryIds) as FactRow[];
		for (const row of rows) {
			if (row.source_msg_id === null) continue;
			let set = entities.get(row.source_msg_id);
			if (set === undefined) {
				set = new Set();
				entities.set(row.source_msg_id, set);
			}
			for (const value of lowerSet([row.subject, row.object])) set.add(value);
		}
		return entities;
	}

	/**
	 * Deletes `source`'s links past the strongest {@link MAX_LINKS_PER_TYPE} per link type. A memory's `ctx` edge
	 * to its own gist is structure, not a link, and always stays.
	 */
	#trimLinks(source: string): void {
		const rows = this.db
			.query(
				"SELECT id, target, edge_type, weight FROM graph_edges WHERE source = ? AND edge_type IN ('related_to', 'references', 'ctx')",
			)
			.all(source) as LinkRow[];
		if (rows.length <= MAX_LINKS_PER_TYPE) return;
		const byType = new Map<string, LinkRow[]>();
		for (const row of rows) {
			if (row.edge_type === "ctx" && row.target.startsWith("gist_")) continue;
			const links = byType.get(row.edge_type);
			if (links === undefined) byType.set(row.edge_type, [row]);
			else links.push(row);
		}
		const remove = this.db.query("DELETE FROM graph_edges WHERE id = ?");
		for (const links of byType.values()) {
			if (links.length <= MAX_LINKS_PER_TYPE) continue;
			for (const row of links.sort(byLinkStrength).slice(MAX_LINKS_PER_TYPE)) remove.run(row.id);
		}
	}

	/** Whether this graph shares its database with a Beam store, whose memory tables and FTS mirrors it reads. */
	#isBeamStore(): boolean {
		const row = this.db
			.query(
				"SELECT COUNT(*) AS count FROM sqlite_master WHERE name IN ('working_memory', 'episodic_memory', 'fts_working', 'fts_episodes')",
			)
			.get() as CountRow;
		return row.count === 4;
	}

	#meta(key: string): string | null {
		const row = this.db.query("SELECT value FROM graph_meta WHERE key = ?").get(key) as { value: string } | null;
		return row?.value ?? null;
	}

	#setMeta(key: string, value: string): void {
		this.db.run(
			"INSERT INTO graph_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			[key, value],
		);
	}
}
