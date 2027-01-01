import { summarizeHtmlErrorBody } from "@oh-my-pi/pi-ai/error";
import { decodeJwtPayload, jwtExpiryMs } from "@oh-my-pi/pi-ai/registry/engine/common";
import { getRetryAfterMsFromHeaders } from "@oh-my-pi/pi-ai/utils/retry-after";
import { STENCIL_SPOTLIGHT_MODELS, stencilCloudUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { CLIENT_IDENTITY, isRecord, logger, USER_AGENT, withFileLock } from "@oh-my-pi/pi-utils";
import { MAX_SPOTLIGHT_BODY_BYTES, STENCIL_CLIENT_HEADER, STENCIL_SESSION_HEADER } from "@oh-my-pi/pi-wire";
import type { AgentStorageApi } from "../session/agent-storage";
import type { AuthStorage } from "../session/auth-storage";
import { StencilCredential } from "../stencil/credential";
import type { SpotlightThinking } from "./types";

/** The access endpoint does not wait for a model. */
const ACCESS_TIMEOUT_MS = 5_000;
/** Retry inconclusive access checks at most once per minute across sessions and processes. */
const ACCESS_RETRY_MS = 60_000;
/** How long a refusal of the account (403 `waitlisted`/`forbidden`, or a 402) stands before it asks again. */
export const DENIED_BACKOFF_MS = 6 * 60 * 60_000;
/**
 * A 402 (no usable plan, no credit, past due) ends when the account pays, so it is re-checked with a bodyless GET
 * this often while Spotlight is wanted, instead of waiting out {@link DENIED_BACKOFF_MS}.
 */
export const PLAN_RECHECK_MS = 60_000;
/** How long a 200 stands for a credential without an expiry (an API key); a login token's stands until it expires. */
const GRANTED_TTL_MS = 6 * 60 * 60_000;
/** agent.db cache key prefix of {@link CachedAccess} rows. */
const ACCESS_CACHE_PREFIX = "spotlight_access:";
/** Pause after a 429 or 503 that names no usable `Retry-After`. */
const BUSY_BACKOFF_MS = 60_000;
/** Keep short ranking requests as ordinary JSON. */
const ZSTD_THRESHOLD_BYTES = 16 * 1024;

/** An answer that stands until `until`: requests in between fail with it instead of being sent. */
interface Pause {
	until: number;
	message: string;
	status: number;
	code: string | null;
}

/**
 * Cloud's standing answer, or a retry deadline for an inconclusive access check. A denial with `recheckAt` (a 402)
 * is asked again once that passes.
 */
type CachedAccess =
	| { access: "granted" | "unknown"; until: number }
	| ({ access: "denied"; recheckAt?: number } & Pause);

/** Whether `verdict` is a denial that payment can end and its re-check is due. */
function recheckDue(verdict: CachedAccess, now = Date.now()): boolean {
	return verdict.access === "denied" && verdict.recheckAt !== undefined && verdict.recheckAt <= now;
}

/**
 * Process-wide 429/503 pauses by endpoint, shared by every client (each session and subagent makes its own).
 * Account verdicts live in {@link CachedAccess} rows instead.
 */
const busy = new Map<string, Pause>();
/** Verdicts of clients without agent.db (isolated settings, embedders): this process only. */
const processVerdicts = new Map<string, CachedAccess>();
/** Single-flight checks per endpoint and account when no shared storage is configured. */
const processProbes = new Map<string, Promise<void>>();
/** Denials (endpoint and account) the user was already told about, so each is shown once per process. */
const deniedNoticed = new Set<string>();
/** The last {@link accountKey} computed: checks repeat with one credential, so its JWT decode and hash are reused. */
let lastAccountKey: { url: string; token: string; key: string } | undefined;

/**
 * How long a verdict read from agent.db is served from memory before re-reading, so another process's newer
 * verdict is still picked up promptly while repeated checks skip the sqlite read (and worker RPC).
 */
const STORED_VERDICT_MEMO_MS = 2_000;
const kSpotlightCache = Symbol("spotlight.cache");
interface SpotlightStorage extends AgentStorageApi {
	[kSpotlightCache]?: {
		verdicts: Map<string, { verdict: CachedAccess | undefined; readAt: number }>;
		probes: Map<string, Promise<void>>;
	};
}

function cacheFor(storage: SpotlightStorage) {
	return (storage[kSpotlightCache] ??= { verdicts: new Map(), probes: new Map() });
}

/**
 * Endpoint and account of a credential: a login token's `sub` (stable across refreshes), else the key itself. Hashed,
 * since it names an agent.db row and an API key must not land there.
 */
function accountKey(url: string, token: string): string {
	if (lastAccountKey && lastAccountKey.url === url && lastAccountKey.token === token) return lastAccountKey.key;
	const sub = decodeJwtPayload(token)?.sub;
	const key = Bun.hash(`${url}\n${typeof sub === "string" && sub ? sub : token}`).toString(36);
	lastAccountKey = { url, token, key };
	return key;
}

function parseVerdict(raw: string | null): CachedAccess | undefined {
	if (!raw) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!isRecord(parsed) || typeof parsed.until !== "number") return undefined;
	if (parsed.access === "granted" || parsed.access === "unknown") {
		return { access: parsed.access, until: parsed.until };
	}
	if (
		parsed.access === "denied" &&
		typeof parsed.message === "string" &&
		typeof parsed.status === "number" &&
		(typeof parsed.code === "string" || parsed.code === null)
	) {
		return {
			access: "denied",
			until: parsed.until,
			message: parsed.message,
			status: parsed.status,
			code: parsed.code,
			...(typeof parsed.recheckAt === "number" && { recheckAt: parsed.recheckAt }),
		};
	}
	return undefined;
}

