import type { SQLQueryBindings } from "bun:sqlite";
import { logger } from "@oh-my-pi/pi-utils";
import { polyphonicRecallEnabled } from "../../config";
import { generateId, stableMemoryId } from "../../util/ids";
import { aaakEncode } from "../aaak";
import { REGEX_EXTRACTION_MAX_INPUT_CHARS } from "../entities";
import { EpisodicGraph } from "../episodic-graph";
import { type ExtractedFactCategories, heuristicExtractFacts } from "../extraction";
import { chunkMemoriesByBudget, summarizeMemories } from "../local-llm";
import { clipHead } from "../text-window";
import { clampVeracity, VERACITY_WEIGHTS, type Veracity, VeracityConsolidator } from "../veracity-consolidation";
import { authorFilter, scheduleEmbedding } from "./helpers";
import type { BeamMemoryState, BeamStats, JsonValue, MemoriaRetrieveResult, Metadata, SleepResult } from "./types";

type Row = Record<string, unknown>;

type FactCounts = {
	metric: number;
	date: number;
	version: number;
	entity: number;
	sequence: number;
	timeline: number;
	negation: number;
	decision: number;
};

type ConsolidateOptions = {
	metadata?: Metadata | null;
	validUntil?: string | null;
	scope?: string;
	veracity?: string | null;
};

const CONTAMINATED_VERACITY: Record<string, true> = {
	inferred: true,
	tool: true,
	imported: true,
	unknown: true,
	false: true,
};

const EPISODIC_VERACITY_WEIGHT = {
	true: 1.0,
	stated: 1.0,
	unknown: 0.8,
	inferred: 0.7,
	imported: 0.6,
	tool: 0.5,
	false: 0.0,
} as const;

type EpisodicVeracity = keyof typeof EPISODIC_VERACITY_WEIGHT;

function envInt(name: string, defaultValue: number): number {
	const parsed = Number.parseInt(process.env[name] ?? "", 10);
	return Number.isFinite(parsed) ? parsed : defaultValue;
}

const SLEEP_BATCH_SIZE = envInt("MNEMOPI_SLEEP_BATCH", 5000);
const TIER2_DAYS = envInt("MNEMOPI_TIER2_DAYS", 30);
const TIER3_DAYS = envInt("MNEMOPI_TIER3_DAYS", 180);
const DEGRADE_BATCH_SIZE = envInt("MNEMOPI_DEGRADE_BATCH", 100);
const TIER3_MAX_CHARS = envInt("MNEMOPI_TIER3_MAX_CHARS", 300);
const DEFAULT_MAX_EPISODE_CHARS = 100_000;
const SLEEP_SUMMARY_SEPARATOR = " | ";
const SLEEP_TRUNCATION_MARKER = "\n[... sleep_consolidation episode truncated by maxEpisodeChars ...]";
const PATTERN_FACT_EXTRACTION_MAX_INPUT_CHARS = REGEX_EXTRACTION_MAX_INPUT_CHARS;
/** Dotted number that may name a version: `v1.2`, `1.2.3`, `1.2.3-beta.1`, or a bare `1.2`. */
const VERSION_CANDIDATE = /\b(v?\d+\.\d+(?:\.\d+)?(?:[-+][A-Za-z0-9.]+)?)\b/g;
/**
 * Keyword immediately before a bare `x.y` marking it as a version rather than a decimal or price.
 * Opening prose/Markdown delimiters may sit between them: `version (2.4)`, ``version `2.4` ``, `version **2.4**`.
 */
