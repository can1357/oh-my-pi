/**
 * Local answer cache for native judgments.
 *
 * Every request decomposes into its parts: the state (and media identity) it
 * evaluated, one answer row per question answered about that input, and one
 * usage row per billed provider request. Text-only requests keep canonical
 * JSON keys; inline-image-only requests keep `multimodal-judgment-cache-v1:`;
 * general multimodal requests (audio, video, documents, resolutions, blobs, or
 * media-only inputs) hash under `multimodal-judgment-cache-v2:`.
 *
 * Requests containing external URIs bypass persistent answer caching (remote
 * URLs may be mutable or expiring) while still producing a privacy-safe hash
 * for the session usage journal.
 */
import type { Database, Statement } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	type Answer,
	type CanonicalJudgmentRequest,
	hashBlobSha256,
	hasJudgmentState,
	idMap,
	type JudgmentMedia,
	type JudgmentRequest,
	type JudgmentResult,
	normalizeJudgmentRequest,
	type Question,
	type Questions,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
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
import { initializeJudgmentCache } from "./cache-schema";

const NO_LOCK_WAIT = "PRAGMA busy_timeout = 0";
let maintenancePinged = false;

/** Cached answers for one request, plus the state identity {@link JudgmentCache.record} reuses. */
export interface CachedAnswers {
	/** `sha256` of canonical state JSON or the namespaced multimodal identity. */
	stateId: string;
	/** Canonical state JSON or a digest-only multimodal envelope, stored once per identity. */
	state: string;
	/** Answers already known for the request's questions, keyed by question id. */
	answers: Record<string, Answer>;
	/** False when the request carries mutable/external URIs and must not read or write cached answers. */
	cacheable?: boolean;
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

class InternedIds<Parts extends string[]> {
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

	find(...parts: Parts): number | undefined {
		return this.#find.get(...parts)?.id;
	}