/** The verdict standing for `key`: from agent.db when given (shared by every omp process), else this process's. */
function standingVerdict(
	key: string,
	storage: AgentStorageApi | null | undefined,
	options?: { fresh: true },
): CachedAccess | undefined {
	const now = Date.now();
	let verdict: CachedAccess | undefined;
	if (storage) {
		const memo = cacheFor(storage).verdicts;
		const hit = memo.get(key);
		if (!options?.fresh && hit && now - hit.readAt < STORED_VERDICT_MEMO_MS) {
			verdict = hit.verdict;
		} else {
			verdict = parseVerdict(storage.getCache(ACCESS_CACHE_PREFIX + key));
			memo.set(key, { verdict, readAt: now });
		}
	} else {
		verdict = processVerdicts.get(key);
	}
	return verdict && verdict.until > now ? verdict : undefined;
}

function recordVerdict(key: string, verdict: CachedAccess, storage: AgentStorageApi | null | undefined): void {
	if (storage) {
		storage.setCache(ACCESS_CACHE_PREFIX + key, JSON.stringify(verdict), Math.ceil(verdict.until / 1000));
		cacheFor(storage).verdicts.set(key, { verdict, readAt: Date.now() });
	} else processVerdicts.set(key, verdict);
}

/** What is known of a Stencil account's Spotlight access; see {@link spotlightAccess}. */
export type SpotlightAccess = "granted" | "denied" | "unknown";

/**
 * What is known of `token`'s Stencil account's Spotlight access at `url`, without asking: `granted` after a 200 (until
 * the login token expires, else {@link GRANTED_TTL_MS}), `denied` after a 403 `waitlisted`/`forbidden` or a 402
 * ({@link DENIED_BACKOFF_MS}), else `unknown`; a 402 whose re-check is due ({@link PLAN_RECHECK_MS}) is `unknown`
 * again, so callers probe it. With `storage` (agent.db) the verdict is the one every omp process shares; without,
 * this process's own.
 */
export function spotlightAccess(url: string, token: string, storage?: AgentStorageApi | null): SpotlightAccess {
	const verdict = standingVerdict(accountKey(url, token), storage);
	if (!verdict || recheckDue(verdict)) return "unknown";
	return verdict.access;
}

/** Drops a standing denial of `token`'s account at `url`, so its next request is sent. */
export function clearSpotlightDenial(url: string, token: string, storage?: AgentStorageApi | null): void {
	const key = accountKey(url, token);
	if (standingVerdict(key, storage)?.access === "denied") recordVerdict(key, { access: "unknown", until: 0 }, storage);
}