const VERSION_CUE_BEFORE =
	/\b(?:versions?|ver|releases?|released|upgraded?|downgraded?|bumped?)(?:\s+(?:is|was|to|from|of|at|on))?[\s:=#([`"'*_]*$/i;

/**
 * Whether a {@link VERSION_CANDIDATE} match at `index` is a version mention.
 *
 * A bare `x.y` is indistinguishable from a decimal (`12.50`, `3.9949820000000003`), so it only
 * counts behind a version keyword. `v`-prefixed and full `x.y.z` forms count on their own unless
 * they are a slice of a longer dotted run such as an IP address.
 */
function isVersionMention(text: string, value: string, index: number): boolean {
	const end = index + value.length;
	if (text[index - 1] === "." || /^\.\d/.test(text.slice(end, end + 2))) return false;
	if (value.startsWith("v") || /^\d+\.\d+\.\d+/.test(value)) return true;
	return VERSION_CUE_BEFORE.test(text.slice(Math.max(0, index - 40), index));
}

type SleepSummary = {
	summary: string;
	originalChars: number;
	truncated: boolean;
	maxChars: number;
	encodedItems: number;
};
type SleepMethod = "llm" | "aaak" | "verbatim" | "mixed";
type SleepSummaryResult = SleepSummary & {
	llmUsed: boolean;
	method: SleepMethod;
};
type SleepChunk = {
	items: Row[];
	originalChars: number;
};

function normalizedMaxEpisodeChars(beam: BeamMemoryState): number {
	const configured = Math.trunc(beam.config?.maxEpisodeChars ?? DEFAULT_MAX_EPISODE_CHARS);
	return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_MAX_EPISODE_CHARS;
}

function markTruncated(content: string, maxChars: number): string {
	if (maxChars <= SLEEP_TRUNCATION_MARKER.length) return clipHead(content, maxChars);
	return clipHead(content, maxChars - SLEEP_TRUNCATION_MARKER.length) + SLEEP_TRUNCATION_MARKER;
}

function splitSleepItems(beam: BeamMemoryState, source: string, items: readonly Row[]): SleepChunk[] {
	const maxChars = normalizedMaxEpisodeChars(beam);
	const prefixChars = `[${source}] `.length;
	const joinedLimit = Math.max(0, maxChars - prefixChars);
	const chunks: SleepChunk[] = [];
	let current: Row[] = [];
	let currentChars = 0;

	for (const item of items) {
		const contentChars = (rowValue(item, "content") ?? "").length;
		const separatorChars = current.length === 0 ? 0 : SLEEP_SUMMARY_SEPARATOR.length;
		if (current.length > 0 && currentChars + separatorChars + contentChars > joinedLimit) {
			chunks.push({ items: current, originalChars: currentChars });
			current = [];
			currentChars = 0;
		}
		current.push(item);
		currentChars += (current.length === 1 ? 0 : SLEEP_SUMMARY_SEPARATOR.length) + contentChars;
	}
	if (current.length > 0) chunks.push({ items: current, originalChars: currentChars });
	return chunks;
}

function buildSleepSummary(beam: BeamMemoryState, source: string, chunk: SleepChunk): SleepSummary {
	const maxChars = normalizedMaxEpisodeChars(beam);
	const prefix = `[${source}] `;
	let encodedItems = 0;
	const joined = chunk.items
		.map(item => {
			const content = rowValue(item, "content") ?? "";
			// AAAK rewrites punctuation and prose; only explicitly typed fact lines opt in.
			if (item.memory_type !== "fact" || /[\r\n\u2028\u2029]/.test(content)) return content;
			encodedItems++;
			return aaakEncode(content);
		})
		.join(SLEEP_SUMMARY_SEPARATOR);
	const uncapped = `${prefix}${joined}`;
	const truncated = uncapped.length > maxChars;
	return {
		summary: truncated ? markTruncated(uncapped, maxChars) : uncapped,
		originalChars: chunk.originalChars,
		truncated,
		maxChars,
		encodedItems,
	};
}

function deterministicSleepSummary(beam: BeamMemoryState, source: string, chunk: SleepChunk): SleepSummaryResult {
	const summary = buildSleepSummary(beam, source, chunk);
	const method: SleepMethod =
		summary.encodedItems === 0 ? "verbatim" : summary.encodedItems === chunk.items.length ? "aaak" : "mixed";
	return { ...summary, llmUsed: false, method };
}

async function buildLlmSleepSummary(
	beam: BeamMemoryState,
	source: string,
	chunk: SleepChunk,
): Promise<SleepSummaryResult> {
	const maxChars = normalizedMaxEpisodeChars(beam);
	const memories = chunk.items.map(item => rowValue(item, "content") ?? "").filter(Boolean);
	// summarizeMemories drops any memory larger than the prompt budget, and the chunk's rows are
	// still claimed. Take the LLM path only when every memory fits; otherwise summarize deterministically.
	let llmSummary: string | null = null;
	if (memories.length > 0 && chunkMemoriesByBudget(memories, source).flat().length === memories.length) {
		try {
			llmSummary = (await summarizeMemories(memories, source, { requireAll: true }))?.trim() ?? null;
		} catch {
			llmSummary = null;
		}
	}
	if (llmSummary) {
		const truncated = llmSummary.length > maxChars;
		return {
			summary: truncated ? markTruncated(llmSummary, maxChars) : llmSummary,
			originalChars: chunk.originalChars,
			truncated,
			maxChars,
			encodedItems: 0,
			llmUsed: true,
			method: "llm",
		};
	}
	return deterministicSleepSummary(beam, source, chunk);
}

function isoNow(): string {
	return new Date().toISOString();
}

function cutoffIso(amount: number, unitMs: number): string {
	return new Date(Date.now() - amount * unitMs).toISOString();
}

function json(metadata: Metadata | null | undefined): string {
	return JSON.stringify(metadata ?? {});
}

function rowValue(row: Row, key: string): string | null {
	const value = row[key];
	return value == null ? null : String(value);
}

function isEpisodicVeracity(value: string): value is EpisodicVeracity {
	return Object.hasOwn(EPISODIC_VERACITY_WEIGHT, value);
}

function clampEpisodicVeracity(raw: unknown): EpisodicVeracity {
	if (raw === null || raw === undefined) return "unknown";
	const norm = String(raw).trim().toLowerCase();
	if (norm === "") return "unknown";
	if (isEpisodicVeracity(norm)) return norm;
	const clamped = clampVeracity(raw, "consolidateToEpisodic.veracity");
	return isEpisodicVeracity(clamped) ? clamped : "unknown";
}

function aggregateEpisodicVeracity(sourceVeracities: readonly string[]): EpisodicVeracity {
	let winner: EpisodicVeracity | null = null;
	let maxCount = 0;
	const counts = new Map<EpisodicVeracity, number>();
	for (const raw of sourceVeracities) {
		const value = clampEpisodicVeracity(raw);
		if (value === "unknown") continue;
		const count = (counts.get(value) ?? 0) + 1;
		counts.set(value, count);
		if (
			count > maxCount ||
			(count === maxCount && (winner === null || EPISODIC_VERACITY_WEIGHT[value] < EPISODIC_VERACITY_WEIGHT[winner]))
		) {
			winner = value;
			maxCount = count;
		}
	}
	if (winner !== null) return winner;
	for (const raw of sourceVeracities) {
		if (clampEpisodicVeracity(raw) === "unknown") return "unknown";
	}
	return "unknown";
}

function compactWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function contextSnippet(content: string, index: number, width = 50): string {
	const start = Math.max(0, index - width);
	const end = Math.min(content.length, index + width);
	return compactWhitespace(content.slice(start, end));
}

function sourceSession(beam: BeamMemoryState): string {
	return beam.sessionId || "default";
}

function asRows(value: unknown): Row[] {
	return Array.isArray(value) ? (value as Row[]) : [];
}

function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, m => `\\${m}`);
}

function makeQuestionTokens(query: string): string[] {
	const stop = new Set([
		"a",
		"an",
		"and",
		"are",
		"as",
		"at",
		"did",
		"do",
		"does",
		"for",
		"from",
		"how",
		"i",
		"in",
		"is",
		"it",
		"me",
		"my",
		"of",
		"on",
		"or",
		"the",
		"to",
		"was",
		"were",
		"what",
		"when",
		"where",
		"which",
		"who",
		"with",
	]);
	return [...query.toLowerCase().matchAll(/[\p{L}\p{N}_.-]+/gu)]
		.map(m => m[0] ?? "")
		.filter(token => token.length > 1 && !stop.has(token))
		.slice(0, 8);
}

function emitEvent(
	beam: BeamMemoryState,
	type: string,
	memoryId: string,
	content: string,
	source: string,
	importance: number,
	metadata: Metadata,
): void {
	const event = {
		type,
		sessionId: beam.sessionId,
		timestamp: isoNow(),
		memoryId,
		content,
		source,
		importance,
		metadata,
	};
	beam.eventEmitter?.(event);
	void beam.pluginManager?.emit?.(event);
}

function insertFactRows(
	beam: BeamMemoryState,
	messageIdx: number,
	factType: string,
	key: string,
	value: string,
	context: string,
	importance: number,
	sourceMemoryId: string | null,
): void {
	const timestamp = isoNow();
	beam.db.run(
		`INSERT INTO memoria_facts
		 (session_id, message_idx, fact_type, key, value, context_snippet, importance, timestamp, source_memory_id)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		[sourceSession(beam), messageIdx, factType, key, value, context, importance, timestamp, sourceMemoryId],
	);

	const factId = stableMemoryId(`${sourceSession(beam)}\0${factType}\0${key}\0${value}`, sourceMemoryId ?? "");
	beam.db.run(
		`INSERT OR IGNORE INTO facts
		 (fact_id, session_id, subject, predicate, object, timestamp, source_msg_id, confidence)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		[factId, sourceSession(beam), key, factType, value, timestamp, sourceMemoryId, importance],
	);
}

function insertTimeline(
	beam: BeamMemoryState,
	messageIdx: number,
	date: string | null,
	description: string,
	sourceMemoryId: string | null,
): void {
	beam.db.run(
		`INSERT INTO memoria_timelines (session_id, date, message_idx, description, source, source_memory_id)
		 VALUES (?, ?, ?, ?, ?, ?)`,
		[sourceSession(beam), date, messageIdx, description, "extraction", sourceMemoryId],
	);
}

