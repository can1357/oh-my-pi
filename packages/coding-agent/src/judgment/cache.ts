/**
 * Local answer cache for native System One judgments (TypeSafe jev, directly
 * or through OpenRouter).
 *
 * Every request decomposes into its parts: the state it evaluated, one answer
 * row per question answered about that state, and one usage row per billed
 * provider request. Questions are answered independently of their siblings,
 * so a later request that re-asks any question about an identical state under
 * the same model is answered locally for free, and only its unanswered
 * questions reach the provider.
 *
 * ```text
 * judgment_state    (id, hash = sha256(canonical state), content = zstd(canonical state), created_at)
 * judgment_model    (id, name)
 * judgment_question (id, name, type, instruction, criteria)
 * judgment_answer   (id, state, model, question, answer, created_at), UNIQUE(state, model, question)
 * judgment_usage    (id, state, results = JSON [judgment_answer.id…], provider, model, tokens, price)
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

import { pingJudgmentDaemon } from "../daemon/modules/judgment";
import { hasLegacyJudgmentTables, initializeJudgmentCache, interruptedJudgmentMigration } from "./cache-schema";

const NO_LOCK_WAIT = "PRAGMA busy_timeout = 0";
let migrationPinged = false;

/** Cached answers for one request, plus the state identity {@link JudgmentCache.record} reuses. */
export interface CachedAnswers {
	/** `sha256` of canonical state JSON or the namespaced multimodal identity. */
	stateId: string;
	/** Canonical state JSON or a digest-only image envelope, stored once per identity. */
	state: string;
	/** Answers already known for the request's questions, keyed by question id. */
	answers: Record<string, Answer>;
}

type QuestionKey = [name: string, type: string, instruction: string, criteria: string];

function questionKey(name: string, question: Question): QuestionKey {
	// `null`, not SQL NULL: NULLs never collide under UNIQUE. A box question's local `image` isn't a key.
	return [
		name,
		question.type,
		question.instructions,
		stableStringifyJson(question.type === "box" ? null : (question.criteria ?? null)),
	];
}

/** Dimension IDs are immutable and append-only. Never cache misses; another connection can intern one. */
class InternedIds<Parts extends string[]> {
	readonly #ids = new Map<string, number>();
	readonly #find: Statement<{ id: number }, string[]>;
	readonly #insert: Statement<{ id: number }, string[]>;

	constructor(db: Database, table: string, columns: string[]) {
		this.#find = db.prepare<{ id: number }, string[]>(
			`SELECT id FROM ${table} WHERE ${columns.map(c => `${c}=?`).join(" AND ")}`,
		);
		this.#insert = db.prepare<{ id: number }, string[]>(
			`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")}) RETURNING id`,
		);
	}

	/** The id of `parts`, or undefined when no row holds them yet. */
	find(...parts: Parts): number | undefined {
		const key = internKey(parts);
		const known = this.#ids.get(key);
		if (known !== undefined) return known;
		const row = this.#find.get(...parts);
		return row ? this.#remember(key, row.id) : undefined;
	}

	/** The id of `parts`, inserting their row when none holds them. */
	intern(...parts: Parts): number {
		const key = internKey(parts);
		const known = this.#ids.get(key);
		if (known !== undefined) return known;
		// `RETURNING` always yields the inserted row.
		const row = this.#find.get(...parts) ?? this.#insert.get(...parts)!;
		return this.#remember(key, row.id);
	}

	#remember(key: string, id: number): number {
		// Rendered instructions can be unique to a task. Don't retain every one for a long session.
		if (this.#ids.size >= 1024) this.#ids.clear();
		this.#ids.set(key, id);
		return id;
	}

	rollback(): void {
		this.#ids.clear();
	}
}