/**
 * What a non-200 answer says: Cloud's `{ error, message }`, else the text of whatever answered in Cloud's place. A
 * Cloudflare challenge or an HTML page (a firewall block, a proxy's error page) reduces to one line, tagged with its
 * `cf-ray` so the refusal can be found in Cloudflare's security events.
 */
function refusalOf(response: Response, text: string): { code: string | null; message: string } {
	try {
		const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
		return {
			code: typeof parsed.error === "string" ? parsed.error : null,
			message: typeof parsed.message === "string" ? parsed.message : text.slice(0, 300),
		};
	} catch {
		// Not Cloud's JSON: something in front of it answered.
	}
	const headers = response.headers;
	const message =
		headers.get("cf-mitigated") === "challenge"
			? "Cloudflare challenged the request"
			: (summarizeHtmlErrorBody(text, response.status, headers.get("content-type")) ?? text.slice(0, 300));
	const ray = headers.get("cf-ray");
	return { code: null, message: ray ? `${message} (cf-ray ${ray})` : message };
}

/** Spotlight's `state`: the conversation context sent with the output. */
export interface SpotlightState {
	/** The user turn. */
	task?: string;
	/** Earlier bash calls, shown with their output omitted. */
	commands?: string[];
	/** What the current assistant turn says before its call. */
	said?: string;
	/** The current turn's reasoning; also fills `{intent}` in probes. */
	intent?: string;
}

/** One ranking request: every question reads the same items after the same state. */
export interface SpotlightRequest {
	state: SpotlightState;
	/** The command whose output the items are. */
	source: string;
	/** Output items, one or more lines each; at most 1,048,576 prompt tokens per question (windowed server-side past 32K). */
	items: readonly string[];
	/** Question id → probe Spotlight scores each item's relevance under (1–32 questions). */
	questions: Readonly<Record<string, string>>;
	thinking?: SpotlightThinking;
}

/** Per-question item scores in [0, 1] (comparable within one request only), and what the request cost. */
export interface SpotlightReply {
	scores: Record<string, number[]>;
	inputTokens: number;
	/** `Stencil-Cost-Usd`: the charged list price (exempt accounts see the would-be price). */
	costUsd: number;
	ms: number;
	requestId: string | null;
}

/** A failed ranking: no credential, transport failure, timeout, or a non-200 answer. */
export class SpotlightError extends Error {
	constructor(
		message: string,
		/** HTTP status (including a locally enforced 413), or 0 for non-HTTP errors. */
		readonly status: number,
		/** The error code the service sent, if any. */
		readonly code: string | null,
	) {
		super(message);
		this.name = "SpotlightError";
	}
}

export interface SpotlightClientOptions {
	url?: string;
	model?: string;
	/** Budget of one {@link SpotlightClient.rank} call. */
	timeoutMs: number;
	credential?: StencilCredential;
	/** Whether this request is permitted by the active session's auxiliary-model policy. */
	allowRequest?: () => boolean;
	/** The agent session id sent with each request, read per request; omitted outside a session. */
	sessionId?: () => string | undefined;
	fetch?: typeof fetch;
	/** agent.db, where access verdicts ({@link spotlightAccess}) are shared by every omp process; omitted: this one's. */
	storage?: AgentStorageApi | null;
	/** Lock target shared by processes using this agent.db, held only during a fresh access check. */
	probeLockPath?: string;
}

/**
 * `POST /v1/spotlight` with the session's Stencil credential (`STENCIL_API_KEY`, else the stencil.so login, the
 * token `omp token stencil` prints). No retries: callers are inside a tool call and fall back to a rule instead.
 */
