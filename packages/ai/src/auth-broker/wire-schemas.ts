/**
 * ArkType schemas for the auth-broker wire protocol.
 *
 * Shared between the server (validates inbound request bodies) and the client
 * (validates responses from the broker). Schemas mirror the TypeScript types
 * in `./types.ts` 1:1; the types remain the source of truth for static typing,
 * and `Type` is asserted-compatible with them where possible.
 *
 * Response schemas accept keys they do not declare, and usage enums read a
 * value they do not know as `"unknown"`, so a client keeps working against a
 * newer broker. Request bodies the broker acts on use `"+": "reject"`: a broker
 * must not apply a write whose fields it cannot read. The observed-usage report
 * is the exception, since its unknown fields cannot change what gets recorded.
 * The OAuth credential schema keeps extra keys on writes too: it preserves
 * provider-specific extension fields so they round-trip through the broker
 * instead of being dropped (see below).
 */
import { type FluentType, type Type, type } from "@oh-my-pi/omptype";
import {
	type ApiKeyCredential,
	type AuthCredential,
	type AuthCredentialSnapshotEntry,
	type DisabledCredentialSummary,
	type OAuthCredential,
	REMOTE_REFRESH_SENTINEL,
	type RemoteOAuthCredential,
	type SnapshotCredential,
} from "../auth-storage";
import { usageCreditFundingSchema, usageModelSharesSchema, usageStatusSchema, usageUnitSchema } from "../usage";
import type {
	ClientUsageReportRequest,
	ClientUsageReportResponse,
	ClientUsageSummaryResponse,
	CredentialBlockDeleteRequest,
	CredentialBlockRequest,
	CredentialBlockResponse,
	CredentialBlockSnapshot,
	CredentialBlocksDeleteResponse,
	CredentialDisableIfMatchesRequest,
	CredentialDisableResponse,
	CredentialRefreshRequest,
	CredentialRefreshResponse,
	CredentialAdoptRequest,
	CredentialAdoptResponse,
	CredentialUploadRequest,
	CredentialUploadResponse,
	DisabledCredentialsResponse,
	HealthzResponse,
	RefresherSchedule,
	SnapshotEntry,
	SnapshotResponse,
	SnapshotStreamEntryEvent,
	SnapshotStreamEvent,
	SnapshotStreamRemovedEvent,
	SnapshotStreamSnapshotEvent,
	UsageHistoryResponse,
	UsageResponse,
	UsageStaleResponse,
} from "./types";

// ─── Credential payloads ─────────────────────────────────────────────────────

/** Real OAuth credential (broker-side) — refresh token is the actual upstream value. */
export const oauthCredentialSchema: FluentType<OAuthCredential> = type({
	"apiEndpoint?": "string",
	"tokenBasedBilling?": "boolean",
	type: "'oauth'",
	refresh: type("string").narrow(
		(value, ctx) =>
			value !== REMOTE_REFRESH_SENTINEL ||
			ctx.mustBe(`not equal to the remote sentinel (${REMOTE_REFRESH_SENTINEL})`),
	),
	access: type("string").atLeastLength(1),
	expires: "number",
	"enterpriseUrl?": "string",
	"projectId?": "string",
	"email?": "string",
	"accountId?": "string",
	"orgId?": "string",
	"orgName?": "string",
	"region?": "string",
	"authorizedAt?": "number",
	"refreshExpires?": "number",
	"scope?": "string",
	"kiroClientId?": "string",
	"kiroClientSecret?": "string",
	"kiroOidcRegion?": "string",
	"kiroProfileArn?": "string",
	"dpopKey?": { kty: "'EC'", crv: "'P-256'", x: "string", y: "string", d: "string" },
	"dpopNonce?": "string",
});

/** OAuth credential as it appears in broker snapshots — refresh replaced with sentinel. */
export const remoteOauthCredentialSchema: FluentType<RemoteOAuthCredential> = type({
	"apiEndpoint?": "string",
	"tokenBasedBilling?": "boolean",
	type: "'oauth'",
	refresh: type.enumerated(REMOTE_REFRESH_SENTINEL),
	access: type("string").atLeastLength(1),
	expires: "number",
	"enterpriseUrl?": "string",
	"projectId?": "string",
	"email?": "string",
	"accountId?": "string",
	"orgId?": "string",
	"orgName?": "string",
	"region?": "string",
	"authorizedAt?": "number",
	"refreshExpires?": "number",
	"scope?": "string",
	"kiroClientId?": "string",
	// Redacted by `redactCredentialForWire`; a snapshot carrying it is rejected.
	"kiroClientSecret?": "undefined",
	"kiroOidcRegion?": "string",
	"kiroProfileArn?": "string",
	// Redacted like the Kiro secret: the DPoP key can mint refreshes.
	"dpopKey?": "undefined",
	"dpopNonce?": "string",
});

