import { describe, expect, test } from "bun:test";
import type { StoredAuthCredential, UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { stencilUsageProvider } from "@oh-my-pi/pi-ai/usage/stencil";
import { quotaFromReports } from "../src/modes/interactive/status-quota";
import {
	limitMatchesActiveAccount,
	reportMatchesActiveAccount,
} from "../src/slash-commands/helpers/active-oauth-account";
import { toLogoutAccounts } from "../src/slash-commands/helpers/logout";

function makeLimit(scope: Partial<UsageLimit["scope"]> = {}): UsageLimit {
	return {
		id: "limit-1",
		label: "Requests",
		scope: { provider: "anthropic", ...scope },
		amount: { usedFraction: 0.5, unit: "percent" },
	};
}

function makeReport(overrides: Partial<UsageReport> = {}): UsageReport {
	return {
		provider: "anthropic",
		fetchedAt: Date.now(),
		limits: [makeLimit()],
		...overrides,
	};
}

type Identity = Parameters<typeof limitMatchesActiveAccount>[2];

function matches(identity: Identity, metadata?: UsageReport["metadata"], scope?: Partial<UsageLimit["scope"]>) {
	return limitMatchesActiveAccount(makeReport({ metadata }), makeLimit(scope), identity);
}

const email = "shared@example.com";
const team = "org-team";
const accountId = "account-shared";

test("Stencil shows quota and banked resets only for the signed-in member of a workspace", async () => {
	const provider = "stencil";
	const member = { accountId, email };
	const report = await stencilUsageProvider.fetchUsage(
		{ provider, credential: { type: "oauth", accessToken: "token", ...member } },
		{
			fetch: async () =>
				Response.json({
					workspaceId: "wrk_shared",
					plan: { status: "active", name: "Max" },
					windows: { rolling5h: { usedFraction: 0.25 }, weekly7d: { usedFraction: 0.5 } },
					resets: { available: 1, redeemable: 1, credits: [{ id: "credit" }] },
				}),
		},
	);
	if (!report) throw new Error("Expected Stencil usage report");
	const quota = (identity: typeof member) =>
		quotaFromReports([report], { provider, identity }, { limitMatchesActiveAccount }, report.fetchedAt);
	expect(reportMatchesActiveAccount(report, member)).toBe(true);
	expect(quota(member)).toMatchObject({
		tier: "Max",
		fiveHour: { percent: 25 },
		sevenDay: { percent: 50 },
		resetCredits: { bankedCount: 1, redeemableCount: 1 },
	});
	for (const other of [
		{ accountId: "wrk_shared", email },
		{ accountId, email: "other@example.com" },
	]) {
		expect(reportMatchesActiveAccount(report, other)).toBe(false);
		expect(quota(other)).toBeUndefined();
	}
});

describe("limitMatchesActiveAccount", () => {
	test("matches case-insensitive account ids in camel/snake metadata and scope", () => {
		const identity = { accountId: "ACC-1" };
		expect(matches(identity, { accountId: "acc-1" })).toBe(true);
		expect(matches(identity, { account_id: "acc-1" })).toBe(true);
		expect(matches(identity, undefined, { accountId: "acc-1" })).toBe(true);
		expect(matches(identity, { accountId: "acc-2" })).toBe(false);
	});

	test("matches email in metadata, never in scope.accountId", () => {
		expect(matches({ email }, { email: email.toUpperCase() })).toBe(true);
		expect(matches({ email }, undefined, { accountId: email })).toBe(false);
	});

	test("matches project id in scope or metadata", () => {
		const identity = { projectId: "project" };
		expect(matches(identity, undefined, identity)).toBe(true);
		expect(matches(identity, identity)).toBe(true);
		expect(matches(identity, undefined, { projectId: "other" })).toBe(false);
	});

	test("requires an identity", () => {
		expect(matches(undefined, { email })).toBe(false);
		expect(matches({}, { email })).toBe(false);
	});

	test("matches a shared email only when both sides have the same org or neither has one", () => {
		const legacy = { email, accountId };
		const member = { ...legacy, orgId: team };
		expect(matches(member, { email, orgId: team })).toBe(true);
		expect(matches(member, { email, orgId: "other" })).toBe(false);
		expect(matches(member, { email })).toBe(false);
		expect(matches(legacy, { email, orgId: team })).toBe(false);
		expect(matches(legacy, { email })).toBe(true);
	});

	test("does not match a teammate even when the workspace account id is shared", () => {
		const member = { email, accountId, orgId: team };
		expect(matches(member, { email, orgId: team })).toBe(true);
		expect(matches(member, { email: "teammate@example.com", orgId: team })).toBe(false);
		const report = makeReport({
			provider: "openai-codex",
			metadata: { ...member, email: "teammate@example.com" },
		});
		expect(limitMatchesActiveAccount(report, makeLimit({ accountId }), member)).toBe(false);
	});

	test("a shared email does not mark a different workspace's scoped column active", () => {
		const identity = { email, accountId: "ws-personal" };
		expect(matches(identity, { email }, { provider: "openai-codex", accountId: "ws-team" })).toBe(false);
		expect(matches(identity, { email }, { provider: "openai-codex", accountId: "ws-personal" })).toBe(true);
	});

	test("matches on the org alone when no member identity is known", () => {
		expect(matches({ orgId: team }, { email, orgId: team })).toBe(true);
		expect(matches({ orgId: team }, { orgId: "other" })).toBe(false);
	});

	test("a credential pin accepts only a contributing credential row", () => {
		const pin = { credentialId: 4 };
		expect(matches(pin, { credentialId: 4 })).toBe(true);
		expect(matches(pin, { credentialId: 2 })).toBe(false);
		expect(matches(pin, { email, accountId })).toBe(false);
		const merged = { credentialId: 2, credentialIds: [2, 4] };
		expect(matches({ credentialId: 2 }, merged)).toBe(true);
		expect(matches(pin, merged)).toBe(true);
		expect(matches({ credentialId: 7 }, merged)).toBe(false);
	});
});

test("reportMatchesActiveAccount requires at least one matching limit", () => {
	const report = makeReport({ limits: [makeLimit({ accountId: "other" }), makeLimit({ accountId })] });
	expect(reportMatchesActiveAccount(report, { accountId })).toBe(true);
	expect(reportMatchesActiveAccount(report, { accountId: "missing" })).toBe(false);
	expect(reportMatchesActiveAccount(makeReport({ limits: [], metadata: { email } }), { email })).toBe(false);
});

describe("toLogoutAccounts org scoping", () => {
	function oauthRow(
		id: number,
		orgId?: string,
		orgName?: string,
		identity?: { email?: string; accountId?: string },
	): StoredAuthCredential {
		return {
			id,
			provider: "anthropic",
			credential: {
				type: "oauth",
				access: `access-${id}`,
				refresh: `refresh-${id}`,
				expires: Date.now() + 60_000,
				accountId: identity?.accountId ?? "account-shared",
				email: identity?.email ?? "shared@example.com",
				orgId,
				orgName,
			},
			disabledCause: null,
		};
	}

	const rows = [oauthRow(1, team, "Team Workspace"), oauthRow(2, "org-max", "Personal Max"), oauthRow(3)];

	function activeIds(activeIdentity: Identity, credentials = rows) {
		return toLogoutAccounts("anthropic", credentials, { activeIdentity })
			.filter(account => account.active)
			.map(account => account.credentialId);
	}

	test("distinguishes org-scoped and legacy rows sharing an email", () => {
		expect(activeIds({ email, accountId, orgId: "org-max" })).toEqual([2]);
		expect(activeIds({ email, accountId })).toEqual([3]);
		expect(activeIds({ orgId: team })).toEqual([1]);
		expect(
			toLogoutAccounts("anthropic", rows)
				.map(account => account.label)
				.sort(),
		).toEqual([email, `${email} (Personal Max)`, `${email} (Team Workspace)`]);
	});

	test("does not mark a different member of the active org", () => {
		const alice = { email: "alice@example.com", accountId: "alice" };
		const bob = { email: "bob@example.com", accountId: "bob" };
		expect(
			activeIds({ ...alice, orgId: team }, [oauthRow(1, team, "Team", alice), oauthRow(2, team, "Team", bob)]),
		).toEqual([1]);
	});
});