export class SpotlightClient {
	readonly url: string;
	readonly model: string;
	#timeoutMs: number;
	#credential: StencilCredential;
	/** The credential was created here, so close() releases its auth store; an injected one stays the caller's. */
	#ownsCredential: boolean;
	#fetch: typeof fetch;
	#allowRequest: () => boolean;
	#sessionId: (() => string | undefined) | undefined;
	#storage: AgentStorageApi | null | undefined;
	#probeLockPath: string | undefined;
	/** The last ranking found no credential; cleared once one resolves, so a later loss is reported again. */
	#credentialMissing = false;
	/**
	 * Called when a ranking finds no Stencil credential, once per loss: the first such ranking, then again only
	 * after a credential resolved in between.
	 */
	onCredentialMissing?: () => void;
	/**
	 * Called with Cloud's message when Cloud refuses the account Spotlight (403 `waitlisted`/`forbidden`, or a 402), once per
	 * process and account across every client: the first client with this set that meets the denial reports it.
	 */
	onAccessDenied?: (message: string) => void;

	constructor(options: SpotlightClientOptions) {
		this.url = options.url || stencilCloudUrl("/v1/spotlight");
		this.model = options.model || STENCIL_SPOTLIGHT_MODELS[0];
		this.#timeoutMs = options.timeoutMs;
		this.#credential = options.credential ?? new StencilCredential();
		this.#ownsCredential = options.credential === undefined;
		this.#fetch = options.fetch ?? fetch;
		this.#allowRequest = options.allowRequest ?? (() => true);
		this.#sessionId = options.sessionId;
		this.#storage = options.storage;
		this.#probeLockPath = options.probeLockPath;
	}

	/** The borrowed auth store of this client's credential, or `undefined` when it opens the default store. */
	get authStorage(): AuthStorage | undefined {
		return this.#credential.authStorage;
	}

	/**
	 * Ranks `request.items` for every question.
	 *
	 * @throws {SpotlightError} without a Stencil credential (status 0, code `no_credential`), on a transport failure
	 * or timeout (status 0), for any non-200 answer (its status and Cloud's error code), and for a reply that does not
	 * score every item of every question (status 200, code `bad_reply`). After a 403 `waitlisted`/`forbidden` or a 402
	 * (for {@link DENIED_BACKOFF_MS}, per account, in every process sharing `storage`) or a 429/503 (for its
	 * `Retry-After`), it rethrows that answer without sending anything; a 402 due for its re-check also starts a
	 * background access check, so the account's next ranking is sent once it has paid.
	 */
	async rank(request: SpotlightRequest, signal?: AbortSignal, timeoutMs = this.#timeoutMs): Promise<SpotlightReply> {
		if (!this.#allowRequest()) throw new SpotlightError("spotlight: disabled by model policy", 0, "policy");
		const token = await this.#credential.resolve();
		if (!token) {
			if (!this.#credentialMissing) {
				this.#credentialMissing = true;
				logger.warn("spotlight: no Stencil credential; shaping falls back to unranked rules until sign-in");
				this.onCredentialMissing?.();
			}
			throw new SpotlightError(StencilCredential.missingMessage, 0, "no_credential");
		}
		this.#credentialMissing = false;
		const pause = this.#activePause(token);
		if (pause) throw new SpotlightError(pause.message, pause.status, pause.code);
		return this.#post(token, request, signal, timeoutMs);
	}

	/**
	 * The pause this client's next request to `token`'s account falls in, if any; a denial in force is reported
	 * here too, for a client that did not meet it itself.
	 */
	#activePause(token: string): Pause | undefined {
		const key = accountKey(this.url, token);
		const verdict = standingVerdict(key, this.#storage);
		if (verdict?.access === "denied") {
			if (recheckDue(verdict)) void this.#probe(token, key);
			this.#reportDenied(key, verdict.message);
			return verdict;
		}
		const pause = busy.get(this.url);
		return pause && pause.until > Date.now() ? pause : undefined;
	}

	#reportDenied(key: string, message: string): void {
		if (!this.onAccessDenied || deniedNoticed.has(key)) return;
		deniedNoticed.add(key);
		this.onAccessDenied(message);
	}