export const apiKeyCredentialSchema: FluentType<ApiKeyCredential> = type({
	"+": "reject",
	type: "'api_key'",
	key: type("string").atLeastLength(1),
	"source?": "'login'",
});

/** Discriminated union accepted on POST /v1/credential (writes). */
export const writableAuthCredentialSchema: FluentType<AuthCredential> =
	oauthCredentialSchema.or(apiKeyCredentialSchema);

/** Discriminated union returned in snapshots (refresh is sentinel for OAuth). */
export const snapshotCredentialSchema: FluentType<SnapshotCredential> = remoteOauthCredentialSchema.or(
	apiKeyCredentialSchema.onUndeclaredKey("ignore"),
);

/**
 * Reads an enum a newer broker may extend: a value this client does not know
 * becomes `"unknown"` instead of failing the whole response.
 */
function readEnumOrUnknown<t extends string>(known: Type<t>): FluentType<t | "unknown", string> {
	return type("string").pipe(value => (known.allows(value) ? value : "unknown"));
}

// ─── Snapshot ────────────────────────────────────────────────────────────────

export const credentialSnapshotEntrySchema: FluentType<AuthCredentialSnapshotEntry> = type({
	id: "number.integer",
	provider: type("string").atLeastLength(1),
	credential: snapshotCredentialSchema,
	identityKey: "string | null",
});

export const credentialBlockSnapshotSchema: FluentType<CredentialBlockSnapshot> = type({
	providerKey: type("string").atLeastLength(1),
	blockScope: "string",
	blockedUntilMs: "number",
	"updatedAtMs?": "number",
});

export const snapshotEntrySchema: FluentType<SnapshotEntry> = type({
	id: "number.integer",
	provider: type("string").atLeastLength(1),
	credential: snapshotCredentialSchema,
	identityKey: "string | null",
	rotatesInMs: "number | null",
	"blocks?": credentialBlockSnapshotSchema.array(),
});

export const refresherScheduleSchema: FluentType<RefresherSchedule> = type({
	enabled: "boolean",
	intervalMs: "number",
	skewMs: "number",
	nextSweepInMs: "number",
});

export const snapshotResponseSchema: FluentType<SnapshotResponse> = type({
	generation: "number.integer",
	generatedAt: "number",
	serverNowMs: "number",
	refresher: refresherScheduleSchema,
	credentials: snapshotEntrySchema.array(),
});

// ─── Snapshot stream (SSE) ───────────────────────────────────────────────────

/** First frame on connect — full snapshot embedded inline with a `kind` tag. */
export const snapshotStreamSnapshotEventSchema: FluentType<SnapshotStreamSnapshotEvent> = type({
	generation: "number.integer",
	generatedAt: "number",
	serverNowMs: "number",
	refresher: refresherScheduleSchema,
	credentials: snapshotEntrySchema.array(),
	kind: "'snapshot'",
});

/** Per-credential upsert/refresh delta. */
export const snapshotStreamEntryEventSchema: FluentType<SnapshotStreamEntryEvent> = type({
	kind: "'entry'",
	generation: "number.integer",
	serverNowMs: "number",
	refresher: refresherScheduleSchema,
	entry: snapshotEntrySchema,
});

/** Per-credential delete delta. */
export const snapshotStreamRemovedEventSchema: FluentType<SnapshotStreamRemovedEvent> = type({
	kind: "'removed'",
	generation: "number.integer",
	serverNowMs: "number",
	refresher: refresherScheduleSchema,
	id: "number.integer",
});

/** Discriminated union over every event frame the snapshot stream emits. */
export const snapshotStreamEventSchema: FluentType<SnapshotStreamEvent> = snapshotStreamSnapshotEventSchema
	.or(snapshotStreamEntryEventSchema)
	.or(snapshotStreamRemovedEventSchema);

