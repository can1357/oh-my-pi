/**
 * HTTP client for the omp auth-broker server.
 *
 * Used by {@link RemoteAuthCredentialStore} (snapshot pulls) and by
 * `omp auth-broker status` (liveness checks). All endpoints except
 * `/v1/healthz` require a bearer token.
 */

import { type } from "@oh-my-pi/omptype";
import { isRecord, logger, readSseEvents, VERSION } from "@oh-my-pi/pi-utils";
import type { AuthCredential, DisabledCredentialSummary, OAuthRefreshReason } from "../auth-storage";
import { AuthBrokerError, AuthBrokerStreamUnsupportedError, OAuthError } from "../error";
import type {
	ClientUsageReportRequest,
	ClientUsageReportResponse,
	ClientUsageSummaryResponse,
	CredentialAdoptRequest,
	CredentialAdoptResponse,
	CredentialBlockDeleteRequest,
	CredentialBlockRequest,
	CredentialBlockResponse,
	CredentialBlocksDeleteResponse,
	CredentialDisableIfMatchesRequest,
	CredentialDisableRequest,
	CredentialDisableResponse,
	CredentialRefreshResponse,
	CredentialUploadRequest,
	CredentialUploadResponse,
	DisabledCredentialsResponse,
	HealthzResponse,
	SnapshotResponse,
	SnapshotStreamEvent,
	UsageHistoryResponse,
	UsageResponse,
	UsageStaleResponse,
} from "./types";
import {
	AUTH_BROKER_CAPABILITIES_HEADER,
	AUTH_BROKER_CAPABILITY_CODEX_METER_BLOCK_SCOPES,
	AUTH_BROKER_CLIENT_VERSION_HEADER,
	AUTH_BROKER_VERSION_HEADER,
	DEFAULT_ADOPT_TIMEOUT_MS,
} from "./types";
import { CREDENTIAL_REMOVED_ERROR_CODE, parseGenerationTag } from "./protocol";
import {
	clientUsageReportResponseSchema,
	clientUsageSummaryResponseSchema,
	credentialBlockResponseSchema,
	credentialBlocksDeleteResponseSchema,
	credentialDisableResponseSchema,
	credentialRefreshResponseSchema,
	credentialAdoptResponseSchema,
	credentialUploadResponseSchema,
	disabledCredentialsResponseSchema,
	healthzResponseSchema,
	snapshotResponseSchema,
	snapshotStreamEventSchema,
	usageHistoryResponseSchema,
	usageResponseSchema,
	usageStaleResponseSchema,
} from "./wire-schemas";

/** Response schema per endpoint, keyed by the name `#request` callers pass. */
const RESPONSE_SCHEMAS = {
	clientUsageReportResponseSchema,
	clientUsageSummaryResponseSchema,
	credentialAdoptResponseSchema,
	credentialBlockResponseSchema,
	credentialBlocksDeleteResponseSchema,
	credentialDisableResponseSchema,
	credentialRefreshResponseSchema,
	credentialUploadResponseSchema,
	disabledCredentialsResponseSchema,
	healthzResponseSchema,
	usageHistoryResponseSchema,
	usageResponseSchema,
	usageStaleResponseSchema,
} as const;

type AuthBrokerResponseSchemaName = keyof typeof RESPONSE_SCHEMAS;

export interface AuthBrokerClientOptions {
	/** Base URL (e.g. `https://broker.tailnet:8765`). Trailing slashes are trimmed. */
	url: string;
	/** Bearer token used for everything except `healthz`. */
	token: string;
	/** Per-request timeout in milliseconds. Default 10s. */
	timeoutMs?: number;
	/** Retry connection errors this many times. Default 1. */
	maxRetries?: number;
	/** Override fetch (used in tests). Default global `fetch`. */
	fetchImpl?: typeof fetch;
}

/**
 * Whether a 404 body is the broker's own unknown-route answer
 * (`{"error":"No route: …"}`), which every broker version returns for an
 * endpoint it lacks. A reverse proxy with no route yet (e.g. while the broker
 * container starts) answers 404 with its own body; that is transient, not a
 * missing endpoint.
 */
export function isBrokerNoRouteBody(body: string | undefined): boolean {
	if (!body) return false;
	try {
		const parsed: unknown = JSON.parse(body);
		return isRecord(parsed) && typeof parsed.error === "string" && parsed.error.startsWith("No route: ");
	} catch {
		return false;
	}
}