	/** Holds a refusal that asking again would not change: of the account (hours), or 429/503 (Retry-After). */
	#pauseAfter(token: string, response: Response, message: string, code: string | null): void {
		const status = response.status;
		const pause = { message: `spotlight HTTP ${status}: ${message}`, status, code };
		// Cloud refused the account itself, which asking again does not change for hours: 403 `waitlisted`/`forbidden`
		// (no Stencil Cloud access, or a workspace nothing can pay Spotlight from), or any 402 (no usable plan, no
		// credit, or a plan past due).
		// A 402 is re-checked every PLAN_RECHECK_MS, so Spotlight returns soon after the account subscribes.
		if (status === 402 || (status === 403 && (code === "waitlisted" || code === "forbidden"))) {
			const key = accountKey(this.url, token);
			const now = Date.now();
			recordVerdict(
				key,
				{
					access: "denied",
					...pause,
					until: now + DENIED_BACKOFF_MS,
					...(status === 402 && { recheckAt: now + PLAN_RECHECK_MS }),
				},
				this.#storage,
			);
			logger.warn("spotlight: Stencil Cloud refused the account", { status, code });
			this.#reportDenied(key, message);
			return;
		}
		if (status !== 429 && status !== 503) return;
		const wait = Math.min(getRetryAfterMsFromHeaders(response.headers) ?? BUSY_BACKOFF_MS, DENIED_BACKOFF_MS);
		busy.set(this.url, { ...pause, until: Date.now() + wait });
	}

	#headers(token: string): Record<string, string> {
		const sessionId = this.#sessionId?.();
		return {
			authorization: `Bearer ${token}`,
			"user-agent": USER_AGENT,
			[STENCIL_CLIENT_HEADER]: CLIENT_IDENTITY,
			...(sessionId && { [STENCIL_SESSION_HEADER]: sessionId }),
		};
	}

	#grant(token: string, key = accountKey(this.url, token)): void {
		if (standingVerdict(key, this.#storage)?.access !== "granted") {
			const until = jwtExpiryMs(token, 0) ?? Date.now() + GRANTED_TTL_MS;
			recordVerdict(key, { access: "granted", until }, this.#storage);
		}
		deniedNoticed.delete(key);
	}

	async #post(
		token: string,
		request: SpotlightRequest,
		signal: AbortSignal | undefined,
		timeoutMs: number,
	): Promise<SpotlightReply> {
		if (!this.#allowRequest()) throw new SpotlightError("spotlight: disabled by model policy", 0, "policy");
		const questions: Record<string, { probe: string }> = {};
		for (const id in request.questions) questions[id] = { probe: request.questions[id] };
		const json = JSON.stringify({
			model: this.model,
			state: request.state,
			source: request.source,
			items: request.items,
			questions,
			thinking: request.thinking ?? "low",
		});
		const size = Buffer.byteLength(json);
		if (size > MAX_SPOTLIGHT_BODY_BYTES) {
			throw new SpotlightError("spotlight: JSON exceeds the 32 MiB limit", 413, "payload_too_large");
		}
		const deadline = AbortSignal.timeout(timeoutMs);
		const started = performance.now();
		const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
		let response: Response;
		try {
			requestSignal.throwIfAborted();
			let body: string | Uint8Array = json;
			if (size >= ZSTD_THRESHOLD_BYTES) {
				const compressed = await Bun.zstdCompress(json, { level: 1 });
				requestSignal.throwIfAborted();
				if (compressed.byteLength < size) body = compressed;
			}
			response = await this.#fetch(this.url, {
				method: "POST",
				headers: {
					...this.#headers(token),
					"content-type": "application/json",
					...(typeof body !== "string" && { "content-encoding": "zstd" }),
				},
				body,
				signal: requestSignal,
			});
		} catch (error) {
			const timedOut = deadline.aborted && !signal?.aborted;
			throw new SpotlightError(
				timedOut ? `spotlight: no answer within ${timeoutMs} ms` : `spotlight: ${String(error)}`,
				0,
				timedOut ? "timeout" : "transport",
			);
		}
		const text = await response.text();
		const ms = Math.round(performance.now() - started);
		if (response.status !== 200) {
			const { code, message } = refusalOf(response, text);
			this.#pauseAfter(token, response, message, code);
			throw new SpotlightError(`spotlight HTTP ${response.status}: ${message}`, response.status, code);
		}
		const reply = parseReply(text, Object.keys(request.questions), request.items.length);
		this.#grant(token);
		return {
			...reply,
			costUsd: Number(response.headers.get("stencil-cost-usd") ?? 0) || 0,
			ms,
			requestId: response.headers.get("x-request-id"),
		};
	}

	/**
	 * Releases the auth store the client's own credential opened: its broker snapshot stream otherwise keeps a
	 * one-shot process such as `omp find` alive until the store idles out (20 s). The client must not be used after.
	 */
	close(): void {
		if (this.#ownsCredential) this.#credential.close();
	}

	/**
	 * Settles {@link spotlightAccess} with a bodyless GET, never a ranking. Checks share a flight and its cached
	 * answer by endpoint and account. A missing credential is left for the first real ranking to report.
	 */
	async probeAccess(): Promise<void> {
		if (!this.#allowRequest()) return;
		try {
			const token = await this.#credential.resolve();
			if (!token) return;
			await this.#probe(token, accountKey(this.url, token));
		} catch (error) {
			logger.debug("spotlight access check failed", { error: String(error) });
		}
	}

	/** {@link probeAccess} for a resolved credential; never rejects. */
	async #probe(token: string, key: string): Promise<void> {
		try {
			const probes = this.#storage ? cacheFor(this.#storage).probes : processProbes;
			const pending = probes.get(key);
			if (pending) {
				await pending;
				return;
			}
			const verdict = standingVerdict(key, this.#storage);
			if (verdict && !recheckDue(verdict)) return;

			const check = () => this.#checkAccess(token, key);
			const probe = this.#probeLockPath
				? withFileLock(this.#probeLockPath, check, { retries: 60 })
				: Promise.resolve().then(check);
			probes.set(key, probe);
			try {
				await probe;
			} finally {
				probes.delete(key);
			}
		} catch (error) {
			logger.debug("spotlight access check failed", { error: String(error) });
		}
	}

	async #checkAccess(token: string, key: string): Promise<void> {
		// Another process may have answered while this one waited for the lock.
		if (!this.#allowRequest()) return;
		const standing = standingVerdict(key, this.#storage, { fresh: true });
		if (standing && !recheckDue(standing)) return;
		let retryMs = ACCESS_RETRY_MS;
		try {
			const response = await this.#fetch(this.url, {
				method: "GET",
				headers: this.#headers(token),
				redirect: "error",
				signal: AbortSignal.timeout(ACCESS_TIMEOUT_MS),
			});
			if (response.status === 204) {
				this.#grant(token, key);
				return;
			}
			if (response.status === 402 || response.status === 403) {
				const { code, message } = refusalOf(response, await response.text());
				this.#pauseAfter(token, response, message, code);
			} else {
				if (response.status === 429 || response.status === 503) {
					retryMs = Math.max(
						retryMs,
						Math.min(getRetryAfterMsFromHeaders(response.headers) ?? 0, DENIED_BACKOFF_MS),
					);
				}
				await response.body?.cancel();
			}
		} catch (error) {
			logger.debug("spotlight access request failed", { error: String(error) });
		}
		const settled = standingVerdict(key, this.#storage, { fresh: true });
		if (!settled) {
			recordVerdict(key, { access: "unknown", until: Date.now() + retryMs }, this.#storage);
		} else if (settled.access === "denied" && recheckDue(settled)) {
			// Inconclusive re-check of a 402: the denial stands, asked again after the usual retry wait.
			recordVerdict(key, { ...settled, recheckAt: Date.now() + retryMs }, this.#storage);
		}
	}
}

/** The reply's scores, checked to cover every item of every question. */
function parseReply(text: string, questions: string[], items: number): Pick<SpotlightReply, "scores" | "inputTokens"> {
	let parsed: { answers?: Record<string, { scores?: unknown }>; usage?: { input_tokens?: unknown } };
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new SpotlightError("spotlight: reply is not JSON", 200, "bad_reply");
	}
	const scores: Record<string, number[]> = {};
	for (const id of questions) {
		const values = parsed.answers?.[id]?.scores;
		if (!Array.isArray(values) || values.length !== items || !values.every(v => typeof v === "number")) {
			throw new SpotlightError(`spotlight: question ${id} did not score all ${items} items`, 200, "bad_reply");
		}
		scores[id] = values;
	}
	const tokens = parsed.usage?.input_tokens;
	return { scores, inputTokens: typeof tokens === "number" ? tokens : 0 };
}