// ─── Healthz ─────────────────────────────────────────────────────────────────

export const healthzResponseSchema: FluentType<HealthzResponse> = type({
	ok: "boolean",
	"version?": "string",
});

// ─── Usage ───────────────────────────────────────────────────────────────────

const usageWindowSchema = type({
	id: "string",
	label: "string",
	"durationMs?": "number",
	"resetsAt?": "number",
});

const usageAmountSchema = type({
	"used?": "number",
	"limit?": "number",
	"remaining?": "number",
	"usedFraction?": "number",
	"remainingFraction?": "number",
	unit: readEnumOrUnknown(usageUnitSchema),
});

const usageScopeSchema = type({
	provider: "string",
	"accountId?": "string",
	"projectId?": "string",
	"orgId?": "string",
	"modelId?": "string",
	"tier?": "string",
	"windowId?": "string",
	"shared?": "boolean",
	"sharedGroup?": "string",
});

const usageLimitSchema = type({
	id: "string",
	label: "string",
	scope: usageScopeSchema,
	"window?": usageWindowSchema,
	amount: usageAmountSchema,
	"status?": readEnumOrUnknown(usageStatusSchema),
	"modelUsages?": usageModelSharesSchema,
	"notes?": "string[]",
});

const usageResetCreditsSchema = type({
	availableCount: "number",
	"redeemableCount?": "number",
	"nextCreditId?": "string",
	"eligible?": "boolean",
	"reason?": "string",
	"cooldownUntil?": "string",
	"credits?": type({
		"id?": "string",
		"title?": "string",
		"program?": "string",
		"remainingCount?": "number",
		"usable?": "boolean",
		"requiresLimit?": "boolean",
		"clears?": "string[]",
		"blocking?": "string[]",
		"usedFractions?": { "[string]": "number" },
		"grantedAt?": "string",
		"expiresAt?": "string",
		"status?": "string",
	}).array(),
});

const usageCreditsSchema = type({
	balance: "string | null",
	unit: "'credits'",
	"hasCredits?": "boolean",
	"unlimited?": "boolean",
	"overageLimitReached?": "boolean",
	"spendCapReached?": "boolean",
	"includedUsageAllowed?": "boolean",
	funding: readEnumOrUnknown(usageCreditFundingSchema),
});

const arkUsageReportSchema = type({
	provider: "string",
	fetchedAt: "number",
	limits: usageLimitSchema.array(),
	"resetCredits?": usageResetCreditsSchema,
	"credits?": usageCreditsSchema,
	"notes?": "string[]",
	"metadata?": { "[string]": "unknown" },
	"raw?": "unknown",
});

/**
 * Broker `/v1/usage` response. Reports are full {@link UsageReport}s minus the
 * heavy provider-specific `raw` field (the server strips it before send) — we
 * keep `raw` optional in the underlying schema so a misconfigured broker that
 * forgot to strip still validates.
 */
export const usageResponseSchema: Type<UsageResponse, unknown> = type({
	generatedAt: "number",
	reports: arkUsageReportSchema.array(),
});

const usageHistoryEntrySchema = type({
	recordedAt: "number",
	provider: "string",
	accountKey: "string",
	"email?": "string",
	"accountId?": "string",
	limitId: "string",
	label: "string",
	"windowLabel?": "string",
	"usedFraction?": "number",
	"status?": readEnumOrUnknown(usageStatusSchema),
	"resetsAt?": "number",
});

/** Broker `/v1/usage/history` response — recorded usage-limit snapshots, oldest first. */
export const usageHistoryResponseSchema: Type<UsageHistoryResponse, unknown> = type({
	generatedAt: "number",
	entries: usageHistoryEntrySchema.array(),
});

const observedUsageEntrySchema = type({
	at: "number",
	provider: "string",
	model: "string",
	requests: "number",
	inputTokens: "number",
	outputTokens: "number",
	cacheReadTokens: "number",
	cacheWriteTokens: "number",
	costUsd: "number",
});

/** Broker `POST /v1/usage/observed` request — one client's batched observed usage. */
export const clientUsageReportRequestSchema: FluentType<ClientUsageReportRequest> = type({
	installId: "string",
	"hostname?": "string",
	"app?": "string",
	entries: observedUsageEntrySchema.array(),
});

export const clientUsageReportResponseSchema: FluentType<ClientUsageReportResponse> = type({
	ok: "boolean",
});

