import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	type AuthCredentialStore,
	AuthStorage,
	REMOTE_REFRESH_SENTINEL,
	type StoredAuthCredential,
} from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageReport } from "@oh-my-pi/pi-ai/usage";
import * as claudeUsage from "@oh-my-pi/pi-ai/usage/claude";
import { authFixture, oauthCredential, seededAuthStore } from "./helpers/uai1";

const EMAIL = "shared@example.com";
const TEAM_ORG = "org-team-1111";
const MAX_ORG = "org-max-2222";

const ACCOUNT = "account-shared";
const ACCOUNT_KEY = `account:${ACCOUNT}`;
const EMAIL_KEY = `email:${EMAIL}`;

type IdentityKind = "email" | "account" | "org";

function orgCredential(suffix: string, orgId?: string, identity: IdentityKind = "email") {
	return oauthCredential(suffix, {
		accountId: identity === "org" ? undefined : ACCOUNT,
		email: identity === "email" ? EMAIL : undefined,
		orgId,
	});
}

describe("anthropic org-scoped credential identity", () => {
	const fixture = authFixture({ disk: true });
	const save = (suffix: string, orgId?: string, identity?: IdentityKind) =>
		fixture.store.upsertAuthCredential("anthropic", orgCredential(suffix, orgId, identity));

	function expectIdentities(...keys: string[]): void {
		using db = new Database(fixture.dbPath, { readonly: true });
		const rows = db
			.query("SELECT identity_key, disabled_cause FROM auth_credentials WHERE provider = 'anthropic' ORDER BY id")
			.all();
		expect(rows).toEqual(keys.map(identity_key => ({ identity_key, disabled_cause: null })));
	}

	const sameOrg: { mode: string; before: IdentityKind; after: IdentityKind; beforeKey: string; afterKey: string }[] = [
		{ mode: "email", before: "email", after: "email", beforeKey: EMAIL_KEY, afterKey: EMAIL_KEY },
		{
			mode: "account without email",
			before: "account",
			after: "account",
			beforeKey: ACCOUNT_KEY,
			afterKey: ACCOUNT_KEY,
		},
		{ mode: "email recovery", before: "account", after: "email", beforeKey: ACCOUNT_KEY, afterKey: EMAIL_KEY },
		{ mode: "email loss", before: "email", after: "account", beforeKey: EMAIL_KEY, afterKey: ACCOUNT_KEY },
	];
	it.each(sameOrg)(
		"updates only the same-org row in place after $mode",
		async ({ before, after, beforeKey, afterKey }) => {
			await save("team", TEAM_ORG, before);
			await save("max", MAX_ORG, before);
			expectIdentities(`${beforeKey}|org:${TEAM_ORG}`, `${beforeKey}|org:${MAX_ORG}`);
			const [team, max] = fixture.store.listAuthCredentials("anthropic");

			await save("team-renewed", TEAM_ORG, after);
			expectIdentities(`${afterKey}|org:${TEAM_ORG}`, `${beforeKey}|org:${MAX_ORG}`);
			expect(fixture.store.listAuthCredentials("anthropic")).toEqual([
				{ ...team, credential: expect.objectContaining({ orgId: TEAM_ORG, access: "access-team-renewed" }) },
				max,
			]);
		},
	);

	const legacy: { name: string; before: IdentityKind; after: IdentityKind; beforeKey: string; afterKey: string }[] = [
		{ name: "legacy email", before: "email", after: "email", beforeKey: EMAIL_KEY, afterKey: EMAIL_KEY },
		{ name: "legacy account", before: "account", after: "account", beforeKey: ACCOUNT_KEY, afterKey: ACCOUNT_KEY },
		{
			name: "legacy account with recovered email",
			before: "account",
			after: "email",
			beforeKey: ACCOUNT_KEY,
			afterKey: EMAIL_KEY,
		},
	];
	it.each(legacy)(
		"claims the $name identity on an org-scoped login",
		async ({ before, after, beforeKey, afterKey }) => {
			await save("legacy", undefined, before);
			expectIdentities(beforeKey);
			await save("upgraded", TEAM_ORG, after);
			expectIdentities(`${afterKey}|org:${TEAM_ORG}`);
		},
	);

	it("claims an org-only row with recovered identity but never claims in reverse", async () => {
		await save("anonymous", TEAM_ORG, "org");
		expectIdentities(`org:${TEAM_ORG}`);
		await save("identified", TEAM_ORG);
		expectIdentities(`${EMAIL_KEY}|org:${TEAM_ORG}`);
		await save("anonymous-again", TEAM_ORG, "org");
		expectIdentities(`${EMAIL_KEY}|org:${TEAM_ORG}`, `org:${TEAM_ORG}`);
	});

	it("never claims across organizations or across bases for org-less logins", async () => {
		await save("team", TEAM_ORG);
		await save("max-no-email", MAX_ORG, "account");
		await save("legacy", undefined, "account");
		await save("orgless");
		expectIdentities(`${EMAIL_KEY}|org:${TEAM_ORG}`, `${ACCOUNT_KEY}|org:${MAX_ORG}`, ACCOUNT_KEY, EMAIL_KEY);
	});
});

function makeStore(
	rows: StoredAuthCredential[],
	getCredentialBlock?: AuthCredentialStore["getCredentialBlock"],
	updateAuthCredential?: AuthCredentialStore["updateAuthCredential"],
) {
	return seededAuthStore(rows, { getCredentialBlock, ...(updateAuthCredential ? { updateAuthCredential } : {}) });
}
function oauthRow(
	id: number,
	orgId?: string,
	orgName?: string,
	overrides?: { refresh?: string; expires?: number; omitEmail?: boolean },
): StoredAuthCredential {
	return {
		id,
		provider: "anthropic",
		credential: {
			type: "oauth",
			access: `oat-${id}`,
			refresh: overrides?.refresh ?? `refresh-${id}`,
			expires: overrides?.expires ?? Date.now() + 3_600_000,
			accountId: "account-shared",
			email: overrides?.omitEmail ? undefined : EMAIL,
			orgId,
			orgName,
		},
		disabledCause: null,
	};
}

