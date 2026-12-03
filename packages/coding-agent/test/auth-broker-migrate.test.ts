import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { runAuthBrokerCommand } from "@oh-my-pi/pi-coding-agent/cli/auth-broker-cli";
import { getAgentDbPath, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { captureStdout, saveEnv, startTestBroker, type TestBroker } from "./helpers/t-coding-agen-41";

const TEAM_ORG = "org-team-1111";
const TOKEN = "broker-migrate-bearer";

type OAuthRow = Record<string, unknown> & { refresh: string };

const oauth = (row: OAuthRow, ttlMs = 3_600_000) => ({
	type: "oauth" as const,
	access: `access-${row.refresh}`,
	expires: Date.now() + ttlMs,
	...row,
});

const migrate = () =>
	captureStdout(() => runAuthBrokerCommand({ action: "migrate", flags: { fromLocal: true, includeOauth: true } }));

async function seedLocal(provider: string, ...rows: OAuthRow[]): Promise<void> {
	const store = await SqliteAuthCredentialStore.open(getAgentDbPath());
	try {
		for (const row of rows) await store.upsertAuthCredential(provider, oauth(row));
	} finally {
		store.close();
	}
}

describe("auth-broker migrate", () => {
	let agentDir = "";
	let brokerDir = "";
	let restoreEnv: () => void;
	let broker: TestBroker;

	/** Stores `row` on the broker as its newer copy, then makes the broker serve it. */
	async function seedBroker(provider: string, row: OAuthRow): Promise<void> {
		await broker.store.upsertAuthCredential(provider, oauth(row, 7_200_000));
		await broker.storage.credentials.reload();
	}

	beforeEach(async () => {
		restoreEnv = saveEnv(["OMP_AUTH_BROKER_URL", "OMP_AUTH_BROKER_TOKEN"]);
		agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-migrate-client-"));
		brokerDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-migrate-broker-"));
		setAgentDir(agentDir);
		broker = await startTestBroker(path.join(brokerDir, "agent.db"), TOKEN);
		process.env.OMP_AUTH_BROKER_URL = broker.url;
		process.env.OMP_AUTH_BROKER_TOKEN = TOKEN;
	});

	afterEach(async () => {
		await broker[Symbol.asyncDispose]();
		await removeWithRetries(agentDir);
		await removeWithRetries(brokerDir);
		restoreEnv();
	});

	test("rerun skips an already-migrated org-only row instead of re-uploading a stale refresh token", async () => {
		// Login recovered neither email nor account: the org id is the only identity the snapshot can echo back.
		await seedLocal("anthropic", { refresh: "refresh-local-stale", orgId: TEAM_ORG, orgName: "Team" });
		expect(await migrate()).toContain("uploaded");
		expect(broker.store.getOAuth("anthropic")).toMatchObject({ refresh: "refresh-local-stale", orgId: TEAM_ORG });

		// The broker rotates the token after migration; a rerun must not clobber it with the local copy.
		await seedBroker("anthropic", { refresh: "refresh-rotated", orgId: TEAM_ORG, orgName: "Team" });
		const secondRun = await migrate();
		expect(secondRun).toContain("already on broker");
		expect(secondRun).toContain("Nothing to migrate");
		expect(broker.store.getOAuth("anthropic")?.refresh).toBe("refresh-rotated");
		expect(broker.store.listAuthCredentials("anthropic")).toHaveLength(1);
	});

	test("uploads openai-codex accounts that only share a workspace id with an account on the broker", async () => {
		const workspace = { accountId: "ws-team-2222", orgId: "ws-team-2222" };
		await seedBroker("openai-codex", { email: "carol@example.com", refresh: "refresh-broker-carol", ...workspace });
		await seedLocal("openai-codex", { email: "alice@example.com", refresh: "refresh-local-alice", ...workspace });
		await migrate();
		expect(broker.store.listAuthCredentials("openai-codex").map(row => row.credential)).toMatchObject([
			{ email: "carol@example.com", refresh: "refresh-broker-carol" },
			{ email: "alice@example.com", refresh: "refresh-local-alice" },
		]);
	});

	test.each([
		{
			// Stored before its email was recovered, so keyed by account: uploading would claim it and overwrite the token.
			held: "an email-less row keyed by account",
			provider: "anthropic",
			onBroker: { accountId: "acct-3333", orgId: TEAM_ORG, orgName: "Team" },
			local: { email: "alice@example.com", accountId: "acct-3333", orgId: TEAM_ORG, orgName: "Team" },
		},
		{
			// Only the local row carries an account id, so uploading would add a second row for the same account.
			held: "a row keyed by email while the local one is keyed by account",
			provider: "openai-codex",
			onBroker: { email: "alice@example.com" },
			local: { email: "alice@example.com", accountId: "acct-4444" },
		},
	])("keeps the broker's newer token for an account it holds as $held", async ({ provider, onBroker, local }) => {
		await seedBroker(provider, { ...onBroker, refresh: "refresh-broker-newer" });
		await seedLocal(provider, { ...local, refresh: "refresh-local-stale" });
		expect(await migrate()).toContain("already on broker");
		expect(broker.store.listAuthCredentials(provider)).toHaveLength(1);
		expect(broker.store.getOAuth(provider)?.refresh).toBe("refresh-broker-newer");
	});
});
