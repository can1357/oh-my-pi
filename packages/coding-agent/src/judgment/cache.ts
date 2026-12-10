/**
 * Local answer cache for native System One judgments (TypeSafe jev, directly
 * or through OpenRouter).
 *
 * Every request decomposes into its parts: the state it evaluated, one oracle
 * row per question answered about that state, and one usage row per billed
 * provider request. Questions are answered independently of their siblings,
 * so a later request that re-asks any question about an identical state under
 * the same model is answered locally for free, and only its unanswered
 * questions reach the provider.
 *
 * ```text
 * states  (id = sha256(canonical state JSON), state)
 * oracle  (id, state → states.id, model, name, type, instruction, criteria, answer)
 *         UNIQUE (state, model, name, type, instruction, criteria)
 * usage   (id, state → states.id, results = JSON [oracle.id…], provider, model, tokens, price)
 * ```
 */
import type { Database, Statement } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	type Answer,
	idMap,
	type JudgmentRequest,
	type JudgmentResult,
	type Question,
	type Questions,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { isEmbeddedImageContent } from "@oh-my-pi/pi-ai/images/shared";
import {
	checkpointWal,
	getDbBusyTimeoutMs,
	getJudgmentCacheDbPath,
	isBunTestRuntime,
	isSqliteBusyError,
	logger,
	openSqliteDatabaseSync,
	postmortem,
	stableStringifyJson,
} from "@oh-my-pi/pi-utils";

const NO_LOCK_WAIT = "PRAGMA busy_timeout = 0";
const SCHEMA = `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS states (
	id TEXT PRIMARY KEY,
	state TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oracle (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	state TEXT NOT NULL REFERENCES states(id),
	model TEXT NOT NULL,
	name TEXT NOT NULL,
	type TEXT NOT NULL,
	instruction TEXT NOT NULL,
	criteria TEXT NOT NULL,
	answer TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	UNIQUE (state, model, name, type, instruction, criteria)
);
CREATE TABLE IF NOT EXISTS usage (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	state TEXT NOT NULL REFERENCES states(id),
	results TEXT NOT NULL,
	provider TEXT NOT NULL,
	model TEXT NOT NULL,
	input_tokens INTEGER NOT NULL,
	output_tokens INTEGER NOT NULL,
	price REAL NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_state ON usage(state);
`;

/** Cached answers for one request, plus the state identity {@link JudgmentCache.record} reuses. */
export interface CachedAnswers {
	/** `sha256` of canonical state JSON or the namespaced multimodal identity. */
	stateId: string;
	/** Canonical state JSON or a digest-only image envelope, stored once per identity. */
	state: string;
	/** Answers already known for the request's questions, keyed by question id. */
	answers: Record<string, Answer>;
}

interface QuestionKey {
	name: string;
	type: string;
	instruction: string;
	criteria: string;
}

function questionKey(name: string, question: Question): QuestionKey {
	return {
		name,
		type: question.type,
		instruction: question.instructions,
		// `null`, not SQL NULL: NULLs never collide under UNIQUE, which would let duplicates in. A box
		// question's `image` stays local (answers are cached as measured on the sent image), so it is no key.
		criteria: stableStringifyJson(question.type === "box" ? null : (question.criteria ?? null)),
	};
}

function cacheStateIdentity(request: JudgmentRequest): string {
	const state = stableStringifyJson(request.state);
	if (!request.images?.length) return state;

	const images = request.images.map(image => {
		if (!isEmbeddedImageContent(image)) {
			throw new AIError.ValidationError("Judgment cache images must be valid embedded image content");
		}
		return {
			// The wire lowercases MIME types, so case variants of one image share an answer.
			mimeType: image.mimeType.toLowerCase(),
			digest: new Bun.CryptoHasher("sha256").update(Buffer.from(image.data, "base64")).digest("hex"),
			detail: image.detail ?? "auto",
		};
	});
	return `multimodal-judgment-cache-v1:${stableStringifyJson({ state, images })}`;
}

/** `request`'s state identity text and its `sha256`, the `states.id` its answers are cached under. */
function stateKey(request: JudgmentRequest): Pick<CachedAnswers, "state" | "stateId"> {
	const state = cacheStateIdentity(request);
	return { state, stateId: new Bun.CryptoHasher("sha256").update(state).digest("hex") };
}

/**
 * The `states.id` `request`'s answers are cached under: the reference a journaled judgment keeps
 * instead of the state text.
 * @throws {AIError.ValidationError} when an image is not valid embedded image content.
 */
export function judgmentStateId(request: JudgmentRequest): string {
	return stateKey(request).stateId;
}

function unixSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

let shared: JudgmentCache | null | undefined;

/**
 * Process-wide cache at {@link getJudgmentCacheDbPath}, opened on first use
 * and closed at exit. `undefined` when the database cannot be opened (the
 * failure is logged once and judgments proceed uncached) and under the test
 * runner, where mocked answers must never persist into or be served from the
 * user's cache; tests inject {@link JudgmentCache.open} explicitly.
 */