/** Report carrying ONLY email identity — org attribution must come from the credential. */
function emailOnlyReport(): UsageReport {
	return {
		provider: "anthropic",
		fetchedAt: Date.now(),
		limits: [
			{
				id: "anthropic:5h",
				label: "5 Hour",
				scope: { provider: "anthropic", windowId: "5h" },
				window: { id: "5h", label: "5 Hour" },
				amount: { used: 42, limit: 100, unit: "percent" },
				status: "ok",
			},
		],
		metadata: { email: EMAIL, accountId: "account-shared" },
	};
}

describe("anthropic usage report dedupe partitions by org", () => {
	let storage: AuthStorage | null = null;

	afterEach(() => {
		storage?.close();
		storage = null;
		vi.restoreAllMocks();
	});

	it("keeps reports from two orgs on one email separate and attributes each to its org", async () => {
		storage = new AuthStorage(
			makeStore([oauthRow(1, TEAM_ORG, "Team Workspace"), oauthRow(2, MAX_ORG, "Personal Max")]),
			{
				usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
			},
		);
		await storage.credentials.reload();

		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => emailOnlyReport());

		const reports = ((await storage.usage.reports()) ?? []).filter(r => r.provider === "anthropic");
		expect(reports).toHaveLength(2);
		const orgIds = reports.map(report => report.metadata?.orgId).sort();
		expect(orgIds).toEqual([MAX_ORG, TEAM_ORG].sort());
		const orgNames = reports.map(report => report.metadata?.orgName).sort();
		expect(orgNames).toEqual(["Personal Max", "Team Workspace"].sort());
	});

	it("keeps no-email reports from two orgs separate via the account fallback", async () => {
		// The account UUID is shared across orgs; without the org-qualified
		// account fallback these two reports would either merge or lose their
		// dedupe identity entirely when the email cannot be recovered.
		storage = new AuthStorage(
			makeStore([
				oauthRow(1, TEAM_ORG, "Team Workspace", { omitEmail: true }),
				oauthRow(2, MAX_ORG, "Personal Max", { omitEmail: true }),
			]),
			{
				usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
			},
		);
		await storage.credentials.reload();

		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => ({
			...emailOnlyReport(),
			metadata: { accountId: "account-shared" },
		}));

		const reports = ((await storage.usage.reports()) ?? []).filter(r => r.provider === "anthropic");
		expect(reports).toHaveLength(2);
		const orgIds = reports.map(report => report.metadata?.orgId).sort();
		expect(orgIds).toEqual([MAX_ORG, TEAM_ORG].sort());
	});

	it("attaches the stored org name when the provider response already carries the org id", async () => {
		// Regression: the real Claude usage path stamps orgId from the
		// `anthropic-organization-id` response header, so the orgName fallback
		// must apply independently of the orgId fallback.
		storage = new AuthStorage(makeStore([oauthRow(1, TEAM_ORG, "Team Workspace")]), {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
		});
		await storage.credentials.reload();

		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => ({
			...emailOnlyReport(),
			metadata: { email: EMAIL, accountId: "account-shared", orgId: TEAM_ORG },
		}));

		const reports = ((await storage.usage.reports()) ?? []).filter(r => r.provider === "anthropic");
		expect(reports).toHaveLength(1);
		expect(reports[0]?.metadata?.orgId).toBe(TEAM_ORG);
		expect(reports[0]?.metadata?.orgName).toBe("Team Workspace");
	});

	it("still merges org-less reports with the same email into one row", async () => {
		storage = new AuthStorage(makeStore([oauthRow(1), oauthRow(2)]), {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
		});
		await storage.credentials.reload();

		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => emailOnlyReport());

		const reports = ((await storage.usage.reports()) ?? []).filter(r => r.provider === "anthropic");
		expect(reports).toHaveLength(1);
	});
});

describe("broker-backed refresh row addressing", () => {
	let storage: AuthStorage | null = null;

	afterEach(() => {
		storage?.close();
		storage = null;
		vi.restoreAllMocks();
	});

	it("persists a refresh into the refreshed org's row, not the first sentinel row", async () => {
		// Broker snapshots replace every refresh token with the shared
		// REMOTE_REFRESH_SENTINEL. The sentinel must not act as row identity:
		// with two same-email orgs, refreshing the expired Max row previously
		// matched the Team row first and persisted the new token there.
		const teamRow = oauthRow(1, TEAM_ORG, "Team Workspace", { refresh: REMOTE_REFRESH_SENTINEL });
		const maxRow = oauthRow(2, MAX_ORG, "Personal Max", {
			refresh: REMOTE_REFRESH_SENTINEL,
			expires: Date.now() - 1_000,
		});
		const updates: number[] = [];
		storage = new AuthStorage(
			makeStore([teamRow, maxRow], id => {
				updates.push(id);
			}),
			{
				usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
				refreshOAuthCredential: async () => ({
					access: "refreshed-access",
					refresh: REMOTE_REFRESH_SENTINEL,
					expires: Date.now() + 3_600_000,
				}),
			},
		);
		await storage.credentials.reload();

		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => emailOnlyReport());

		await storage.usage.reports();
		// Only the expired Max row (id 2) was rewritten; the Team row was never touched.
		expect(updates).toEqual([2]);
	});
});
