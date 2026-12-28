import { describe, expect, test } from "bun:test";
import { Type, type } from "@oh-my-pi/omptype";
import * as wireSchemas from "@oh-my-pi/pi-ai/auth-broker/wire-schemas";

const REFRESHER = {
	enabled: false,
	intervalMs: 60_000,
	skewMs: 300_000,
	nextSweepInMs: Number.MAX_SAFE_INTEGER,
};
const BLOCK = {
	providerKey: "anthropic:oauth",
	blockScope: "tier:fable",
	blockedUntilMs: 4_000,
	updatedAtMs: 3_000,
};
const REMOTE_OAUTH = {
	type: "oauth",
	access: "access",
	refresh: "__remote__",
	expires: 5_000,
	tokenUrl: "https://example.test/token",
	clientId: "provider-client",
};
const REAL_OAUTH = { ...REMOTE_OAUTH, refresh: "real-refresh" };
const API_KEY = { type: "api_key", key: "secret", source: "login" };
const CREDENTIAL_ENTRY = {
	id: 7,
	provider: "anthropic",
	credential: REMOTE_OAUTH,
	identityKey: "account:test",
};
const SNAPSHOT_ENTRY = {
	...CREDENTIAL_ENTRY,
	rotatesInMs: null,
	blocks: [BLOCK],
};
const SNAPSHOT = {
	generation: 2,
	generatedAt: 1_000,
	serverNowMs: 2_000,
	refresher: REFRESHER,
	credentials: [SNAPSHOT_ENTRY],
};
const STREAM_SNAPSHOT = { kind: "snapshot", ...SNAPSHOT };
const STREAM_ENTRY = {
	kind: "entry",
	generation: 3,
	serverNowMs: 2_500,
	refresher: REFRESHER,
	entry: SNAPSHOT_ENTRY,
};
const STREAM_REMOVED = {
	kind: "removed",
	generation: 4,
	serverNowMs: 3_000,
	refresher: REFRESHER,
	id: 7,
};
const USAGE_REPORT = {
	provider: "anthropic",
	fetchedAt: 2_000,
	limits: [
		{
			id: "rolling",
			label: "Rolling window",
			scope: {
				provider: "anthropic",
				windowId: "rolling",
				shared: true,
				sharedGroup: "3p:rolling",
				providerExtension: true,
			},
			window: { id: "rolling", label: "5 hour", durationMs: 18_000_000 },
			amount: { used: 1, limit: 10, remaining: 9, unit: "tokens", providerExtension: "kept" },
			status: "ok",
			notes: ["limit note"],
			providerExtension: 1,
		},
	],
	notes: ["report note"],
	metadata: { plan: "max" },
	raw: { providerPayload: true },
	providerExtension: "kept",
};
const OBSERVED_USAGE = {
	at: 1_000,
	provider: "anthropic",
	model: "claude",
	requests: 1,
	inputTokens: 2,
	outputTokens: 3,
	cacheReadTokens: 4,
	cacheWriteTokens: 5,
	costUsd: 0.01,
};

type SchemaName = keyof typeof wireSchemas;