export function sharedJudgmentCache(): JudgmentCache | undefined {
	if (isBunTestRuntime()) return undefined;
	if (shared === undefined) {
		try {
			const cache = JudgmentCache.open();
			postmortem.register("judgment-cache", () => cache.close(), { exitOnly: true });
			shared = cache;
		} catch (error) {
			logger.warn("judgment cache unavailable; judgments run uncached", { error: String(error) });
			shared = null;
		}
	}
	return shared ?? undefined;
}

/** SQLite store of native judgment answers and the billed requests that produced them. */
export class JudgmentCache {
	readonly #db: Database;
	readonly #writeBusyTimeout = `PRAGMA busy_timeout = ${getDbBusyTimeoutMs()}`;
	readonly #answer: Statement<{ answer: string }, [string, string, string, string, string, string]>;
	readonly #insertState: Statement<unknown, [string, string, number]>;
	readonly #upsertOracle: Statement<{ id: number }, [string, string, string, string, string, string, string, number]>;
	readonly #insertUsage: Statement<unknown, [string, string, string, string, number, number, number, number]>;

	private constructor(db: Database) {
		this.#db = db;
		db.run(SCHEMA);
		this.#answer = db.prepare(
			"SELECT answer FROM oracle WHERE state = ? AND model = ? AND name = ? AND type = ? AND instruction = ? AND criteria = ?",
		);
		this.#insertState = db.prepare("INSERT OR IGNORE INTO states (id, state, created_at) VALUES (?, ?, ?)");
		this.#upsertOracle = db.prepare(`
INSERT INTO oracle (state, model, name, type, instruction, criteria, answer, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (state, model, name, type, instruction, criteria)
DO UPDATE SET answer = excluded.answer, created_at = excluded.created_at
RETURNING id`);
		this.#insertUsage = db.prepare(`
INSERT INTO usage (state, results, provider, model, input_tokens, output_tokens, price, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
		// SQLite's busy handler sleeps on the calling thread. An optional cache hit isn't worth
		// freezing the UI; retain the normal contention timeout only while recording billed answers.
		db.run(NO_LOCK_WAIT);
	}

	/**
	 * Open (creating if needed) the cache at `dbPath`, quarantining a corrupt store once.
	 * @throws when the directory or database cannot be created.
	 */
	static open(dbPath: string = getJudgmentCacheDbPath()): JudgmentCache {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		return openSqliteDatabaseSync(dbPath, db => new JudgmentCache(db), { recoverCorruption: true });
	}

	/**
	 * Answers already recorded for `request`'s questions under `model`. Best-effort:
	 * a database failure is logged and reported as no cached answers. Invalid image
	 * input is rejected before the best-effort database lookup.
	 */
	lookup(model: string, request: JudgmentRequest): CachedAnswers {
		const { state, stateId } = stateKey(request);
		const answers: Record<string, Answer> = idMap();
		try {
			for (const name in request.questions) {
				const key = questionKey(name, request.questions[name]);
				const row = this.#answer.get(stateId, model, key.name, key.type, key.instruction, key.criteria);
				if (row) answers[name] = JSON.parse(row.answer);
			}
		} catch (error) {
			if (isSqliteBusyError(error)) logger.debug("judgment cache busy; treating lookup as a miss");
			else logger.warn("judgment cache lookup failed", { error: String(error) });
			return { stateId, state, answers: idMap() };
		}
		return { stateId, state, answers };
	}

	/**
	 * Record one billed request: its state, one oracle row per question it
	 * answered, and a usage row linking them to the price paid. Best-effort:
	 * failures are logged and never surface to the judgment.
	 */
	record(model: string, cached: CachedAnswers, questions: Questions, result: JudgmentResult): void {
		const now = unixSeconds();
		try {
			this.#db.run(this.#writeBusyTimeout);
			this.#db.transaction(() => {
				this.#insertState.run(cached.stateId, cached.state, now);
				const results: number[] = [];
				for (const name in questions) {
					const key = questionKey(name, questions[name]);
					const row = this.#upsertOracle.get(
						cached.stateId,
						model,
						key.name,
						key.type,
						key.instruction,
						key.criteria,
						JSON.stringify(result.answers[name]),
						now,
					);
					if (row) results.push(row.id);
				}
				this.#insertUsage.run(
					cached.stateId,
					JSON.stringify(results),
					result.provider,
					result.model,
					result.usage.input,
					result.usage.output,
					result.usage.cost.total,
					now,
				);
			})();
		} catch (error) {
			logger.warn("judgment cache write failed", { error: String(error) });
		} finally {
			this.#db.run(NO_LOCK_WAIT);
		}
	}

	/** Checkpoint and close the database; the cache must not be used afterwards. */
	close(): void {
		checkpointWal(this.#db);
		this.#db.close();
	}
}
