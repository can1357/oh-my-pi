import { Database } from "bun:sqlite";
import { afterEach, expect, test, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore, type UsageHistoryEntry } from "@oh-my-pi/pi-ai";
import { startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import type { ClientUsageSummary } from "@oh-my-pi/pi-ai/usage";
import { memoryAuthStorage, runUsageJson, useUsageEnv } from "./helpers/tcodingagen35-usage";

const BROKER_ENV = ["OMP_AUTH_BROKER_URL", "OMP_AUTH_BROKER_TOKEN"] as const;
const savedEnv = BROKER_ENV.map(key => process.env[key]);

afterEach(() => {
	vi.restoreAllMocks();
	BROKER_ENV.forEach((key, index) => {
		if (savedEnv[index] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[index];
	});
});

/** Points `omp usage` at a broker over an empty store. */
function serveBroker() {
	const brokerStore = new SqliteAuthCredentialStore(new Database(":memory:"));
	const handle = startAuthBroker({
		storage: new AuthStorage(brokerStore),
		bind: "127.0.0.1:0",
		bearerTokens: ["history-bearer"],
		disableRefresher: true,
	});
	process.env.OMP_AUTH_BROKER_URL = handle.url;
	process.env.OMP_AUTH_BROKER_TOKEN = "history-bearer";
	useUsageEnv(memoryAuthStorage());
	return { brokerStore, handle };
}

test("omp usage clients --redact masks the accounts it names and keeps the gateway client", async () => {
	const { brokerStore, handle } = serveBroker();
	brokerStore.recordClientUsage({
		installId: "laptop",
		client: "ci",
		entries: [
			{
				at: Date.now(),
				provider: "anthropic",
				model: "claude-x",
				account: "email:dev@example.com|org:team",
				requests: 1,
				inputTokens: 10,
				outputTokens: 1,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				costUsd: 0,
			},
		],
	});
	try {
		const read = async (redact: boolean) =>
			(await runUsageJson<ClientUsageSummary>({ action: "clients", redact })).clients[0]?.providers[0]?.sources?.[0];
		expect(await read(false)).toMatchObject({ client: "ci", account: "email:dev@example.com|org:team" });
		const redacted = await read(true);
		expect(redacted?.client).toBe("ci");
		expect(redacted?.account).not.toMatch(/dev|example|team/);
	} finally {
		await handle.close();
		brokerStore.close();
	}
});

test("omp usage --history reads the broker host's record, not the client's own store", async () => {
	const { brokerStore, handle } = serveBroker();
	const now = Date.now();
	const snapshot = (provider: string, agoMs: number, usedFraction: number): UsageHistoryEntry => ({
		recordedAt: now - agoMs,
		provider,
		accountKey: `${provider}-account`,
		limitId: `${provider}:5h`,
		label: "5 Hour",
		windowLabel: "5h",
		usedFraction,
		status: "ok",
	});
	brokerStore.recordUsageSnapshots([
		snapshot("anthropic", 3 * 3_600_000, 0.25),
		snapshot("anthropic", 3_600_000, 0.75),
		snapshot("openai-codex", 3_600_000, 0.5),
	]);
	try {
		const output = await runUsageJson<{ entries: UsageHistoryEntry[] }>({
			history: true,
			days: 1,
			provider: "anthropic",
		});
		expect(output.entries.map(entry => [entry.provider, entry.usedFraction])).toEqual([
			["anthropic", 0.25],
			["anthropic", 0.75],
		]);
	} finally {
		await handle.close();
		brokerStore.close();
	}
});