const validSamples: Record<SchemaName, unknown> = {
	oauthCredentialSchema: REAL_OAUTH,
	remoteOauthCredentialSchema: REMOTE_OAUTH,
	apiKeyCredentialSchema: API_KEY,
	writableAuthCredentialSchema: REAL_OAUTH,
	snapshotCredentialSchema: REMOTE_OAUTH,
	credentialSnapshotEntrySchema: CREDENTIAL_ENTRY,
	credentialBlockSnapshotSchema: BLOCK,
	snapshotEntrySchema: SNAPSHOT_ENTRY,
	refresherScheduleSchema: REFRESHER,
	snapshotResponseSchema: SNAPSHOT,
	snapshotStreamSnapshotEventSchema: STREAM_SNAPSHOT,
	snapshotStreamEntryEventSchema: STREAM_ENTRY,
	snapshotStreamRemovedEventSchema: STREAM_REMOVED,
	snapshotStreamEventSchema: STREAM_ENTRY,
	healthzResponseSchema: { ok: true, version: "contract" },
	usageResponseSchema: { generatedAt: 2_000, reports: [USAGE_REPORT] },
	usageHistoryResponseSchema: {
		generatedAt: 2_000,
		entries: [
			{
				recordedAt: 1_000,
				provider: "anthropic",
				accountKey: "account:test",
				limitId: "rolling",
				label: "Rolling window",
				usedFraction: 0.1,
				status: "ok",
			},
		],
	},
	clientUsageReportRequestSchema: { installId: "install", hostname: "host", app: "robomp", entries: [OBSERVED_USAGE] },
	clientUsageReportResponseSchema: { ok: true },
	clientUsageSummaryResponseSchema: {
		generatedAt: 2_000,
		clients: [
			{
				installId: "install",
				hostname: "host",
				firstSeen: 1_000,
				lastSeen: 2_000,
				providers: [{ ...OBSERVED_USAGE, app: "robomp", firstSeen: undefined, at: undefined, model: undefined }],
			},
		],
	},
	credentialRefreshRequestSchema: {},
	credentialRefreshResponseSchema: { entry: CREDENTIAL_ENTRY },
	credentialDisableRequestSchema: {},
	credentialDisableResponseSchema: { ok: true },
	credentialDisableIfMatchesRequestSchema: { cause: "refresh failed", expectedData: '{"access":"a"}' },
	disabledCredentialSummarySchema: {
		id: 7,
		provider: "anthropic",
		type: "oauth",
		email: "user@example.test",
		cause: "revoked",
		disabledAtMs: 2_000,
	},
	disabledCredentialsResponseSchema: {
		generatedAt: 2_000,
		disabled: [{ id: 7, provider: "anthropic", type: "oauth", cause: "revoked" }],
	},
	credentialBlockRequestSchema: BLOCK,
	credentialBlockDeleteRequestSchema: { providerKey: BLOCK.providerKey, blockScope: BLOCK.blockScope },
	credentialBlockResponseSchema: { ok: true },
	credentialBlocksDeleteResponseSchema: { ok: true },
	usageStaleResponseSchema: { ok: true },
	credentialUploadRequestSchema: { provider: "anthropic", credential: REAL_OAUTH },
	credentialUploadResponseSchema: { entries: [CREDENTIAL_ENTRY] },
	credentialAdoptRequestSchema: {
		provider: "anthropic",
		credential: REAL_OAUTH,
		sourceLease: { credentialId: 1, owner: "migrate" },
	},
	credentialAdoptResponseSchema: { outcome: "adopted" },
};

function accept(schema: Type, input: unknown): unknown {
	const result = schema(input);
	if (result instanceof type.errors) throw new Error(`Expected schema acceptance: ${result.summary}`);
	return result;
}

