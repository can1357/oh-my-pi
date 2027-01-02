/**
 * Wire types shared between the auth-broker server and clients.
 *
 * The broker holds OAuth refresh tokens and exposes a redacted snapshot;
 * clients use `access` tokens directly and call back to the broker when a
 * credential expires or a 401 surfaces on a supposedly-fresh credential.
 */

import type {
	AuthCredential,
	AuthCredentialSnapshot,
	AuthCredentialSnapshotEntry,
	DisabledCredentialSummary,
	OAuthAdoption,
	OAuthCredential,
	OAuthSourceLease,
	StoredCredentialBlock,
} from "../auth-storage";
import type { ClientUsageClientSummary, ClientUsageReport, UsageHistoryEntry, UsageReport } from "../usage";

/** GET /v1/healthz response body. */
export interface HealthzResponse {
	ok: boolean;
	version?: string;
}

export interface RefresherSchedule {
	enabled: boolean;
	intervalMs: number;
	skewMs: number;
	nextSweepInMs: number;
}

export type CredentialBlockSnapshot = Omit<StoredCredentialBlock, "credentialId">;

export type SnapshotEntry = AuthCredentialSnapshotEntry & {
	rotatesInMs: number | null;
	blocks?: CredentialBlockSnapshot[];
};

/** GET /v1/snapshot response body. */
export interface SnapshotResponse extends Omit<AuthCredentialSnapshot, "credentials"> {
	serverNowMs: number;
	refresher: RefresherSchedule;
	credentials: SnapshotEntry[];
}

/** GET /v1/usage response body — matches the local `AuthStorage.usage.reports` shape. */
export interface UsageResponse {
	generatedAt: number;
	reports: UsageReport[];
}

/**
 * GET /v1/usage/history response body. Entries come from the broker host's
 * durable `usage_history` — the broker performs every upstream usage fetch in
 * broker deployments, so this is the only complete utilization record.
 */
export interface UsageHistoryResponse {
	generatedAt: number;
	entries: UsageHistoryEntry[];
}

/**
 * POST /v1/usage/observed request body — one client's batched observed usage.
 * The version travels in {@link AUTH_BROKER_CLIENT_VERSION_HEADER}, never the
 * body, so brokers with the strict pre-version schema keep accepting reports.
 */
export type ClientUsageReportRequest = Omit<ClientUsageReport, "version">;

/** POST /v1/usage/observed response body. */
export interface ClientUsageReportResponse {
	ok: boolean;
}

/** GET /v1/usage/clients response body — per-client token burn aggregates. */
export interface ClientUsageSummaryResponse {
	generatedAt: number;
	clients: ClientUsageClientSummary[];
}

/** POST /v1/credential/:id/refresh request body. An older broker ignores it. */
export interface CredentialRefreshRequest {
	/** SHA-256 of the access token the client holds and wants replaced. */
	heldAccessDigest?: string;
}

/** POST /v1/credential/:id/refresh response body. */
export interface CredentialRefreshResponse {
	entry: AuthCredentialSnapshotEntry;
}

/** POST /v1/credential/:id/disable request body. */
export interface CredentialDisableRequest {
	cause: string;
}

/** POST /v1/credential/:id/disable response body. */
export interface CredentialDisableResponse {
	ok: boolean;
}

/**
 * POST /v1/credential/:id/disable-if-matches request body. `expectedData` is
 * the serialized credential the client mirrors (wire-redacted); the broker
 * answers 409 when its row no longer matches. Response is {@link CredentialDisableResponse}.
 */
export interface CredentialDisableIfMatchesRequest {
	cause?: string;
	expectedData: string;
}

/** GET /v1/credentials/disabled response body — tombstones of auto-disabled rows. */
export interface DisabledCredentialsResponse {
	generatedAt: number;
	disabled: DisabledCredentialSummary[];
}

/** POST /v1/credential/:id/block request body. */
export type CredentialBlockRequest = CredentialBlockSnapshot;

/** DELETE /v1/credential/:id/block request body; empty scope targets only the global row. */
export type CredentialBlockDeleteRequest = Pick<CredentialBlockSnapshot, "providerKey" | "blockScope">;

/** POST /v1/credential/:id/block response body. */
export interface CredentialBlockResponse {
	ok: boolean;
}

/** DELETE /v1/credential/:id/block or /blocks response body. */
export interface CredentialBlocksDeleteResponse {
	ok: boolean;
}

