import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { type AuthBrokerServerHandle, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { runAuthGatewayCommand } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-cli";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getAgentDir, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";

const BROKER_TOKEN = "gateway-account-pool-token";
const ENV_KEYS = [
	"OMP_AUTH_BROKER_URL",
	"OMP_AUTH_BROKER_TOKEN",
	"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
	"PI_CODING_AGENT_DIR",
	"PI_CONFIG_FILES",
] as const;
const originalAgentDir = getAgentDir();

describe("auth-gateway account pool", () => {
	let tempDir = "";
	let brokerStore: SqliteAuthCredentialStore | undefined;
	let brokerStorage: AuthStorage | undefined;
	let handle: AuthBrokerServerHandle | undefined;
	let savedEnv: Record<(typeof ENV_KEYS)[number], string | undefined>;

	beforeEach(async () => {
		savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]])) as typeof savedEnv;
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-gateway-pool-"));
		process.env.PI_CODING_AGENT_DIR = tempDir;
		setAgentDir(tempDir);
		resetSettingsForTest();
		brokerStore = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		for (const account of ["allowed", "excluded"]) {
			await brokerStore.saveOAuth("anthropic", {
				access: `${account}-access`,
				refresh: `${account}-refresh`,
				expires: Date.now() + 120_000,
				email: `${account}@example.com`,
			});
		}
		brokerStorage = new AuthStorage(brokerStore);
		await brokerStorage.credentials.reload();
		handle = startAuthBroker({
			storage: brokerStorage,
			bind: "127.0.0.1:0",
			bearerTokens: [BROKER_TOKEN],
			disableRefresher: true,
		});
		const poolPath = path.join(tempDir, "account-pool.json");
		await Bun.write(poolPath, JSON.stringify({ anthropic: ["email:allowed@example.com"] }));
		process.env.OMP_AUTH_BROKER_URL = handle.url;
		process.env.OMP_AUTH_BROKER_TOKEN = BROKER_TOKEN;
		process.env.OMP_AUTH_BROKER_ACCOUNT_POOL_FILE = poolPath;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		await handle?.close();
		brokerStorage?.close();
		brokerStore?.close();
		if (tempDir) await removeWithRetries(tempDir);
		for (const key of ENV_KEYS) {
			const value = savedEnv[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		setAgentDir(originalAgentDir);
	});

	async function check() {
		let output = "";
		vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
			output += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
			return true;
		});
		await runAuthGatewayCommand({ action: "check", flags: { json: true } });
		const result = JSON.parse(output) as { credentials: Array<{ provider: string; type: string; email?: string }> };
		return result.credentials.map(({ provider, type, email }) => ({ provider, type, email }));
	}

	const allowed = [{ provider: "anthropic", type: "oauth", email: "allowed@example.com" }];

	test("check probes only credentials selected by the environment pool, skipping hidden API keys and providers", async () => {
		expect(await check()).toEqual(allowed);
		await brokerStorage!.credentials.upsert("anthropic", { type: "api_key", key: "hidden-anthropic-key" });
		await brokerStorage!.credentials.upsert("openrouter", { type: "api_key", key: "hidden-openrouter-key" });
		await Bun.write(
			process.env.OMP_AUTH_BROKER_ACCOUNT_POOL_FILE!,
			JSON.stringify({ "*": false, anthropic: { accounts: ["email:allowed@example.com"], apiKeys: false } }),
		);
		expect(await check()).toEqual(allowed);
	});

	test("check uses effective PI_CONFIG_FILES account policies", async () => {
		const policy = (email: string, extra: string) =>
			`auth:\n  accountPolicies:\n    - provider: anthropic\n      account:\n        email: ${email}\n      ${extra}\n`;
		const overlayPath = path.join(tempDir, "overlay.yml");
		await Bun.write(path.join(tempDir, "config.yml"), policy("stale@example.com", "unsupported: true"));
		await Bun.write(overlayPath, `${policy("allowed@example.com", "priority: 20")}retry:\n  usageReservePct: 17\n`);
		process.env.PI_CONFIG_FILES = overlayPath;
		resetSettingsForTest();
		expect(await check()).toEqual(allowed);
	});
});