function internKey(parts: string[]): string {
	return parts.length === 1 ? parts[0]! : JSON.stringify(parts);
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

/** `request`'s state identity text and its `sha256`, the `judgment_state.hash` its answers are cached under. */
function stateKey(request: JudgmentRequest): Pick<CachedAnswers, "state" | "stateId"> {
	const state = cacheStateIdentity(request);
	return { state, stateId: new Bun.CryptoHasher("sha256").update(state).digest("hex") };
}

/**
 * The `judgment_state.hash` `request`'s answers are cached under: the reference a journaled judgment keeps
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
	readonly #models: InternedIds<[string]>;
	readonly #questions: InternedIds<QuestionKey>;
	readonly #state: Statement<{ id: number }, [string]>;
	readonly #answer: Statement<{ answer: string }, [number, number, number]>;
	readonly #insertState: Statement<{ id: number }, [string, Uint8Array, number]>;
	readonly #upsertAnswer: Statement<{ id: number }, [number, number, number, string, number]>;
	readonly #insertUsage: Statement<unknown, [number, string, string, string, number, number, number, number]>;

	private constructor(db: Database) {
		this.#db = db;
		initializeJudgmentCache(db);
		this.#models = new InternedIds(db, "judgment_model", ["name"]);
		this.#questions = new InternedIds(db, "judgment_question", ["name", "type", "instruction", "criteria"]);
		this.#state = db.prepare("SELECT id FROM judgment_state WHERE hash=unhex(?)");
		this.#answer = db.prepare("SELECT answer FROM judgment_answer WHERE state=? AND model=? AND question=?");
		this.#insertState = db.prepare(
			"INSERT INTO judgment_state (hash,content,created_at) VALUES (unhex(?),?,?) RETURNING id",
		);
		this.#upsertAnswer = db.prepare(`
INSERT INTO judgment_answer (state, model, question, answer, created_at) VALUES (?, ?, ?, ?, ?)
ON CONFLICT (state, model, question) DO UPDATE SET answer=excluded.answer, created_at=excluded.created_at
RETURNING id`);
		this.#insertUsage = db.prepare(`
INSERT INTO judgment_usage (state, results, provider, model, input_tokens, output_tokens, price, created_at)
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
		return openSqliteDatabaseSync(
			dbPath,
			db => {
				const cache = new JudgmentCache(db);
				if (!migrationPinged && !isBunTestRuntime()) {
					// Pin one read snapshot: the daemon can finish and drop v1 between the two probes.
					try {
						if (
							db.transaction(
								() =>
									interruptedJudgmentMigration(db) ||
									(hasLegacyJudgmentTables(db) && db.query("SELECT 1 FROM states LIMIT 1").get() !== null),
							)()
						) {
							migrationPinged = true;
							pingJudgmentDaemon(path.resolve(dbPath)).catch(error =>
								logger.debug("judgment cache: migration ping failed", { error: String(error) }),
							);
						}
					} catch (error) {
						logger.debug("judgment cache: legacy probe failed", { error: String(error) });
					}
				}
				return cache;
			},
			{ recoverCorruption: true },
		);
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
			const stateRow = this.#state.get(stateId);
			const modelId = stateRow && this.#models.find(model);
			if (stateRow && modelId != null) {
				for (const name in request.questions) {
					const question = this.#questions.find(...questionKey(name, request.questions[name]));
					if (question === undefined) continue;
					const row = this.#answer.get(stateRow.id, modelId, question);
					if (row) answers[name] = JSON.parse(row.answer);
				}
			}
		} catch (error) {
			if (isSqliteBusyError(error)) logger.debug("judgment cache busy; treating lookup as a miss");
			else logger.warn("judgment cache lookup failed", { error: String(error) });
			return { stateId, state, answers: idMap() };
		}
		return { stateId, state, answers };
	}

	/**
	 * Record one billed request: its state, one answer row per question it
	 * answered, and a usage row linking them to the price paid. Best-effort:
	 * failures are logged and never surface to the judgment.
	 */
	record(model: string, cached: CachedAnswers, questions: Questions, result: JudgmentResult): void {
		const now = unixSeconds();
		try {
			this.#db.run(this.#writeBusyTimeout);
			this.#db
				.transaction(() => {
					const state =
						this.#state.get(cached.stateId) ??
						this.#insertState.get(cached.stateId, Bun.zstdCompressSync(cached.state, { level: 3 }), now)!;
					const modelId = this.#models.intern(model);
					const results: number[] = [];
					for (const name in questions) {
						const row = this.#upsertAnswer.get(
							state.id,
							modelId,
							this.#questions.intern(...questionKey(name, questions[name])),
							JSON.stringify(result.answers[name]),
							now,
						);
						if (row) results.push(row.id);
					}
					this.#insertUsage.run(
						state.id,
						JSON.stringify(results),
						result.provider,
						result.model,
						result.usage.input,
						result.usage.output,
						result.usage.cost.total,
						now,
					);
				})
				.immediate();
		} catch (error) {
			// IDs interned by a rolled-back request may be reassigned to different rows.
			this.#models.rollback();
			this.#questions.rollback();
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