/**
 * The broker's message when a refresh 404 confirms the credential row is gone.
 * Unknown-route 404s (`No route: …`), proxy 404 bodies and other routes' errors return undefined.
 */
function credentialRemovedMessage(body: string | undefined): string | undefined {
	if (!body) return undefined;
	try {
		const parsed: unknown = JSON.parse(body);
		if (!isRecord(parsed) || typeof parsed.error !== "string") return undefined;
		if (parsed.code === CREDENTIAL_REMOVED_ERROR_CODE || parsed.error.startsWith("No credential with id")) {
			return parsed.error;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/**
 * Read a response body. A connection that drops mid-body is a transport
 * failure like a refused connection, so it carries no HTTP status (callers
 * retry those) even though the status line arrived.
 */
async function readResponseBody(response: Response): Promise<string> {
	try {
		return await response.text();
	} catch (cause) {
		throw new AuthBrokerError("Auth broker response body was cut off", { cause });
	}
}

export interface FetchSnapshotOptions {
	ifGenerationGt?: number;
	waitMs?: number;
	signal?: AbortSignal;
}

export type FetchSnapshotResult =
	| { status: 200; snapshot: SnapshotResponse; generation: number }
	| { status: 304; generation: number };

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 1;

export class AuthBrokerClient {
	readonly #baseUrl: string;
	readonly #token: string;
	readonly #timeoutMs: number;
	readonly #maxRetries: number;
	readonly #fetch: typeof fetch;
	/**
	 * Set when the broker URL answers an HTTP error. A reverse proxy or CDN that a stale DNS answer
	 * routed a pooled keep-alive connection to keeps answering it after DNS and the broker recover,
	 * and draining the error body returns that socket to the pool (#19236). The next request goes out
	 * with `Connection: close`, so the pooled connection it rides is dropped after it; the request
	 * after that connects anew (fresh DNS) and that connection is pooled until the next error.
	 */
	#dropConnection = false;
	/** Last broker version seen in a response header; a change to a version unlike ours warns once. */
	#brokerVersion: string | undefined;

	constructor(opts: AuthBrokerClientOptions) {
		this.#baseUrl = opts.url.replace(/\/+$/, "");
		this.#token = opts.token;
		this.#timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.#maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
		this.#fetch = opts.fetchImpl ?? fetch;
	}

	healthz(signal?: AbortSignal): Promise<HealthzResponse> {
		return this.#request<HealthzResponse>("GET", "/v1/healthz", {
			schema: "healthzResponseSchema",
			auth: false,
			signal,
		});
	}

	async fetchSnapshot(opts: FetchSnapshotOptions = {}): Promise<FetchSnapshotResult> {
		return this.#fetchSnapshotResult(opts);
	}
	async #fetchSnapshotResult(opts: FetchSnapshotOptions): Promise<FetchSnapshotResult> {
		const query = new URLSearchParams();
		if (opts.waitMs !== undefined) query.set("wait", String(opts.waitMs));
		const path = `/v1/snapshot${query.size > 0 ? `?${query.toString()}` : ""}`;
		const headers: Record<string, string> = {
			[AUTH_BROKER_CAPABILITIES_HEADER]: AUTH_BROKER_CAPABILITY_CODEX_METER_BLOCK_SCOPES,
		};
		if (opts.ifGenerationGt !== undefined) headers["If-None-Match"] = `"${opts.ifGenerationGt}"`;
		const timeoutMs =
			opts.waitMs !== undefined && opts.waitMs > 0 ? Math.max(this.#timeoutMs, opts.waitMs + 1000) : undefined;
		const response = await this.#fetchRaw("GET", path, {
			auth: true,
			headers,
			signal: opts.signal,
			timeoutMs,
		});
		const etagGeneration = parseGenerationTag(response.headers.get("etag"));
		if (response.status === 304) {
			return { status: 304, generation: etagGeneration ?? opts.ifGenerationGt ?? 0 };
		}
		const text = await readResponseBody(response);
		const raw = this.#parseJson(text, response.status);
		const validated = snapshotResponseSchema(raw);
		if (validated instanceof type.errors) {
			throw new AuthBrokerError("Auth broker response failed schema validation", {
				status: response.status,
				body: validated.summary,
			});
		}
		const snapshot = validated as SnapshotResponse;
		return { status: 200, snapshot, generation: etagGeneration ?? snapshot.generation };
	}

	/**
	 * Subscribe to the broker's SSE snapshot stream. The first frame is always
	 * a full `snapshot`; subsequent frames are `entry` upserts / refreshes or
	 * `removed` deletes. Caller controls lifecycle via `opts.signal`.
	 *
	 * Throws {@link AuthBrokerStreamUnsupportedError} when the broker itself
	 * answers 404 — older brokers predate this endpoint and the caller should
	 * fall back to long-polling for the remainder of its lifetime. Any other 404
	 * (a proxy without a route yet) is an ordinary {@link AuthBrokerError}.
	 */
	async *openSnapshotStream(opts: { signal?: AbortSignal } = {}): AsyncGenerator<SnapshotStreamEvent> {
		const url = `${this.#baseUrl}/v1/snapshot/stream`;
		const headers: Record<string, string> = {
			[AUTH_BROKER_CLIENT_VERSION_HEADER]: VERSION,
			Accept: "text/event-stream",
			Authorization: `Bearer ${this.#token}`,
			[AUTH_BROKER_CAPABILITIES_HEADER]: AUTH_BROKER_CAPABILITY_CODEX_METER_BLOCK_SCOPES,
		};
		if (opts.signal?.aborted) {
			throw new AuthBrokerError("Auth broker request aborted", { cause: opts.signal.reason });
		}
		// No timeout: this connection is intentionally long-lived. Caller's signal
		// is the only cancel path.
		const response = await this.#fetch(url, {
			method: "GET",
			headers: this.#withConnection(headers),
			signal: opts.signal,
		});
		if (!response.ok) this.#dropConnection = true;
		if (response.status === 404) {
			// Drain the body so the socket can be reused; tiny payload.
			const text = await response.text().catch(() => "");
			if (isBrokerNoRouteBody(text)) throw new AuthBrokerStreamUnsupportedError();
			throw new AuthBrokerError(`Auth broker stream failed: ${response.status} ${response.statusText}`, {
				status: response.status,
				body: text,
			});
		}
		if (!response.ok) {
			const text = await response.text().catch(() => "");
			throw new AuthBrokerError(`Auth broker stream failed: ${response.status} ${response.statusText}`, {
				status: response.status,
				body: text,
			});
		}
		if (!response.body) {
			throw new AuthBrokerError("Auth broker stream response had no body", { status: response.status });
		}
		const contentType = response.headers.get("content-type")?.toLowerCase();
		if (contentType?.split(";", 1)[0].trim() !== "text/event-stream") {
			await response.body.cancel().catch(() => {});
			throw new AuthBrokerError("Auth broker stream returned non-SSE response", {
				status: response.status,
				body: contentType ?? "",
			});
		}
		this.#noteBrokerVersion(response.headers);

		let sawFirstEvent = false;
		for await (const sse of readSseEvents(response.body, opts.signal)) {
			if (sse.event === null && sse.data === "") continue; // keepalive comment frames
			let parsed: unknown;
			try {
				parsed = JSON.parse(sse.data);
			} catch (err) {
				throw new AuthBrokerError("Auth broker stream returned malformed JSON", {
					body: sse.data,
					cause: err,
				});
			}
			const validated = snapshotStreamEventSchema(parsed);
			if (validated instanceof type.errors) {
				throw new AuthBrokerError("Auth broker stream event failed schema validation", {
					body: validated.summary,
				});
			}
			const event = validated as SnapshotStreamEvent;
			if (!sawFirstEvent) {
				sawFirstEvent = true;
				if (event.kind !== "snapshot") {
					throw new AuthBrokerError("Auth broker stream did not start with snapshot", { body: sse.data });
				}
			}
			yield event;
		}
		if (!opts.signal?.aborted) {
			throw new AuthBrokerError(
				sawFirstEvent
					? "Auth broker stream ended unexpectedly"
					: "Auth broker stream ended before initial snapshot",
				{ status: response.status },
			);
		}
	}

	/**
	 * Fetch broker usage, optionally for one provider, with a timeout sized
	 * for serialized same-provider account probes.
	 */
	fetchUsage(
		options: { signal?: AbortSignal; maxAccountsPerProvider?: number; provider?: string } = {},
	): Promise<UsageResponse> {
		const requestedAccountCount = options.maxAccountsPerProvider;
		const accountCount =
			typeof requestedAccountCount === "number" && Number.isFinite(requestedAccountCount)
				? Math.max(1, Math.floor(requestedAccountCount))
				: 1;
		const perAccountTimeoutMs = Math.max(DEFAULT_TIMEOUT_MS, this.#timeoutMs);
		const timeoutMs = perAccountTimeoutMs * (accountCount + 1);
		const query = options.provider !== undefined ? `?${new URLSearchParams({ provider: options.provider })}` : "";
		return this.#request<UsageResponse>("GET", `/v1/usage${query}`, {
			schema: "usageResponseSchema",
			signal: options.signal,
			timeoutMs,
		});
	}

	/** Recorded usage-limit snapshots from the broker host, oldest first. */
	fetchUsageHistory(
		query?: { sinceMs?: number; provider?: string },
		signal?: AbortSignal,
	): Promise<UsageHistoryResponse> {
		const params = new URLSearchParams();
		if (query?.sinceMs !== undefined) params.set("sinceMs", String(query.sinceMs));
		if (query?.provider) params.set("provider", query.provider);
		const path = `/v1/usage/history${params.size > 0 ? `?${params.toString()}` : ""}`;
		return this.#request<UsageHistoryResponse>("GET", path, { schema: "usageHistoryResponseSchema", signal });
	}

	/**
	 * Report batched observed request usage for per-install burn tracking. A
	 * `relayed` report (the auth-gateway's, for its callers) carries no
	 * `x-omp-version`: that header names this process, and the broker records it
	 * on the report's `clients` row.
	 */
	reportClientUsage(
		report: ClientUsageReportRequest,
		signal?: AbortSignal,
		opts: { relayed?: boolean } = {},
	): Promise<ClientUsageReportResponse> {
		return this.#request<ClientUsageReportResponse>("POST", "/v1/usage/observed", {
			body: report,
			schema: "clientUsageReportResponseSchema",
			signal,
			relayed: opts.relayed,
		});
	}

	/** Per-client token burn aggregates recorded by the broker host. */
	fetchClientUsageSummary(query?: { sinceMs?: number }, signal?: AbortSignal): Promise<ClientUsageSummaryResponse> {
		const params = new URLSearchParams();
		if (query?.sinceMs !== undefined) params.set("sinceMs", String(query.sinceMs));
		const path = `/v1/usage/clients${params.size > 0 ? `?${params.toString()}` : ""}`;
		return this.#request<ClientUsageSummaryResponse>("GET", path, {
			schema: "clientUsageSummaryResponseSchema",
			signal,
		});
	}

	notifyUsageStale(provider?: string, signal?: AbortSignal): Promise<UsageStaleResponse> {
		const params = new URLSearchParams();
		if (provider) params.set("provider", provider);
		const path = `/v1/usage/stale${params.size > 0 ? `?${params.toString()}` : ""}`;
		return this.#request<UsageStaleResponse>("POST", path, {
			schema: "usageStaleResponseSchema",
			signal,
		});
	}

	async refreshCredential(
		id: number,
		signal?: AbortSignal,
		reason?: OAuthRefreshReason,
	): Promise<CredentialRefreshResponse> {
		const suffix = reason ? `?reason=${reason}` : "";
		try {
			return await this.#request<CredentialRefreshResponse>("POST", `/v1/credential/${id}/refresh${suffix}`, {
				schema: "credentialRefreshResponseSchema",
				signal,
			});
		} catch (error) {
			if (!(error instanceof AuthBrokerError) || error.status !== 404) throw error;
			const message = credentialRemovedMessage(error.body);
			if (message === undefined) throw error;
			// The broker confirmed the row is gone (disabled by this refresh or already
			// removed): surface a definitive failure instead of a retryable broker error.
			throw new OAuthError(message, { kind: "token-refresh", definitive: true, cause: error });
		}
	}

	async disableCredential(id: number, cause: string, signal?: AbortSignal): Promise<CredentialDisableResponse> {
		const body: CredentialDisableRequest = { cause };
		return this.#request<CredentialDisableResponse>("POST", `/v1/credential/${id}/disable`, {
			body,
			schema: "credentialDisableResponseSchema",
			signal,
		});
	}

	/**
	 * Compare-and-set disable: the broker disables the row only while it still
	 * matches `expectedData` (the serialized credential this client mirrors).
	 * `"mismatch"` when the broker refused (409) because the row changed. Against
	 * brokers predating the route (404 no-route), falls back to the unconditional
	 * {@link disableCredential} and reports `"disabled"`.
	 */
	async disableCredentialIfMatches(
		id: number,
		expectedData: string,
		cause: string,
		signal?: AbortSignal,
	): Promise<"disabled" | "mismatch"> {
		const body: CredentialDisableIfMatchesRequest = { cause, expectedData };
		try {
			await this.#request<CredentialDisableResponse>("POST", `/v1/credential/${id}/disable-if-matches`, {
				body,
				schema: "credentialDisableResponseSchema",
				signal,
			});
			return "disabled";
		} catch (error) {
			if (!(error instanceof AuthBrokerError)) throw error;
			if (error.status === 409) return "mismatch";
			if (error.status !== 404 || !isBrokerNoRouteBody(error.body)) throw error;
		}
		await this.disableCredential(id, cause, signal);
		return "disabled";
	}

	/**
	 * Disabled-credential tombstones (identity + cause, no token material).
	 * Returns an empty list against brokers predating `GET
	 * /v1/credentials/disabled` (404).
	 */
	async listDisabledCredentials(provider?: string, signal?: AbortSignal): Promise<DisabledCredentialSummary[]> {
		const params = new URLSearchParams();
		if (provider) params.set("provider", provider);
		const path = `/v1/credentials/disabled${params.size > 0 ? `?${params.toString()}` : ""}`;
		try {
			const response = await this.#request<DisabledCredentialsResponse>("GET", path, {
				schema: "disabledCredentialsResponseSchema",
				signal,
			});
			return response.disabled;
		} catch (error) {
			if (error instanceof AuthBrokerError && error.status === 404) return [];
			throw error;
		}
	}

	async uploadCredential(
		provider: string,
		credential: AuthCredential,
		signal?: AbortSignal,
	): Promise<CredentialUploadResponse> {
		const body: CredentialUploadRequest = { provider, credential };
		return this.#request<CredentialUploadResponse>("POST", "/v1/credential", {
			body,
			schema: "credentialUploadResponseSchema",
			signal,
		});
	}

	/**
	 * Hand a login over to the broker, which refreshes it before answering, so
	 * this can take as long as {@link DEFAULT_ADOPT_TIMEOUT_MS}. A thrown error
	 * leaves the outcome unknown; asking again with the same request is safe.
	 * Throws without touching the login on brokers predating the route.
	 */
	async adoptCredential(request: CredentialAdoptRequest, signal?: AbortSignal): Promise<CredentialAdoptResponse> {
		try {
			return await this.#request<CredentialAdoptResponse>("POST", "/v1/credential/adopt", {
				body: request,
				schema: "credentialAdoptResponseSchema",
				signal,
				timeoutMs: Math.max(this.#timeoutMs, DEFAULT_ADOPT_TIMEOUT_MS),
			});
		} catch (error) {
			if (error instanceof AuthBrokerError && error.status === 404 && isBrokerNoRouteBody(error.body)) {
				throw new AuthBrokerError("Auth broker is too old to take over logins; update it", {
					status: error.status,
					body: error.body,
					cause: error,
				});
			}
			throw error;
		}
	}

	async upsertCredentialBlock(
		id: number,
		block: CredentialBlockRequest,
		signal?: AbortSignal,
	): Promise<CredentialBlockResponse> {
		const body: CredentialBlockRequest = block;
		return this.#request<CredentialBlockResponse>("POST", `/v1/credential/${id}/block`, {
			body,
			schema: "credentialBlockResponseSchema",
			signal,
		});
	}

	async deleteCredentialBlock(
		id: number,
		block: CredentialBlockDeleteRequest,
		signal?: AbortSignal,
	): Promise<CredentialBlocksDeleteResponse> {
		return this.#request<CredentialBlocksDeleteResponse>("DELETE", `/v1/credential/${id}/block`, {
			body: block,
			schema: "credentialBlocksDeleteResponseSchema",
			signal,
		});
	}

	async deleteCredentialBlocks(id: number, signal?: AbortSignal): Promise<CredentialBlocksDeleteResponse> {
		return this.#request<CredentialBlocksDeleteResponse>("DELETE", `/v1/credential/${id}/blocks`, {
			schema: "credentialBlocksDeleteResponseSchema",
			signal,
		});
	}

	async #request<t>(
		method: "GET" | "POST" | "DELETE",
		path: string,
		opts: {
			schema: AuthBrokerResponseSchemaName;
			auth?: boolean;
			body?: unknown;
			signal?: AbortSignal;
			relayed?: boolean;
			timeoutMs?: number;
		},
	): Promise<t> {
		const response = await this.#fetchRaw(method, path, opts);
		const text = await readResponseBody(response);
		const raw = this.#parseJson(text, response.status);
		const validated = RESPONSE_SCHEMAS[opts.schema](raw);
		if (validated instanceof type.errors) {
			throw new AuthBrokerError("Auth broker response failed schema validation", {
				status: response.status,
				body: validated.summary,
			});
		}
		return validated as t;
	}

	/** `headers`, with `Connection: close` once after an error answer; see {@link #dropConnection}. */
	#withConnection(headers: Record<string, string>): Record<string, string> {
		if (!this.#dropConnection) return headers;
		this.#dropConnection = false;
		return { ...headers, Connection: "close" };
	}

	#parseJson(text: string, status: number): unknown {
		try {
			return text.length === 0 ? null : JSON.parse(text);
		} catch (parseError) {
			throw new AuthBrokerError("Auth broker returned malformed JSON", {
				status,
				body: text,
				cause: parseError,
			});
		}
	}

	async #fetchRaw(
		method: "GET" | "POST" | "DELETE",
		path: string,
		opts: {
			auth?: boolean;
			body?: unknown;
			signal?: AbortSignal;
			/** Sent for another client: omit this process's version header. */
			relayed?: boolean;
			headers?: Record<string, string>;
			timeoutMs?: number;
		},
	): Promise<Response> {
		const auth = opts.auth ?? true;
		const url = `${this.#baseUrl}${path}`;
		const headers: Record<string, string> = { Accept: "application/json", ...opts.headers };
		if (!opts.relayed) headers[AUTH_BROKER_CLIENT_VERSION_HEADER] = VERSION;
		if (auth) headers.Authorization = `Bearer ${this.#token}`;
		let payload: string | undefined;
		if (opts.body !== undefined) {
			payload = JSON.stringify(opts.body);
			headers["Content-Type"] = "application/json";
		}

		// Fast-fail when the caller's signal is already aborted — avoids spinning
		// up a fetch + timer that the first `await` would just abort anyway.
		if (opts.signal?.aborted) {
			throw new AuthBrokerError("Auth broker request aborted", { cause: opts.signal.reason });
		}

		let lastError: unknown;
		for (let attempt = 0; attempt <= this.#maxRetries; attempt += 1) {
			const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? this.#timeoutMs);
			const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
			try {
				const response = await this.#fetch(url, {
					method,
					headers: this.#withConnection(headers),
					body: payload,
					signal,
				});
				this.#noteBrokerVersion(response.headers);
				if (!response.ok && response.status !== 304) {
					this.#dropConnection = true;
					let text = "";
					try {
						text = await response.text();
					} catch (cause) {
						throw new AuthBrokerError(`Auth broker request failed: ${response.status} ${response.statusText}`, {
							status: response.status,
							cause,
						});
					}
					throw new AuthBrokerError(`Auth broker request failed: ${response.status} ${response.statusText}`, {
						status: response.status,
						body: text,
					});
				}
				return response;
			} catch (error) {
				lastError = error;
				// Caller-driven abort wins over retry — the caller said stop.
				if (opts.signal?.aborted) {
					if (error instanceof AuthBrokerError && error.status !== undefined) throw error;
					throw new AuthBrokerError("Auth broker request aborted", { cause: opts.signal.reason });
				}
				if (error instanceof AuthBrokerError && error.status !== undefined) {
					// HTTP errors (4xx/5xx) don't retry — caller knows what to do.
					throw error;
				}
				if (attempt >= this.#maxRetries) break;
			}
		}
		throw new AuthBrokerError(`Auth broker request failed after ${this.#maxRetries + 1} attempt(s)`, {
			cause: lastError,
		});
	}

	#noteBrokerVersion(headers: Headers): void {
		const brokerVersion = headers.get(AUTH_BROKER_VERSION_HEADER);
		if (!brokerVersion || brokerVersion === this.#brokerVersion) return;
		this.#brokerVersion = brokerVersion;
		if (brokerVersion === VERSION) return;
		logger.warn("auth-broker runs a different omp version than this client", {
			url: this.#baseUrl,
			brokerVersion,
			clientVersion: VERSION,
		});
	}
}