/** POST /v1/usage/stale response body. */
export interface UsageStaleResponse {
	ok: boolean;
}

/**
 * POST /v1/credential request body. The OAuth `refresh` must be the *real*
 * refresh token (not the sentinel) — the broker is the canonical writer.
 */
export interface CredentialUploadRequest {
	provider: string;
	credential: AuthCredential;
}

/**
 * POST /v1/credential/adopt request body: a login another store hands over,
 * with its real refresh token, and the refresh lease that store holds on it.
 */
export interface CredentialAdoptRequest {
	provider: string;
	credential: OAuthCredential;
	sourceLease: OAuthSourceLease;
}

/** POST /v1/credential/adopt response body. */
export type CredentialAdoptResponse = OAuthAdoption;

/**
 * How long a client waits for an adoption. The broker answers only once its
 * token exchange has ended, which its own limits bound to about two minutes.
 */
export const DEFAULT_ADOPT_TIMEOUT_MS = 150_000;

/** POST /v1/credential response body — redacted snapshot of the provider's rows after upsert. */
export interface CredentialUploadResponse {
	entries: AuthCredentialSnapshotEntry[];
}

/**
 * SSE event kinds emitted on `GET /v1/snapshot/stream`. The same value is set
 * as the SSE `event:` name (load-bearing for clients) **and** embedded as a
 * `kind` field inside the JSON body so a Zod discriminated union can validate
 * the payload without consulting the line metadata.
 */
export type SnapshotStreamEventKind = "snapshot" | "entry" | "removed";

/** Initial frame emitted on connect — the full {@link SnapshotResponse}. */
export interface SnapshotStreamSnapshotEvent extends SnapshotResponse {
	kind: "snapshot";
}

/** Single credential added/changed (upsert or refresh). */
export interface SnapshotStreamEntryEvent {
	kind: "entry";
	generation: number;
	serverNowMs: number;
	refresher: RefresherSchedule;
	entry: SnapshotEntry;
}

/** Single credential disabled/deleted. */
export interface SnapshotStreamRemovedEvent {
	kind: "removed";
	generation: number;
	serverNowMs: number;
	refresher: RefresherSchedule;
	id: number;
}

/** Discriminated union of every event the snapshot stream emits. */
export type SnapshotStreamEvent = SnapshotStreamSnapshotEvent | SnapshotStreamEntryEvent | SnapshotStreamRemovedEvent;

/**
 * Default bearer-protected route prefix. The broker exposes `/v1/healthz`
 * unauthenticated for liveness probes; everything else requires a bearer.
 */
export const AUTH_BROKER_API_PREFIX = "/v1";

/** Request header used by clients to advertise optional auth-broker protocol features. */
export const AUTH_BROKER_CAPABILITIES_HEADER = "OMP-Auth-Broker-Capabilities";

/** Client understands independent Codex `chat` and `spark` credential-block scopes. */
export const AUTH_BROKER_CAPABILITY_CODEX_METER_BLOCK_SCOPES = "codex-meter-block-scopes";

/**
 * Request header carrying the client's omp version on every broker request
 * except a usage report relayed for another client.
 */
export const AUTH_BROKER_CLIENT_VERSION_HEADER = "x-omp-version";

/** Response header carrying the broker's omp version on every response. */
export const AUTH_BROKER_VERSION_HEADER = "OMP-Auth-Broker-Version";

/** Default port when none is configured. Loopback-only, no external exposure. */
export const DEFAULT_AUTH_BROKER_BIND = "127.0.0.1:8765";

/** Default broker→provider refresh skew. Refresh credentials this close to expiry. */
export const DEFAULT_REFRESH_SKEW_MS = 5 * 60_000;

/** Default broker refresh-loop cadence. */
export const DEFAULT_REFRESH_INTERVAL_MS = 60_000;

/** Default freshness window for the encrypted local broker snapshot cache. */
export const DEFAULT_SNAPSHOT_CACHE_TTL_MS = 60 * 60_000;

/** Keepalive cadence for `GET /v1/snapshot/stream` SSE comments. */
export const DEFAULT_STREAM_KEEPALIVE_MS = 20_000;

/**
 * Bun.serve `idleTimeout` (seconds) used by the broker. Default Bun idle
 * timeout (10s) would close long-lived SSE connections between keepalives.
 */
export const DEFAULT_SERVER_IDLE_TIMEOUT_S = 255;