const clientUsageClientSummarySchema = type({
	installId: "string",
	"hostname?": "string",
	firstSeen: "number",
	lastSeen: "number",
	providers: type({
		"app?": "string",
		provider: "string",
		requests: "number",
		inputTokens: "number",
		outputTokens: "number",
		cacheReadTokens: "number",
		cacheWriteTokens: "number",
		costUsd: "number",
	}).array(),
});

/** Broker `GET /v1/usage/clients` response — per-client token burn aggregates. */
export const clientUsageSummaryResponseSchema: FluentType<ClientUsageSummaryResponse> = type({
	generatedAt: "number",
	clients: clientUsageClientSummarySchema.array(),
});

// ─── Refresh ─────────────────────────────────────────────────────────────────

export const credentialRefreshRequestSchema: FluentType<CredentialRefreshRequest> = type({
	"+": "reject",
	"heldAccessDigest?": type("string").narrow(
		(value, ctx) => /^[0-9a-f]{64}$/.test(value) || ctx.mustBe("a lowercase SHA-256 hex digest"),
	),
});

export const credentialRefreshResponseSchema: FluentType<CredentialRefreshResponse> = type({
	entry: credentialSnapshotEntrySchema,
});

// ─── Disable ─────────────────────────────────────────────────────────────────

export const credentialDisableRequestSchema: FluentType<{ cause?: string }> = type({
	"+": "reject",
	"cause?": "string",
});

export const credentialDisableResponseSchema: FluentType<CredentialDisableResponse> = type({
	ok: "boolean",
});

export const credentialDisableIfMatchesRequestSchema: FluentType<CredentialDisableIfMatchesRequest> = type({
	"+": "reject",
	"cause?": "string",
	expectedData: "string",
});

/** One disabled-credential tombstone — identity + cause, never token material. */
export const disabledCredentialSummarySchema: FluentType<DisabledCredentialSummary> = type({
	id: "number.integer",
	provider: type("string").atLeastLength(1),
	type: "'oauth' | 'api_key'",
	"email?": "string",
	"accountId?": "string",
	"orgId?": "string",
	"orgName?": "string",
	cause: "string",
	"disabledAtMs?": "number",
});

/** Broker `GET /v1/credentials/disabled` response. */
export const disabledCredentialsResponseSchema: FluentType<DisabledCredentialsResponse> = type({
	generatedAt: "number",
	disabled: disabledCredentialSummarySchema.array(),
});

// ─── Credential blocks ───────────────────────────────────────────────────────

export const credentialBlockRequestSchema: FluentType<CredentialBlockRequest> =
	credentialBlockSnapshotSchema.onUndeclaredKey("reject");

export const credentialBlockDeleteRequestSchema: FluentType<CredentialBlockDeleteRequest> = type({
	"+": "reject",
	providerKey: type("string").atLeastLength(1),
	blockScope: "string",
});

export const credentialBlockResponseSchema: FluentType<CredentialBlockResponse> = type({
	ok: "boolean",
});

export const credentialBlocksDeleteResponseSchema: FluentType<CredentialBlocksDeleteResponse> = type({
	ok: "boolean",
});

export const usageStaleResponseSchema: FluentType<UsageStaleResponse> = type({
	ok: "boolean",
});

// ─── Upload ──────────────────────────────────────────────────────────────────

export const credentialUploadRequestSchema: FluentType<CredentialUploadRequest> = type({
	"+": "reject",
	provider: type("string").atLeastLength(1),
	credential: writableAuthCredentialSchema,
});

export const credentialUploadResponseSchema: FluentType<CredentialUploadResponse> = type({
	entries: credentialSnapshotEntrySchema.array(),
});

// ─── Adopt ───────────────────────────────────────────────────────────────────

export const credentialAdoptRequestSchema: FluentType<CredentialAdoptRequest> = type({
	"+": "reject",
	provider: type("string").atLeastLength(1),
	credential: oauthCredentialSchema,
	sourceLease: type({
		"+": "reject",
		credentialId: "number.integer",
		owner: type("string").atLeastLength(1),
	}),
});

export const credentialAdoptResponseSchema: FluentType<CredentialAdoptResponse> = type({
	outcome: "'adopted' | 'held' | 'same-store' | 'rejected' | 'unserved' | 'failed'",
	"reason?": "string",
});