	intern(...parts: Parts): number {
		return (this.#find.get(...parts) ?? this.#insert.get(...parts)!).id;
	}
}

/** Wire-level metadata projection flags used to build provider-accurate cache identities. */
export interface JudgmentCacheIdentityOptions {
	/** Wire ignores per-image `detail` metadata (project to `"auto"`). */
	ignoresImageDetail?: boolean;
	/** Wire forwards document `filename` metadata (include in document cache identity). */
	forwardsDocumentFilename?: boolean;
	signal?: AbortSignal;
}

function isLegacyInlineImageOnly(canonical: CanonicalJudgmentRequest): boolean {
	if (!hasJudgmentState(canonical.state)) return false;
	if (canonical.ordering === "ordered") return false;
	if (canonical.media.length === 0) return false;
	return canonical.media.every(
		item => item.type === "image" && item.data !== undefined && item.resolution === undefined,
	);
}

function hashSyncData(data: string): string {
	return new Bun.CryptoHasher("sha256").update(Buffer.from(data, "base64")).digest("hex");
}

function descriptorForMediaItem(
	item: JudgmentMedia,
	digest: string,
	options: JudgmentCacheIdentityOptions,
): Record<string, unknown> {
	const effectiveDetail =
		item.type === "image" ? ((options.ignoresImageDetail ? undefined : item.detail) ?? "auto") : undefined;
	return {
		type: item.type,
		mimeType: item.mimeType,
		digest,
		...(effectiveDetail !== undefined ? { detail: effectiveDetail } : {}),
		...("resolution" in item && item.resolution !== undefined ? { resolution: item.resolution } : {}),
		...(item.type === "document" && item.processing !== undefined ? { processing: item.processing } : {}),
		...(options.forwardsDocumentFilename === true && item.type === "document" && item.filename !== undefined
			? { filename: item.filename }
			: {}),
	};
}

function buildStateIdentityFromDigests(
	canonical: CanonicalJudgmentRequest,
	digests: readonly string[],
	options: JudgmentCacheIdentityOptions,
): { state: string; stateId: string; cacheable: boolean } {
	const { media } = canonical;
	if (media.length === 0) {
		const state = stableStringifyJson(canonical.state ?? null);
		return {
			state,
			stateId: new Bun.CryptoHasher("sha256").update(state).digest("hex"),
			cacheable: true,
		};
	}

	const cacheable = media.every(item => item.uri === undefined);

	if (isLegacyInlineImageOnly(canonical)) {
		const stateJson = stableStringifyJson(canonical.state);
		const images = media.map((item, idx) => ({
			mimeType: item.mimeType,
			digest: digests[idx],
			detail: item.type === "image" ? ((options.ignoresImageDetail ? undefined : item.detail) ?? "auto") : "auto",
		}));
		const identity = `multimodal-judgment-cache-v1:${stableStringifyJson({ state: stateJson, images })}`;
		return {
			state: identity,
			stateId: new Bun.CryptoHasher("sha256").update(identity).digest("hex"),
			cacheable,
		};
	}

	const multiModalityOrdered = canonical.ordering === "ordered" && new Set(media.map(item => item.type)).size > 1;
	const envelope = {
		state: hasJudgmentState(canonical.state) ? stableStringifyJson(canonical.state) : null,
		media: media.map((item, idx) => descriptorForMediaItem(item, digests[idx], options)),
		...(multiModalityOrdered ? { ordering: "ordered" } : {}),
	};
	const identity = `multimodal-judgment-cache-v2:${stableStringifyJson(envelope)}`;
	return {
		state: identity,
		stateId: new Bun.CryptoHasher("sha256").update(identity).digest("hex"),
		cacheable,
	};
}

function stateKeySync(
	request: JudgmentRequest | CanonicalJudgmentRequest,
	options: JudgmentCacheIdentityOptions = {},
): { state: string; stateId: string; cacheable: boolean } {
	const canonical = normalizeJudgmentRequest(request);
	const digests = canonical.media.map(item => {
		if (item.data !== undefined) return hashSyncData(item.data);
		if (item.uri !== undefined) {
			return `uri:${new Bun.CryptoHasher("sha256").update(item.uri).digest("hex")}`;
		}
		throw new AIError.ValidationError(
			"Judgment cache sync identity requires inline data or URI; use lookupAsync for Blobs",
		);
	});
	return buildStateIdentityFromDigests(canonical, digests, options);
}

/** Async state identity supporting inline base64, URIs, and streaming `Blob` hashing. */
export async function judgmentStateKeyAsync(
	request: JudgmentRequest | CanonicalJudgmentRequest,
	options: JudgmentCacheIdentityOptions = {},
): Promise<{ state: string; stateId: string; cacheable: boolean }> {
	const canonical = normalizeJudgmentRequest(request);
	const digests = await Promise.all(
		canonical.media.map(async item => {
			if (item.data !== undefined) return hashSyncData(item.data);
			if (item.blob !== undefined) return hashBlobSha256(item.blob, options.signal);
			return `uri:${new Bun.CryptoHasher("sha256").update(item.uri).digest("hex")}`;
		}),
	);
	return buildStateIdentityFromDigests(canonical, digests, options);
}

/**
 * The `judgment_state.hash` `request`'s answers are cached under: the reference a journaled judgment keeps
 * instead of the state text.
 * @throws {AIError.ValidationError} when an attachment is malformed or is a `Blob` (use `judgmentStateKeyAsync`).
 */
export function judgmentStateId(
	request: JudgmentRequest | CanonicalJudgmentRequest,
	options: JudgmentCacheIdentityOptions = {},
): string {
	return stateKeySync(request, options).stateId;
}

function unixSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

let shared: JudgmentCache | null | undefined;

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
	readonly #readAnswers: (
		stateId: string,
		model: string,
		questions: Questions,
		answers: Record<string, Answer>,
	) => void;
	readonly #insertState: Statement<{ id: number }, [string, Uint8Array, number]>;
	readonly #upsertAnswer: Statement<{ id: number }, [number, number, number, string, number]>;
	readonly #insertUsage: Statement<unknown, [number, string, string, string, number, number, number, number]>;

