import { Database } from "bun:sqlite";
import { afterEach, expect, test, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore, type UsageHistoryEntry } from "@oh-my-pi/pi-ai";
import { startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import type { ClientUsageSummary } from "@oh-my-pi/pi-ai/usage";
import { formatClientUsage } from "@oh-my-pi/pi-coding-agent/cli/usage-cli";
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

test("broker labels cannot clear the terminal or split a usage row", () => {
	const totals = { requests: 1, inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
	const source = { ...totals, client: "a\x1b[2Jb", account: "email:x\ny" };
	const providers = [{ ...totals, provider: "p", sources: [source] }];
	const text = formatClientUsage([{ installId: "laptop", firstSeen: 0, lastSeen: 0, providers }], 0, 0);
	expect(text).toMatch(/ab +p +email:x y +1/);
	expect(text).not.toContain("\x1b[2J");
});

test("omp usage clients --redact tells accounts apart without revealing any of them", async () => {
	const { brokerStore, handle } = serveBroker();
	// Keys contained in one another leave a revealing mask nothing to show but a whole key.
	const accounts = ["account:123", "account:1234", "account:5", "email:dev@example.com|org:team"];
	const at = Date.now();
	brokerStore.recordClientUsage({
		installId: "laptop",
		client: "ci",
		entries: accounts.map((account, index) => ({
			at,
			provider: "anthropic",
			model: "claude-x",
			account,
			requests: 1,
			inputTokens: 10 - index,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			costUsd: 0,
		})),
	});
	try {
		const read = async (redact: boolean) => {
			const { clients } = await runUsageJson<ClientUsageSummary>({ action: "clients", redact });
			return clients[0]?.providers[0]?.sources?.map(source => [source.client, source.account]);
		};
		expect(await read(false)).toEqual(accounts.map(account => ["ci", account]));
		expect(await read(true)).toEqual(accounts.map((_, index) => ["ci", `account ${index + 1}`]));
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