describe("auth-broker public wire schemas", () => {
	test("every export is an ArkType schema accepting its sample", () => {
		expect(Object.keys(wireSchemas).sort()).toEqual(Object.keys(validSamples).sort());
		for (const [name, schema] of Object.entries(wireSchemas)) {
			expect(schema).toBeInstanceOf(Type);
			accept(schema, validSamples[name as SchemaName]);
		}
	});

	const routing = { region: "eu" };
	test.each<[SchemaName, unknown]>([
		["oauthCredentialSchema", { ...REAL_OAUTH, ...routing }],
		["remoteOauthCredentialSchema", { ...REMOTE_OAUTH, ...routing }],
		// Empty scope addresses the global block row.
		["credentialBlockRequestSchema", { providerKey: BLOCK.providerKey, blockScope: "", blockedUntilMs: 1 }],
		["credentialBlockDeleteRequestSchema", { providerKey: BLOCK.providerKey, blockScope: "" }],
		// Responses carrying fields a newer broker adds stay readable.
		["healthzResponseSchema", { ok: true, extra: true }],
		["snapshotStreamEventSchema", { ...STREAM_REMOVED, extra: true }],
		[
			"snapshotResponseSchema",
			{
				...SNAPSHOT,
				extra: true,
				refresher: { ...REFRESHER, extra: true },
				credentials: [
					{
						...SNAPSHOT_ENTRY,
						extra: true,
						credential: { ...API_KEY, extra: true },
						blocks: [{ ...BLOCK, extra: true }],
					},
				],
			},
		],
	])("%s accepts boundary case %#", (name, input) => {
		accept(wireSchemas[name], input);
	});

	test.each<[SchemaName, unknown]>([
		// The refresh sentinel separates real from remote OAuth credentials.
		["oauthCredentialSchema", REMOTE_OAUTH],
		["remoteOauthCredentialSchema", REAL_OAUTH],
		["oauthCredentialSchema", { ...REAL_OAUTH, access: "" }],
		["oauthCredentialSchema", { ...REAL_OAUTH, region: 42 }],
		["remoteOauthCredentialSchema", { ...REMOTE_OAUTH, region: 42 }],
		["apiKeyCredentialSchema", { ...API_KEY, extra: true }],
		["apiKeyCredentialSchema", { ...API_KEY, source: "environment" }],
		["credentialUploadRequestSchema", { provider: "", credential: REAL_OAUTH }],
		// A redacted login has no refresh token to take over.
		[
			"credentialAdoptRequestSchema",
			{ provider: "anthropic", credential: REMOTE_OAUTH, sourceLease: { credentialId: 1, owner: "migrate" } },
		],
		// Write envelopes are closed: a missing provider key or extra field must not widen a write.
		["credentialBlockRequestSchema", { ...BLOCK, extra: true }],
		["credentialBlockDeleteRequestSchema", { providerKey: "", blockScope: "" }],
		["credentialBlockDeleteRequestSchema", { ...BLOCK }],
		["credentialRefreshRequestSchema", { heldAccessDigest: 1 }],
		["credentialRefreshRequestSchema", { heldAccessDigest: "" }],
		["credentialRefreshRequestSchema", { heldAccessDigest: "A".repeat(64) }],
		["credentialRefreshRequestSchema", { heldAccessDigest: "a".repeat(63) }],
		["credentialRefreshRequestSchema", { heldAccessDigest: "g".repeat(64) }],
		["credentialRefreshRequestSchema", { heldAccessDigest: "a".repeat(64), extra: true }],
		["credentialDisableRequestSchema", { cause: 1 }],
		["credentialDisableRequestSchema", { extra: true }],
		["credentialDisableIfMatchesRequestSchema", { cause: "refresh failed" }],
		["credentialDisableIfMatchesRequestSchema", { expectedData: "{}", extra: true }],
		["snapshotResponseSchema", { ...SNAPSHOT, generation: 1.5 }],
		["snapshotEntrySchema", { ...SNAPSHOT_ENTRY, id: 1.5 }],
		["snapshotStreamEventSchema", { ...STREAM_ENTRY, kind: "snapshot" }],
		["snapshotStreamEventSchema", { kind: "unknown" }],
	])("%s rejects case %#", (name, input) => {
		expect(wireSchemas[name](input)).toBeInstanceOf(type.errors);
	});

	test("round-trips credentials unchanged", () => {
		expect(accept(wireSchemas.oauthCredentialSchema, REAL_OAUTH)).toEqual(REAL_OAUTH);
		expect(accept(wireSchemas.remoteOauthCredentialSchema, REMOTE_OAUTH)).toEqual(REMOTE_OAUTH);
	});

	test("preserves usage extensions and reads enum values a newer broker adds as unknown", () => {
		const response = { generatedAt: 2_000, reports: [USAGE_REPORT] };
		expect(accept(wireSchemas.usageResponseSchema, response)).toEqual(response);
		accept(wireSchemas.usageResponseSchema, { ...response, extra: true });
		const limit = { ...USAGE_REPORT.limits[0], amount: { unit: "seconds" }, status: "critical" };
		const credits = { balance: "12.50", unit: "credits", funding: "prepaid" };
		const usage = accept(wireSchemas.usageResponseSchema, {
			...response,
			reports: [{ ...USAGE_REPORT, limits: [limit], credits }],
		});
		expect(usage).toMatchObject({
			reports: [
				{
					limits: [{ amount: { unit: "unknown" }, status: "unknown" }],
					credits: { balance: "12.50", funding: "unknown" },
				},
			],
		});
		expect(
			wireSchemas.usageResponseSchema({
				...response,
				reports: [{ ...USAGE_REPORT, limits: [{ ...USAGE_REPORT.limits[0], status: 1 }] }],
			}),
		).toBeInstanceOf(type.errors);
	});
});