	private constructor(db: Database) {
		this.#db = db;
		initializeJudgmentCache(db);
		this.#models = new InternedIds(db, "judgment_model", ["name"]);
		this.#questions = new InternedIds(db, "judgment_question", ["name", "type", "instruction", "criteria"]);
		this.#state = db.prepare("SELECT id FROM judgment_state WHERE hash=unhex(?)");
		const answer = db.prepare<
			{ answer: string },
			[number, number, ...QuestionKey]
		>(`SELECT answer FROM judgment_answer
 WHERE state=? AND model=? AND question=(SELECT id FROM judgment_question WHERE (name,type,instruction,criteria)=(?,?,?,?))`);
		this.#readAnswers = db.transaction(
			(stateId: string, model: string, questions: Questions, answers: Record<string, Answer>) => {
				const state = this.#state.get(stateId);
				const modelId = state && this.#models.find(model);
				if (!state || modelId == null) return;
				for (const name in questions) {
					const row = answer.get(state.id, modelId, ...questionKey(name, questions[name]));
					if (row) answers[name] = JSON.parse(row.answer);
				}
			},
		);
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
		db.run(NO_LOCK_WAIT);
	}

	static open(dbPath: string = getJudgmentCacheDbPath()): JudgmentCache {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		return openSqliteDatabaseSync(
			dbPath,
			db => {
				const cache = new JudgmentCache(db);
				if (!maintenancePinged && !isBunTestRuntime()) {
					maintenancePinged = true;
					pingJudgmentDaemon(path.resolve(dbPath)).catch(error =>
						logger.debug("judgment cache: maintenance ping failed", { error: String(error) }),
					);
				}
				return cache;
			},
			{ recoverCorruption: true },
		);
	}

	#readWithKey(
		model: string,
		key: { state: string; stateId: string; cacheable: boolean },
		questions: Questions,
	): CachedAnswers {
		const answers: Record<string, Answer> = idMap();
		if (!key.cacheable) {
			return { stateId: key.stateId, state: key.state, answers, cacheable: false };
		}
		try {
			this.#readAnswers(key.stateId, model, questions, answers);
		} catch (error) {
			if (isSqliteBusyError(error)) logger.debug("judgment cache busy; treating lookup as a miss");
			else logger.warn("judgment cache lookup failed", { error: String(error) });
			return { stateId: key.stateId, state: key.state, answers: idMap(), cacheable: true };
		}
		return { stateId: key.stateId, state: key.state, answers, cacheable: true };
	}

	/** Synchronous lookup for text and inline-base64 requests. */
	lookup(
		model: string,
		request: JudgmentRequest | CanonicalJudgmentRequest,
		options?: JudgmentCacheIdentityOptions,
	): CachedAnswers {
		return this.#readWithKey(model, stateKeySync(request, options), request.questions);
	}

	/** Async lookup supporting streaming `Blob` hashing alongside inline media and URIs. */
	async lookupAsync(
		model: string,
		request: JudgmentRequest | CanonicalJudgmentRequest,
		options?: JudgmentCacheIdentityOptions,
	): Promise<CachedAnswers> {
		const key = await judgmentStateKeyAsync(request, options);
		return this.#readWithKey(model, key, request.questions);
	}

	/** Record one billed request; skipped silently when `cached.cacheable === false`. */
	record(model: string, cached: CachedAnswers, questions: Questions, result: JudgmentResult): void {
		if (cached.cacheable === false) return;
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
			logger.warn("judgment cache write failed", { error: String(error) });
		} finally {
			this.#db.run(NO_LOCK_WAIT);
		}
	}

	close(): void {
		checkpointWal(this.#db);
		this.#db.close();
	}
}