function insertKg(
	beam: BeamMemoryState,
	messageIdx: number,
	subject: string,
	predicate: string,
	object: string,
	sourceMemoryId: string | null,
): void {
	beam.db.run(
		`INSERT INTO memoria_kg (session_id, subject, predicate, object, message_idx, confidence, source_memory_id)
		 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		[sourceSession(beam), subject, predicate, object, messageIdx, 0.65, sourceMemoryId],
	);
	beam.db.run(
		`INSERT INTO triples (subject, predicate, object, valid_from, source, confidence)
		 VALUES (?, ?, ?, ?, ?, ?)`,
		[subject, predicate, object, isoNow(), sourceMemoryId ?? "extraction", 0.65],
	);
	void beam.triples?.add?.(subject, predicate, object, {
		source: sourceMemoryId ?? "extraction",
		confidence: 0.65,
	});
	consolidateKgFact(beam, subject, predicate, object, sourceMemoryId);
}

/** Veracity of the memory a fact was extracted from, restricted to the consolidator's vocabulary. */
function sourceMemoryVeracity(beam: BeamMemoryState, sourceMemoryId: string | null): Veracity {
	if (sourceMemoryId === null) return "unknown";
	const row = (beam.db.query("SELECT veracity FROM working_memory WHERE id = ?").get(sourceMemoryId) ??
		beam.db.query("SELECT veracity FROM episodic_memory WHERE id = ?").get(sourceMemoryId)) as {
		veracity: string | null;
	} | null;
	const veracity = row?.veracity ?? "unknown";
	return Object.hasOwn(VERACITY_WEIGHTS, veracity) ? (veracity as Veracity) : "unknown";
}

/**
 * This beam's veracity consolidator, created on first use so `consolidated_facts` /
 * `conflicts` DDL only runs once polyphonic recall needs them.
 */
export function ensureVeracityConsolidator(beam: BeamMemoryState): VeracityConsolidator {
	const existing = beam.veracityConsolidator;
	if (existing instanceof VeracityConsolidator && existing.conn === beam.db) return existing;
	const consolidator = new VeracityConsolidator(beam.dbPath ?? ":memory:", beam.db);
	beam.veracityConsolidator = consolidator;
	return consolidator;
}

/**
 * Feed an extracted subject/predicate/object fact into the veracity consolidator so
 * repeated mentions gain confidence in `consolidated_facts`, which the polyphonic
 * recall fact voice reads. Only runs while polyphonic recall is enabled for this beam;
 * facts written with it off are picked up by {@link backfillConsolidatedFacts}.
 * Best-effort: a failure never blocks the extraction write.
 */
function consolidateKgFact(
	beam: BeamMemoryState,
	subject: string,
	predicate: string,
	object: string,
	sourceMemoryId: string | null,
): void {
	if (!polyphonicRecallEnabled(process.env, beam.config?.polyphonicRecall)) return;
	const cleanSubject = subject.trim();
	const cleanPredicate = predicate.trim();
	const cleanObject = object.trim();
	if (cleanSubject === "" || cleanPredicate === "" || cleanObject === "") return;
	try {
		ensureVeracityConsolidator(beam).consolidateFact(
			cleanSubject,
			cleanPredicate,
			cleanObject,
			sourceMemoryVeracity(beam, sourceMemoryId),
			sourceMemoryId,
		);
	} catch (error) {
		// Fact consolidation is an enrichment; the MEMORIA/KG rows above are already written,
		// and the next polyphonic engine built on this bank backfills the fact.
		logger.warn("mnemopi: fact consolidation failed", { subject: cleanSubject, error: String(error) });
	}
}

/**
 * Consolidate every extracted KG fact (`memoria_kg`) whose source memory is not yet
 * among that fact's `consolidated_facts` sources, e.g. facts written while polyphonic
 * recall was off. Idempotent: a (fact, source) pair is only ever counted once.
 * Facts without a source memory are skipped; the fact voice could not return them.
 */
export function backfillConsolidatedFacts(beam: BeamMemoryState, consolidator: VeracityConsolidator): number {
	const rows = beam.db
		.query(`
			SELECT trim(k.subject) AS subject, trim(k.predicate) AS predicate, trim(k.object) AS object,
				k.source_memory_id AS source
			FROM memoria_kg k
			WHERE k.source_memory_id IS NOT NULL AND k.source_memory_id != ''
				AND trim(k.subject) != '' AND trim(k.predicate) != '' AND trim(k.object) != ''
				AND NOT EXISTS (
					SELECT 1 FROM consolidated_facts cf, json_each(cf.sources_json) s
					WHERE cf.subject = trim(k.subject) AND cf.predicate = trim(k.predicate)
						AND cf.object = trim(k.object) AND s.value = k.source_memory_id
				)
			GROUP BY 1, 2, 3, 4
			ORDER BY MIN(k.id)
		`)
		.all() as { subject: string; predicate: string; object: string; source: string }[];
	if (rows.length === 0) return 0;
	consolidator.serializedWrite(() => {
		for (const row of rows) {
			consolidator.consolidateFact(
				row.subject,
				row.predicate,
				row.object,
				sourceMemoryVeracity(beam, row.source),
				row.source,
			);
		}
	});
	return rows.length;
}

function insertPreference(
	beam: BeamMemoryState,
	messageIdx: number,
	preference: string,
	topic: string | null,
	sourceMemoryId: string | null,
): void {
	beam.db.run(
		`INSERT INTO memoria_preferences (session_id, message_idx, preference, topic, evolution, context_snippet, source_memory_id)
		 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		[sourceSession(beam), messageIdx, preference, topic, null, preference, sourceMemoryId],
	);
}

