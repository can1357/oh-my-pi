import { afterEach, expect, it, setSystemTime } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { anthropicTeamDailyResetAt, AnthropicApiError } from "@oh-my-pi/pi-ai/error";
import type { UsageProvider } from "@oh-my-pi/pi-ai/usage";
import { parseClaudeUsagePayload } from "@oh-my-pi/pi-ai/usage/claude";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { oauthCredential } from "./helpers/uai1";

const provider = "anthropic";
const modelId = "claude-opus-5-6";
const now = Date.parse("2026-12-31T09:22:09Z");
const resetsAt = Date.parse("2026-12-31T15:29:00Z");
const teamLimit =
	"You've reached your team's shared daily usage limit. It resets on December 31 at 15:29 UTC. To continue, ask your admin for more usage credits.";
const usageProvider: UsageProvider = {
	id: provider,
	fetchUsage: async ({ credential }) =>
		parseClaudeUsagePayload(
			{
				five_hour: { utilization: 0, resets_at: "2026-12-31T14:00:00Z" },
				seven_day: { utilization: 0, resets_at: "2027-01-03T14:00:00Z" },
			},
			credential,
		),
};

async function refusal(message: string): Promise<AnthropicApiError> {
	return AnthropicApiError.fromResponse(
		Response.json(
			{ type: "error", error: { type: "rate_limit_error", message } },
			{
				status: 429,
				headers: { "retry-after": "22011", "x-should-retry": "false" },
			},
		),
	);
}

const options = { usageProviderResolver: (id: string) => (id === provider ? usageProvider : undefined) };

afterEach(() => setSystemTime());

it("reads a headerless stream refusal across the UTC year boundary without treating a 403 as quota", () => {
	setSystemTime(new Date("2026-12-31T23:59:00Z"));
	const errorMessage = teamLimit.replace("December 31 at 15:29", "January 1 at 00:01");
	expect(anthropicTeamDailyResetAt(provider, { errorStatus: 429, errorMessage })).toBe(
		Date.parse("2027-01-01T00:01:00Z"),
	);
	expect(anthropicTeamDailyResetAt(provider, { errorStatus: 403, errorMessage })).toBeUndefined();
});

it("skips all known Team seats until the daily reset and reports the cap alongside personal limits", async () => {
	setSystemTime(new Date(now));
	const dir = await TempDir.create();
	const path = dir.join("agent.db");
	const store = await SqliteAuthCredentialStore.open(path);
	const auth = new AuthStorage(store, options);
	const peer = await AuthStorage.create(path, options);
	try {
		for (const seat of ["a", "b"]) {
			await store.saveOAuth(
				provider,
				oauthCredential(seat, { accountId: seat, orgId: "team", expires: resetsAt + 3_600_000 }),
			);
		}
		await auth.credentials.reload();
		await peer.credentials.reload();
		const [a, b] = store.listAuthCredentials(provider);
		auth.sessions.pin(provider, "parent", a.id);
		peer.sessions.pin(provider, "child", b.id);
		const rotation = await auth.limits.rotate(provider, "parent", {
			credentialId: a.id,
			error: await refusal(teamLimit),
			modelId,
			waitForSibling: false,
		});
		const childKey = await peer.keys.get(provider, "child", { modelId });
		const reports = await peer.usage.reports({ provider });
		const teamResets = reports?.flatMap(report =>
			report.limits.flatMap(limit => (limit.status === "exhausted" ? [limit.window?.resetsAt] : [])),
		);
		expect({ switched: rotation.switched, childKey, teamResets }).toEqual({
			switched: false,
			childKey: undefined,
			teamResets: [resetsAt, resetsAt],
		});
		for (const report of reports ?? []) {
			expect(report.limits.filter(limit => limit.status === "ok").map(limit => limit.amount.usedFraction)).toEqual([
				0, 0,
			]);
		}

		await store.saveOAuth(provider, oauthCredential("new-seat", { accountId: "new-seat", orgId: "team" }));
		expect(await peer.keys.get(provider, "new-session", { modelId })).toBeUndefined();

		await store.saveOAuth(provider, oauthCredential("other", { accountId: "other", orgId: "unrelated" }));
		expect(await peer.keys.get(provider, "child", { modelId })).toBe("access-other");
		setSystemTime(new Date(resetsAt));
		expect(
			(await peer.usage.reports({ provider }))?.flatMap(report =>
				report.limits.filter(limit => limit.status === "exhausted"),
			),
		).toEqual([]);
		peer.sessions.pin(provider, "after-reset", b.id);
		expect(await peer.keys.get(provider, "after-reset", { modelId })).toBe("access-b");
	} finally {
		peer.close();
		auth.close();
		await dir.remove();
	}
});

it.each([
	["shared Team 429", teamLimit, "access-other"],
	["personal 429", "You've reached your personal daily usage limit.", "access-b"],
])("keeps independent capacity available after a %s", async (_label, message, expectedKey) => {
	setSystemTime(new Date(now));
	const auth = await AuthStorage.create(":memory:", options);
	try {
		await auth.credentials.set(provider, [
			oauthCredential("a", { accountId: "a", orgId: "team" }),
			oauthCredential("b", { accountId: "b", orgId: "team" }),
			oauthCredential("other", { accountId: "other", orgId: "unrelated" }),
		]);
		const [a, b] = auth.credentials.list(provider);
		const rotation = await auth.limits.rotate(provider, "parent", {
			credentialId: a.id,
			error: await refusal(message),
			modelId,
		});
		auth.sessions.pin(provider, "child", b.id);
		expect(rotation.switched).toBe(true);
		expect(await auth.keys.get(provider, "child", { modelId })).toBe(expectedKey);
	} finally {
		auth.close();
	}
});