function insertInstruction(
	beam: BeamMemoryState,
	messageIdx: number,
	instruction: string,
	context: string,
	sourceMemoryId: string | null,
): void {
	beam.db.run(
		`INSERT INTO memoria_instructions (session_id, message_idx, instruction, active, topic, context_snippet, source_memory_id)
		 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		[sourceSession(beam), messageIdx, instruction, 1, null, context, sourceMemoryId],
	);
}

function timelineDate(description: string): string | null {
	return /\b\d{4}-\d{2}-\d{2}\b/.exec(description)?.[0] ?? null;
}

/**
 * Populate the episodic graph (gists, facts, edges) for a freshly consolidated
 * memory. The graph backs Polyphonic Recall's `graph` voice, which relies on
 * `findGistsByParticipant`, `findFactsBySubject`, and `findRelatedMemories`.
 *
 * Best-effort: failures (closed DB, missing optional tables) MUST NOT roll back
 * the consolidation that already wrote the episodic row, so any throw here is
 * swallowed. Unlike the proactive-link path in `store.ts` this is unconditional
 * — consolidation is the explicit "settle and compress" step where the graph
 * is supposed to gain edges.
 */
function ingestIntoEpisodicGraph(beam: BeamMemoryState, memoryId: string, summary: string): void {
	try {
		const graph =
			beam.episodicGraph instanceof EpisodicGraph
				? beam.episodicGraph
				: new EpisodicGraph({ db: beam.db, dbPath: beam.dbPath });
		graph.ingestMemory(summary, memoryId, {
			sessionId: sourceSession(beam),
			linkExisting: true,
			extractEntities: true,
		});
	} catch {
		// Graph enrichment is best-effort and never blocks consolidation.
	}
}

export function consolidateToEpisodic(
	beam: BeamMemoryState,
	summary: string,
	sourceWmIds: readonly string[],
	source = "consolidation",
	importance = 0.6,
	options: ConsolidateOptions = {},
): string {
	const memoryId = generateId(summary);
	const timestamp = isoNow();
	const scope = options.scope ?? "session";
	const veracity = clampEpisodicVeracity(options.veracity ?? "unknown");
	const metadata = options.metadata ?? {};
	beam.db.run(
		`INSERT INTO episodic_memory
		 (id, content, source, timestamp, session_id, importance, metadata_json, summary_of,
		  valid_until, scope, author_id, author_type, channel_id, memory_type, veracity, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		[
			memoryId,
			summary,
			source,
			timestamp,
			sourceSession(beam),
			importance,
			json(metadata),
			sourceWmIds.join(","),
			options.validUntil ?? null,
			scope,
			beam.authorId,
			beam.authorType,
			beam.channelId,
			"unknown",
			veracity,
			timestamp,
		],
	);
	extractAndStoreFacts(beam, summary, 0, memoryId);
	ingestIntoEpisodicGraph(beam, memoryId, summary);
	scheduleEmbedding(beam, [{ memoryId, content: summary }]);
	emitEvent(beam, "MEMORY_CONSOLIDATED", memoryId, summary, source, importance, {
		summary_of: [...sourceWmIds],
		...metadata,
	});
	return memoryId;
}
export function detectLanguage(_beam: BeamMemoryState, text: string): string {
	if (typeof text !== "string" || text.length === 0) return "en";
	const lower = text.toLowerCase();
	const russianChars = [...lower].filter(c => "абвгдеёжзийклмнопрстуфхцчшщъыьэюя".includes(c)).length;
	if (russianChars >= 5) return "ru";
	if (russianChars >= 2) {
		const markers = new Set(["я", "ты", "он", "она", "мы", "вы", "они", "не", "на", "что", "как", "это"]);
		let hits = 0;
		for (const word of lower.split(/\s+/)) if (markers.has(word)) hits++;
		if (hits >= 2) return "ru";
	}
	if (/[äöüß]/.test(lower)) return "de";
	const words = new Set(lower.match(/[\p{L}\p{N}_]+/gu) ?? []);
	let german = 0;
	for (const marker of [
		"ich",
		"du",
		"wir",
		"ist",
		"nicht",
		"für",
		"und",
		"der",
		"die",
		"das",
		"ein",
		"eine",
		"habe",
		"bin",
		"sind",
	]) {
		if (words.has(marker)) german++;
	}
	if (german >= 2) return "de";
	if (/[ñáéíóúü¿¡]/.test(lower)) return "es";
	let spanish = 0;
	for (const marker of [
		"y",
		"de",
		"por",
		"con",
		"para",
		"que",
		"qué",
		"como",
		"el",
		"la",
		"un",
		"una",
		"mi",
		"tu",
		"soy",
		"estoy",
	]) {
		if (words.has(marker)) spanish++;
	}
	return spanish >= 3 ? "es" : "en";
}
type StoreFactStringOptions = {
	routeHeuristicCategories?: boolean;
};

export function storeFactStrings(
	beam: BeamMemoryState,
	facts: readonly string[],
	messageIdx = 0,
	sourceMemoryId: string | null = null,
	importance = 0.7,
	options: StoreFactStringOptions = {},
): number {
	const routeHeuristicCategories = options.routeHeuristicCategories ?? true;
	let stored = 0;
	for (const fact of facts) {
		insertFactRows(beam, messageIdx, "entity", "fact", fact, fact, importance, sourceMemoryId);
		stored++;
		if (!routeHeuristicCategories) continue;
		const pref = /^The user (prefers|dislikes) (.+)$/i.exec(fact);
		if (pref?.[2]) {
			insertPreference(beam, messageIdx, fact, pref[2], sourceMemoryId);
		}
		const instruction = /^Instruction: (.+)$/i.exec(fact);
		if (instruction?.[1]) {
			insertInstruction(beam, messageIdx, instruction[1], fact, sourceMemoryId);
		}
	}
	return stored;
}

/** Store category-preserving LLM extraction output in MEMORIA and KG tables. */
export function storeExtractedFactCategories(
	beam: BeamMemoryState,
	extracted: ExtractedFactCategories,
	messageIdx = 0,
	sourceMemoryId: string | null = null,
	importance = 0.7,
): number {
	let stored = storeFactStrings(beam, extracted.facts, messageIdx, sourceMemoryId, importance);
	stored += storeFactStrings(beam, extracted.instructions, messageIdx, sourceMemoryId, importance, {
		routeHeuristicCategories: false,
	});
	stored += storeFactStrings(beam, extracted.preferences, messageIdx, sourceMemoryId, importance, {
		routeHeuristicCategories: false,
	});
	stored += storeFactStrings(beam, extracted.timelines, messageIdx, sourceMemoryId, importance, {
		routeHeuristicCategories: false,
	});
	for (const instruction of extracted.instructions) {
		insertInstruction(beam, messageIdx, instruction, instruction, sourceMemoryId);
	}
	for (const preference of extracted.preferences) {
		insertPreference(beam, messageIdx, preference, null, sourceMemoryId);
	}
	for (const timeline of extracted.timelines) {
		insertTimeline(beam, messageIdx, timelineDate(timeline), timeline, sourceMemoryId);
	}
	for (const triple of extracted.kg) {
		insertKg(beam, messageIdx, triple.subject, triple.predicate, triple.object, sourceMemoryId);
	}
	return stored;
}
export function extractAndStoreFacts(
	beam: BeamMemoryState,
	content: string,
	messageIdx = 0,
	sourceMemoryId: string | null = null,
): FactCounts {
	const counts: FactCounts = {
		metric: 0,
		date: 0,
		version: 0,
		entity: 0,
		sequence: 0,
		timeline: 0,
		negation: 0,
		decision: 0,
	};
	const text = String(content ?? "");
	if (text.length > PATTERN_FACT_EXTRACTION_MAX_INPUT_CHARS) return counts;
	for (const match of text.matchAll(
		/(\d+(?:[.,]\d+)?)\s*(ms|sec|seconds?|minutes?|hours?|days?|weeks?|months?|%|KB|MB|GB|TB|rows?|columns?|roles?|features?|bugs?|commits?|cards?|users?|items?|tests?|APIs?|endpoints?|sprints?|tickets?)\b/gi,
	)) {
		const rawUnit = match[2] ?? "";
		let unit = rawUnit.toLowerCase();
		if (unit.endsWith("s") && !unit.endsWith("ms")) unit = unit.slice(0, -1);
		// The naive fixed 50-char lookbehind can cross a markdown table cell, a code fence, or
		// a sentence boundary and glue unrelated words into one underscore-joined key (e.g.
		// "iam-role_smrx/sm-secrets_ssm-parameters_api" -> "2api" from a table row, or
		// "cadence_90/60/5_30-_second" from a run-on list). Clamping the window to start after
		// the nearest preceding structural boundary -- newline, table pipe, sentence-ending
		// punctuation, or a backtick -- keeps the phrase within one cell/sentence/line, matching
		// what a human would read as "the words right before this number" rather than 50 raw
		// characters regardless of what they cross.
		//
		// A bare `.` is NOT always a sentence boundary: "v1.2", "3.14", "18.0.8" all contain
		// dots that are part of a version/decimal number, not sentence punctuation. Only count
		// `.`/`!`/`?` as a boundary when followed by whitespace or the end of the window -- i.e.
		// it actually ends a sentence.
		const windowStart = Math.max(0, (match.index ?? 0) - 50);
		let window = text.slice(windowStart, match.index ?? 0);
		const boundaryMatch = /\n|\||`|[.!?](?=\s|$)|;/g;
		let lastBoundary = -1;
		for (let m = boundaryMatch.exec(window); m; m = boundaryMatch.exec(window)) lastBoundary = m.index;
		if (lastBoundary !== -1) window = window.slice(lastBoundary + 1);
		const prefixWords = window
			.replace(/`[^`]*`/g, " ")
			.split(/\s+/)
			.map(w => w.replace(/[^\p{L}\p{N}-]/gu, ""))
			.filter(
				w =>
					w.length > 2 &&
					/\p{L}/u.test(w) &&
					!/^(the|and|for|was|of|to|an?|in|on|at|by|is|are|has|had|not|but|or)$/i.test(w),
			)
			.slice(-3)
			.join("_")
			.toLowerCase();
		let key = prefixWords === "" ? unit : `${prefixWords}_${unit}`;
		if (unit === "%") key = prefixWords === "" ? "pct" : `${prefixWords}_pct`;
		insertFactRows(
			beam,
			messageIdx,
			"metric",
			key,
			`${match[1]}${rawUnit}`,
			contextSnippet(text, match.index ?? 0),
			0.65,
			sourceMemoryId,
		);
		counts.metric++;
		if (counts.metric >= 10) break;
	}

	for (const match of text.matchAll(/\b(\d{4}-\d{2}-\d{2})\b/g)) {
		const date = match[1] ?? "";
		const ctx = contextSnippet(text, match.index ?? 0, 100);
		insertFactRows(beam, messageIdx, "date", "iso_date", date, ctx, 0.5, sourceMemoryId);
		counts.date++;
		if (/\b(release|deadline|meeting|launch|ship|shipped|due|start|started|finish|finished)\b/i.test(ctx)) {
			insertTimeline(beam, messageIdx, date, ctx, sourceMemoryId);
			counts.timeline++;
		}
	}

	for (const match of text.matchAll(VERSION_CANDIDATE)) {
		const value = match[1] ?? "";
		if (!isVersionMention(text, value, match.index ?? 0)) continue;
		insertFactRows(
			beam,
			messageIdx,
			"version",
			"version",
			value,
			contextSnippet(text, match.index ?? 0),
			0.6,
			sourceMemoryId,
		);
		counts.version++;
	}

	counts.entity += storeFactStrings(beam, heuristicExtractFacts(text), messageIdx, sourceMemoryId);

	for (const match of text.matchAll(
		/\b([A-Z][A-Za-z0-9_-]{2,})\s+(?:is|uses|runs|owns|depends on)\s+([^.!?;]{2,80})/g,
	)) {
		insertKg(beam, messageIdx, match[1] ?? "", "related_to", compactWhitespace(match[2] ?? ""), sourceMemoryId);
	}
	if (/\b(no longer|not|never|don't|do not|isn't|wasn't)\b/i.test(text)) counts.negation++;
	if (/\b(decided|decision|choose|chose|approved|rejected)\b/i.test(text)) counts.decision++;
	return counts;
}
function classifyAbility(query: string): string {
	const q = query.toLowerCase();
	if (
		[
			"how many days",
			"how many weeks",
			"how many months",
			"how long",
			"what date",
			"what day",
			"when did",
			"when does",
			"deadline",
			"timeline",
			"how far apart",
		].some(w => q.includes(w))
	)
		return "TR";
	if (
		["list the order", "walk me through", "chronological", "in what order", "sequence of events"].some(w =>
			q.includes(w),
		)
	)
		return "EO";
	if (["have i", "did i", "am i", "has this", "contradict", "contradiction", "conflict"].some(w => q.includes(w)))
		return "CR";
	if (["across my", "across all", "in my project", "in my sessions", "across sessions"].some(w => q.includes(w)))
		return "MR";
	if (
		/^(what|when|where|which|who|how)\s/.test(q) ||
		["how many", "what is", "what was", "which version", "how much"].some(w => q.includes(w))
	)
		return "IE";
	return "";
}

/** A token search over one Memoria table: which columns to match, how to order hits, and the ability it answers. */
interface MemoriaSearch {
	readonly ability: string;
	readonly table: string;
	/** SQL expressions matched against each question token. */
	readonly columns: readonly string[];
	readonly orderBy: string;
}

const FACT_SEARCH: MemoriaSearch = {
	ability: "IE",
	table: "memoria_facts",
	columns: ["lower(key)", "lower(value)", "lower(context_snippet)"],
	orderBy: "importance DESC, id DESC",
};
const TIMELINE_SEARCH: MemoriaSearch = {
	ability: "TR",
	table: "memoria_timelines",
	columns: ["lower(description)", "date"],
	orderBy: "date ASC, event_id ASC",
};
const KG_SEARCH: MemoriaSearch = {
	ability: "MR",
	table: "memoria_kg",
	columns: ["lower(subject)", "lower(predicate)", "lower(object)"],
	orderBy: "confidence DESC, id DESC",
};

/** The session's rows of `search.table` matching any question token in any searched column. */
function searchMemoria(
	beam: BeamMemoryState,
	query: string,
	topK: number,
	search: MemoriaSearch,
): MemoriaRetrieveResult {
	const clause = `(${search.columns.map(column => `${column} LIKE ? ESCAPE '\\'`).join(" OR ")})`;
	const clauses: string[] = [];
	const params: SQLQueryBindings[] = [sourceSession(beam)];
	for (const token of makeQuestionTokens(query)) {
		clauses.push(clause);
		const like = `%${escapeLike(token)}%`;
		for (let i = 0; i < search.columns.length; i++) params.push(like);
	}
	const where = clauses.length === 0 ? "1=1" : clauses.join(" OR ");
	params.push(topK);
	const results = asRows(
		beam.db
			.query(`SELECT * FROM ${search.table} WHERE session_id = ? AND (${where}) ORDER BY ${search.orderBy} LIMIT ?`)
			.all(...params),
	);
	return { ability: search.ability, query, results };
}

export function memoriaRetrieve(
	beam: BeamMemoryState,
	query: string,
	ability: string | null = null,
	topK = 10,
): MemoriaRetrieveResult {
	const selected = ability ?? classifyAbility(query);
	if (selected === "TR" || selected === "EO") return searchMemoria(beam, query, topK, TIMELINE_SEARCH);
	if (selected === "MR") return searchMemoria(beam, query, topK, KG_SEARCH);
	if (selected === "IE" || selected === "KU" || selected === "PF" || selected === "IF" || selected === "CR")
		return searchMemoria(beam, query, topK, FACT_SEARCH);
	return { ability: selected, query, results: [] };
}
export function getEpisodicStats(
	beam: BeamMemoryState,
	authorId: string | null = null,
	authorType: string | null = null,
	channelId: string | null = null,
): BeamStats {
	const { where, params } = authorFilter(authorId, authorType, channelId);
	const total = (
		beam.db.query(`SELECT COUNT(*) AS count FROM episodic_memory${where}`).get(...params) as {
			count: number;
		}
	).count;
	const last = beam.db
		.query(`SELECT timestamp FROM episodic_memory${where} ORDER BY timestamp DESC LIMIT 1`)
		.get(...params) as { timestamp: string | null } | null;
	return { count: total, total, last: last?.timestamp ?? null, vectors: 0, vec_type: "none" };
}
export function getMemoriaStats(beam: BeamMemoryState): BeamStats {
	const stats: Record<string, number> = Object.create(null);
	let total = 0;
	for (const table of [
		"memoria_facts",
		"memoria_timelines",
		"memoria_kg",
		"memoria_instructions",
		"memoria_preferences",
	] as const) {
		const count = (beam.db.query(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
		stats[table] = count;
		total += count;
	}
	return { count: total, ...stats };
}
function extractKeySignal(content: string, maxChars: number): string {
	const sentences = content.split(/(?<=[.!?])\s+/).filter(s => s.trim().length > 0);
	if (sentences.length === 0) return content.slice(0, maxChars);
	const scored = sentences.map((sentence, idx) => {
		const score =
			(sentence.match(/\b[A-Z][a-zA-Z0-9_-]+\b/g)?.length ?? 0) * 2 +
			(sentence.match(/\b(prefer|always|never|deadline|release|version|decided|important|must|should)\b/gi)
				?.length ?? 0);
		return { sentence, idx, score };
	});
	scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
	const selected: typeof scored = [];
	let used = 0;
	for (const item of scored) {
		const next = item.sentence.trim();
		if (used + next.length + 1 > maxChars && selected.length > 0) continue;
		selected.push(item);
		used += next.length + 1;
		if (used >= maxChars) break;
	}
	selected.sort((a, b) => a.idx - b.idx);
	const text = selected.map(s => s.sentence.trim()).join(" ");
	return text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 6)).trim()} [...]`;
}

function invalidateEpisodicVectors(beam: BeamMemoryState, memoryId: string): void {
	beam.db.run("DELETE FROM memory_embeddings WHERE memory_id = ?", [memoryId]);
	beam.db.run("UPDATE episodic_memory SET binary_vector = NULL WHERE id = ?", [memoryId]);
}

/** Move episodic `rows` to `tier` with their content compressed; returns how many failed and stayed put. */
function demoteEpisodicRows(
	beam: BeamMemoryState,
	rows: readonly Row[],
	tier: 2 | 3,
	now: string,
	compress: (content: string) => string,
): number {
	let failed = 0;
	for (const row of rows) {
		const id = rowValue(row, "id");
		const content = rowValue(row, "content") ?? "";
		if (!id) continue;
		const compressed = compress(content);
		beam.db.run("SAVEPOINT degrade_episodic");
		try {
			beam.db.run("UPDATE episodic_memory SET content = ?, tier = ?, degraded_at = ? WHERE id = ?", [
				compressed,
				tier,
				now,
				id,
			]);
			if (compressed !== content) invalidateEpisodicVectors(beam, id);
			beam.db.run("RELEASE degrade_episodic");
		} catch {
			beam.db.run("ROLLBACK TO degrade_episodic");
			beam.db.run("RELEASE degrade_episodic");
			failed++;
		}
	}
	return failed;
}

export function degradeEpisodic(beam: BeamMemoryState, dryRun = false): Record<string, JsonValue> {
	const now = isoNow();
	const tier2Cutoff = cutoffIso(TIER2_DAYS, 24 * 60 * 60 * 1000);
	const tier3Cutoff = cutoffIso(TIER3_DAYS, 24 * 60 * 60 * 1000);
	const tier1Rows = asRows(
		beam.db
			.query(
				`SELECT id, content FROM episodic_memory WHERE tier = 1 AND created_at < ? ORDER BY created_at ASC LIMIT ?`,
			)
			.all(tier2Cutoff, DEGRADE_BATCH_SIZE),
	);
	const tier2Rows = asRows(
		beam.db
			.query(
				`SELECT id, content FROM episodic_memory WHERE tier = 2 AND created_at < ? ORDER BY created_at ASC LIMIT ?`,
			)
			.all(tier3Cutoff, Math.max(1, Math.floor(DEGRADE_BATCH_SIZE / 2))),
	);
	const result = {
		status: dryRun ? "dry_run" : "degraded",
		tier1_to_tier2: tier1Rows.length,
		tier2_to_tier3: tier2Rows.length,
	};
	if (dryRun) return result;
	result.tier1_to_tier2 -= demoteEpisodicRows(beam, tier1Rows, 2, now, content => content.slice(0, 800));
	result.tier2_to_tier3 -= demoteEpisodicRows(beam, tier2Rows, 3, now, content =>
		content.length > TIER3_MAX_CHARS ? extractKeySignal(content, TIER3_MAX_CHARS) : content,
	);
	return result;
}
export function getContaminated(beam: BeamMemoryState, limit = 50, minImportance = 0.0): Row[] {
	const rows = asRows(
		beam.db
			.query(
				`SELECT id, content, source, veracity, tier, importance, created_at, degraded_at, session_id
		 FROM episodic_memory
		 WHERE veracity IN ('inferred', 'tool', 'imported', 'unknown', 'false') AND importance >= ?
		 ORDER BY importance DESC, created_at DESC LIMIT ?`,
			)
			.all(minImportance, limit),
	);
	return rows.filter(row => CONTAMINATED_VERACITY[rowValue(row, "veracity") ?? "unknown"] === true);
}
export function health(
	beam: BeamMemoryState,
	staleThresholdHours = 24.0,
): Record<string, JsonValue | Record<string, JsonValue>> {
	const last = beam.db
		.query(`SELECT max(created_at) AS last_consolidation FROM consolidation_log WHERE items_consolidated > 0`)
		.get() as { last_consolidation: string | null } | null;
	const errors = beam.db
		.query(
			`SELECT count(*) AS err_count FROM consolidation_log
		 WHERE created_at > datetime('now', '-7 days')
		 AND ((items_consolidated = 0 AND summary_preview LIKE '%error%') OR summary_preview LIKE '%fail%')`,
		)
		.get() as { err_count: number };
	const lastTs = last?.last_consolidation ?? null;
	if (lastTs === null) {
		return {
			status: "no_data",
			last_successful_consolidation: null,
			error_count: errors.err_count,
			stale_hours: null,
			stale_threshold_hours: staleThresholdHours,
			details: { stale: true, consolidation_log_entries_checked: "last 7 days" },
			recommendation:
				"No consolidation_log entries found with items_consolidated > 0. Run sleepAllSessions() or check logs.",
		};
	}
	const staleHours = Math.round(((Date.now() - Date.parse(lastTs)) / 3_600_000) * 100) / 100;
	const status = staleHours > staleThresholdHours ? "stale" : "healthy";
	return {
		status,
		last_successful_consolidation: lastTs,
		error_count: errors.err_count,
		stale_hours: staleHours,
		stale_threshold_hours: staleThresholdHours,
		details: { stale: status === "stale", consolidation_log_entries_checked: "last 7 days" },
		recommendation:
			status === "stale"
				? `Last successful consolidation was ${staleHours.toFixed(1)} hours ago (threshold: ${staleThresholdHours.toFixed(0)}h). Run sleepAllSessions().`
				: "Consolidation is within the healthy window.",
	};
}

function eligibleWorkingRows(beam: BeamMemoryState, sessionId: string): Row[] {
	const ttl = beam.config?.workingMemoryTtlHours ?? 24;
	const cutoff = cutoffIso(Math.floor(ttl / 2), 60 * 60 * 1000);
	return asRows(
		beam.db
			.query(
				`SELECT id, COALESCE(embed_text, content) AS content, source, memory_type, scope, valid_until, veracity
		 FROM working_memory
		 WHERE COALESCE(session_id, 'default') = ? AND timestamp < ? AND consolidated_at IS NULL
		 ORDER BY timestamp ASC LIMIT ?`,
			)
			.all(sessionId, cutoff, SLEEP_BATCH_SIZE),
	);
}

type SleepPlanChunk = {
	source: string;
	chunk: SleepChunk;
	ids: string[];
	snapshots: Map<string, string | null>;
	scope: string;
	validUntil: string | null;
	veracity: EpisodicVeracity;
};

type SleepTotals = {
	consolidatedIds: string[];
	summariesCreated: number;
	llmChunks: number;
	deterministicChunks: number;
	encodedItems: number;
};

class SleepClaimConflict extends Error {}

function noEligibleSleep(dryRun: boolean): SleepResult {
	return { dry_run: dryRun, status: "no_op", message: "No old working memories to consolidate" };
}

function newSleepTotals(): SleepTotals {
	return { consolidatedIds: [], summariesCreated: 0, llmChunks: 0, deterministicChunks: 0, encodedItems: 0 };
}

/** Groups eligible rows by source and splits them into the chunks each sleep variant summarizes. */
function planSleepChunks(beam: BeamMemoryState, rows: readonly Row[]): SleepPlanChunk[] {
	const grouped = new Map<string, Row[]>();
	for (const row of rows) {
		// Recovered banks can contain NULL IDs; skip unclaimable rows before building chunks.
		if (rowValue(row, "id") === null) continue;
		const source = rowValue(row, "source") ?? "unknown";
		const group = grouped.get(source);
		if (group) group.push(row);
		else grouped.set(source, [row]);
	}
	const plan: SleepPlanChunk[] = [];
	for (const [source, items] of grouped) {
		for (const chunk of splitSleepItems(beam, source, items)) {
			let scope = "session";
			let validUntil: string | null = null;
			const ids: string[] = [];
			const snapshots = new Map<string, string | null>();
			for (const item of chunk.items) {
				const id = rowValue(item, "id");
				if (id === null) continue;
				ids.push(id);
				snapshots.set(id, rowValue(item, "content"));
				if (rowValue(item, "scope") === "global") scope = "global";
				const itemValidUntil = rowValue(item, "valid_until");
				if (itemValidUntil && (validUntil === null || itemValidUntil < validUntil)) validUntil = itemValidUntil;
			}
			if (ids.length === 0) continue;
			plan.push({
				source,
				chunk,
				ids,
				snapshots,
				scope,
				validUntil,
				veracity: aggregateEpisodicVeracity(chunk.items.map(item => rowValue(item, "veracity") ?? "unknown")),
			});
		}
	}
	return plan;
}

/**
 * Claims the chunk's rows and writes its episodic summary in one transaction, so a row is
 * never marked consolidated without its summary. Returns false, and writes nothing, when a
 * concurrent sleep already claimed any of the rows or a row's content changed while awaiting.
 */
function commitSleepChunk(beam: BeamMemoryState, plan: SleepPlanChunk, summary: SleepSummaryResult): boolean {
	const claimTs = isoNow();
	const placeholders = plan.ids.map(() => "?").join(",");
	try {
		beam.db.transaction(() => {
			const current = asRows(
				beam.db
					.query(
						`SELECT id, COALESCE(embed_text, content) AS content FROM working_memory WHERE id IN (${placeholders}) AND consolidated_at IS NULL`,
					)
					.all(...plan.ids),
			);
			if (current.length !== plan.ids.length) throw new SleepClaimConflict();
			for (const row of current) {
				const id = rowValue(row, "id");
				if (id === null || rowValue(row, "content") !== plan.snapshots.get(id)) {
					throw new SleepClaimConflict();
				}
			}
			const result = beam.db.run(
				`UPDATE working_memory SET consolidated_at = ? WHERE id IN (${placeholders}) AND consolidated_at IS NULL`,
				[claimTs, ...plan.ids],
			);
			if (result.changes !== plan.ids.length) throw new SleepClaimConflict();
			const metadata: Metadata = {
				original_count: plan.chunk.items.length,
				source: plan.source,
				llm_used: summary.llmUsed,
				method: summary.method,
			};
			if (summary.truncated) {
				metadata.truncated = true;
				metadata.original_chars = summary.originalChars;
				metadata.max_chars = summary.maxChars;
			}
			consolidateToEpisodic(beam, summary.summary, plan.ids, "sleep_consolidation", 0.6, {
				scope: plan.scope,
				validUntil: plan.validUntil,
				veracity: plan.veracity,
				metadata,
			});
		})();
		return true;
	} catch (error) {
		if (error instanceof SleepClaimConflict) return false;
		throw error;
	}
}

function applySleepChunk(
	beam: BeamMemoryState,
	plan: SleepPlanChunk,
	summary: SleepSummaryResult,
	dryRun: boolean,
	totals: SleepTotals,
): void {
	if (!dryRun && !commitSleepChunk(beam, plan, summary)) return;
	if (summary.llmUsed) totals.llmChunks++;
	else {
		totals.deterministicChunks++;
		totals.encodedItems += summary.encodedItems;
	}
	totals.consolidatedIds.push(...plan.ids);
	totals.summariesCreated++;
}

function finishSleep(beam: BeamMemoryState, dryRun: boolean, totals: SleepTotals): SleepResult {
	if (!dryRun && totals.consolidatedIds.length === 0) {
		return { dry_run: false, status: "no_op", message: "All eligible rows claimed by concurrent sleep" };
	}
	const llmUsed = totals.llmChunks > 0;
	let method: SleepMethod;
	if (totals.llmChunks > 0 && totals.deterministicChunks > 0) method = "mixed";
	else if (llmUsed) method = "llm";
	else
		method =
			totals.encodedItems === 0
				? "verbatim"
				: totals.encodedItems === totals.consolidatedIds.length
					? "aaak"
					: "mixed";
	if (!dryRun) {
		beam.db.run(
			`INSERT INTO consolidation_log (session_id, items_consolidated, summary_preview, created_at) VALUES (?, ?, ?, ?)`,
			[
				sourceSession(beam),
				totals.consolidatedIds.length,
				`${totals.summariesCreated} summaries (${method}) from ${totals.consolidatedIds.length} items`,
				isoNow(),
			],
		);
	}
	const degradation = degradeEpisodic(beam, dryRun);
	return {
		dry_run: dryRun,
		status: dryRun ? "dry_run" : "consolidated",
		items_consolidated: totals.consolidatedIds.length,
		summaries_created: totals.summariesCreated,
		conflicts_resolved: 0,
		llm_used: llmUsed ? 1 : 0,
		method,
		consolidated_ids: totals.consolidatedIds,
		degradation,
	};
}

export function sleep(beam: BeamMemoryState, dryRun = false): SleepResult {
	const rows = eligibleWorkingRows(beam, sourceSession(beam));
	if (rows.length === 0) return noEligibleSleep(dryRun);
	const totals = newSleepTotals();
	for (const plan of planSleepChunks(beam, rows)) {
		applySleepChunk(beam, plan, deterministicSleepSummary(beam, plan.source, plan.chunk), dryRun, totals);
	}
	return finishSleep(beam, dryRun, totals);
}

/**
 * Async sleep: each chunk's summary is awaited before its rows are claimed (see
 * commitSleepChunk), so an interrupted call leaves those rows eligible for the next pass.
 */
async function sleepCore(
	beam: BeamMemoryState,
	dryRun: boolean,
	summarize: (beam: BeamMemoryState, source: string, chunk: SleepChunk) => Promise<SleepSummaryResult>,
): Promise<SleepResult> {
	const rows = eligibleWorkingRows(beam, sourceSession(beam));
	if (rows.length === 0) return noEligibleSleep(dryRun);
	const totals = newSleepTotals();
	for (const plan of planSleepChunks(beam, rows)) {
		// Dry runs never call the model; they count the chunks a real pass would summarize.
		const summary = dryRun
			? deterministicSleepSummary(beam, plan.source, plan.chunk)
			: await summarize(beam, plan.source, plan.chunk);
		applySleepChunk(beam, plan, summary, dryRun, totals);
	}
	return finishSleep(beam, dryRun, totals);
}

export function sleepAsync(beam: BeamMemoryState, dryRun = false): Promise<SleepResult> {
	return sleepCore(beam, dryRun, buildLlmSleepSummary);
}

function listSleepSessions(beam: BeamMemoryState): Row[] {
	const ttl = beam.config?.workingMemoryTtlHours ?? 24;
	const cutoff = cutoffIso(Math.floor(ttl / 2), 60 * 60 * 1000);
	return asRows(
		beam.db
			.query(
				`SELECT session_id, COUNT(*) AS eligible FROM working_memory
		 WHERE timestamp < ? AND consolidated_at IS NULL GROUP BY session_id ORDER BY MIN(timestamp) ASC`,
			)
			.all(cutoff),
	);
}

function sessionSleepBeam(beam: BeamMemoryState, sessionId: string): BeamMemoryState {
	const scoped = Object.create(Object.getPrototypeOf(beam)) as BeamMemoryState;
	Object.assign(scoped, beam, { sessionId, channelId: sessionId });
	return scoped;
}

function tagSessionResult(result: Row, sessionId: string, eligible: unknown): Row {
	result.session_id = sessionId;
	result.eligible = eligible;
	return result;
}

function noSleepSessions(dryRun: boolean): SleepResult {
	return {
		dry_run: dryRun,
		status: "no_op",
		message: "No old working memories to consolidate",
		sessions_scanned: 0,
		sessions_consolidated: 0,
		items_consolidated: 0,
		summaries_created: 0,
		llm_used: 0,
		errors: 0,
		session_results: [],
	};
}

function sleepAllSessionsResult(
	beam: BeamMemoryState,
	dryRun: boolean,
	sessions: readonly Row[],
	results: Row[],
): SleepResult {
	let items = 0;
	let summaries = 0;
	let consolidated = 0;
	let llmSessions = 0;
	const methods = new Set<string>();
	for (const result of results) {
		if (result.status === "consolidated" || result.status === "dry_run") consolidated++;
		items += Number(result.items_consolidated ?? 0);
		summaries += Number(result.summaries_created ?? 0);
		// No-op sessions summarized nothing, so they count toward neither method.
		if (typeof result.method === "string") {
			methods.add(result.method);
			if (result.method === "llm" || result.method === "mixed") llmSessions++;
		}
	}
	const method = methods.size === 0 ? "verbatim" : methods.size === 1 ? [...methods][0] : "mixed";
	const degradation = degradeEpisodic(beam, dryRun);
	return {
		dry_run: dryRun,
		status: dryRun ? "dry_run" : items > 0 ? "consolidated" : "no_op",
		sessions_scanned: sessions.length,
		sessions_consolidated: consolidated,
		items_consolidated: items,
		summaries_created: summaries,
		llm_used: llmSessions > 0 ? 1 : 0,
		method,
		errors: 0,
		error_details: [],
		session_results: results,
		degradation,
		original_session: beam.sessionId,
	};
}

export function sleepAllSessions(beam: BeamMemoryState, dryRun = false): SleepResult {
	const sessions = listSleepSessions(beam);
	if (sessions.length === 0) return noSleepSessions(dryRun);
	const results: Row[] = [];
	for (const row of sessions) {
		const sessionId = rowValue(row, "session_id") ?? "default";
		const result = sleep(sessionSleepBeam(beam, sessionId), dryRun) as Row;
		results.push(tagSessionResult(result, sessionId, row.eligible));
	}
	return sleepAllSessionsResult(beam, dryRun, sessions, results);
}

export async function sleepAllSessionsAsync(beam: BeamMemoryState, dryRun = false): Promise<SleepResult> {
	const sessions = listSleepSessions(beam);
	if (sessions.length === 0) return noSleepSessions(dryRun);
	const results: Row[] = [];
	for (const row of sessions) {
		const sessionId = rowValue(row, "session_id") ?? "default";
		const result = (await sleepAsync(sessionSleepBeam(beam, sessionId), dryRun)) as Row;
		results.push(tagSessionResult(result, sessionId, row.eligible));
	}
	return sleepAllSessionsResult(beam, dryRun, sessions, results);
}
export function getConsolidationLog(beam: BeamMemoryState, limit = 10): Row[] {
	return asRows(
		beam.db
			.query(
				`SELECT id, session_id, items_consolidated, summary_preview, created_at
		 FROM consolidation_log WHERE session_id = ? ORDER BY created_at DESC LIMIT ?`,
			)
			.all(sourceSession(beam), limit),
	);
}
