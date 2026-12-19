import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { setUnpausedProviders } from "@oh-my-pi/pi-ai/oauth";
import * as compatAuth from "@oh-my-pi/pi-catalog/compat/auth";
import { AuthBrokerError } from "@oh-my-pi/pi-ai/error";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import {
	createAuthStorageSettingsSync,
	describeAuthBrokerStartupError,
} from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { TempDir } from "@oh-my-pi/pi-utils";
import { cfgAuthBrokerUrl, cfgAuthUnpausedProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { cfgZaiResetsAutoRedeem } from "@oh-my-pi/pi-coding-agent/session/settings";
import { saveEnv, type TestBroker, startTestBroker } from "./helpers/t-coding-agen-41";

const PROVIDER = "live-broker-test";
const TOKEN = "live-broker-bearer";
const BROKER_ENV = [
	"OMP_AUTH_BROKER_URL",
	"OMP_AUTH_BROKER_TOKEN",
	"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
	"OMP_AUTH_BROKER_SNAPSHOT_TTL_MS",
] as const;

describe("auth broker settings take effect live", () => {
	let tempDir: TempDir;
	const brokers: TestBroker[] = [];
	const cleanups: Array<() => void> = [];
	let restoreEnv: () => void;

	async function startBroker(apiKey: string): Promise<TestBroker> {
		const broker = await startTestBroker(tempDir.join(`${apiKey}.db`), TOKEN, store =>
			store.saveApiKey(PROVIDER, apiKey),
		);
		brokers.push(broker);
		return broker;
	}

	/** Opens discovery's auth storage, closed after the test. */
	async function discover(agentDir: string, options: { settings: Settings; retryUnreachableBroker?: boolean }) {
		const storage = await discoverAuthStorage(agentDir, options);
		return storage;
	}

	beforeEach(() => {
		// A settings instance an earlier file left driving effects would own the pause set.
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-auth-broker-live-");
		restoreEnv = saveEnv(BROKER_ENV);
		for (const key of BROKER_ENV) delete process.env[key];
		// No snapshot cache: every connection must hit its broker.
		process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS = "0";
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) cleanup();
		vi.restoreAllMocks();
		setUnpausedProviders([]);
		for (const broker of brokers.splice(0)) await broker[Symbol.asyncDispose]();
		restoreEnv();
		// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
		AgentStorage.close();
		tempDir.removeSync();
	});

	it("resolves credentials from the new broker after auth.broker.url changes", async () => {
		const brokerA = await startBroker("key-from-a");
		const brokerB = await startBroker("key-from-b");
		const agentDir = tempDir.join("agent");
		await Bun.write(
			path.join(agentDir, "config.yml"),
			`auth:\n  broker:\n    url: ${brokerA.url}\n    token: ${TOKEN}\n`,
		);
		const overlay = tempDir.join("operator.yml");
		await Bun.write(overlay, "auth: { broker: { url: 'http://127.0.0.1:1' } }\n");
		const settings = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir, configFiles: [overlay] });
		const authStorage = await discover(agentDir, { settings });
		const sync = createAuthStorageSettingsSync(settings, authStorage);
		cleanups.push(() => sync.stop());
		expect(await authStorage.keys.get(PROVIDER)).toBe("key-from-a");

		cfgAuthBrokerUrl.set(settings, brokerB.url);
		// The coalesced listener delivers the change on the next microtask.
		await Promise.resolve();
		await sync.settled();

		expect(await authStorage.keys.get(PROVIDER)).toBe("key-from-b");
	});

	it("reuses the read-only main config without accepting mutable settings layers", async () => {
		const broker = await startBroker("key-from-global");
		const cwd = tempDir.path();
		const agentDir = tempDir.join("agent");
		const mainConfig = path.join(agentDir, "config.yaml");
		const wrongUrl = "http://127.0.0.1:1";
		await Bun.write(
			mainConfig,
			`"auth.broker.url": ${wrongUrl}\n"auth.broker.token": ${TOKEN}\nauth:\n  broker:\n    url: ${broker.url}\n`,
		);
		await Bun.write(tempDir.join(".omp", "config.yml"), `auth: { broker: { url: '${wrongUrl}' } }\n`);
		const root = await Settings.loadReadOnly({ cwd, agentDir, overrides: { "auth.broker.url": wrongUrl } });
		const settings = root.overlay();
		cfgAuthBrokerUrl.set(root, wrongUrl);
		cfgAuthBrokerUrl.set(settings, wrongUrl);
		// An auth-side re-read would reject the file instead of using the loaded global layer.
		await Bun.write(mainConfig, "auth: [");

		const storage = await discover(agentDir, { settings, retryUnreachableBroker: false });
		expect(await storage.keys.get(PROVIDER)).toBe("key-from-global");
	});

	it.each(["in-memory", "different agent directory"])(
		"reads the target main config when Settings is %s",
		async kind => {
			const broker = await startBroker("key-from-target");
			const target = tempDir.join("target");
			await Bun.write(
				path.join(target, "config.yml"),
				`auth: { broker: { url: '${broker.url}', token: '${TOKEN}' } }\n`,
			);
			const wrongUrl = "http://127.0.0.1:1";
			const cwd = tempDir.path();
			let settings: Settings;
			if (kind === "in-memory") {
				settings = Settings.isolated({ "auth.broker.url": wrongUrl });
			} else {
				const other = tempDir.join("other");
				await Bun.write(
					path.join(other, "config.yml"),
					`auth: { broker: { url: '${wrongUrl}', token: '${TOKEN}' } }\n`,
				);
				settings = await Settings.loadReadOnly({ cwd, agentDir: other });
			}

			const storage = await discover(target, { settings, retryUnreachableBroker: false });
			expect(await storage.keys.get(PROVIDER)).toBe("key-from-target");
		},
	);

	it("reports the actual rejected broker without rereading config or opening a local fallback", async () => {
		const broker = await startBroker("key-not-served");
		const agentDir = tempDir.join("agent");
		const mainConfig = path.join(agentDir, "config.yml");
		await Bun.write(mainConfig, `auth: { broker: { url: '${broker.url}', token: wrong } }\n`);
		const settings = await Settings.loadReadOnly({ cwd: tempDir.path(), agentDir });
		let rejected: unknown;
		try {
			const storage = await discoverAuthStorage(agentDir, { settings, retryUnreachableBroker: false });
			storage.close();
		} catch (error) {
			rejected = error;
		}
		expect(rejected).toBeInstanceOf(AuthBrokerError);
		expect(await Bun.file(path.join(agentDir, "agent.db")).exists()).toBe(false);
		await Bun.write(mainConfig, "auth: [");
		expect(await describeAuthBrokerStartupError(rejected)).toContain(String(broker.url));
	});

	it("loads a paused provider's stored login once auth.unpausedProviders lists it", async () => {
		const paused = "live-paused-test";
		vi.spyOn(compatAuth, "providerDisabledReason").mockImplementation(provider =>
			provider === paused ? "paused for this test" : undefined,
		);
		const agentDir = tempDir.join("agent");
		const settings = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir });
		const authStorage = await discover(agentDir, { settings });
		const sync = createAuthStorageSettingsSync(settings, authStorage);
		cleanups.push(() => sync.stop());
		await authStorage.credentials.set(paused, { type: "api_key", key: "stored-key" });
		expect(await authStorage.keys.get(paused)).toBeUndefined();

		cfgAuthUnpausedProviders.set(settings, [paused]);
		await Promise.resolve();
		await sync.settled();

		expect(await authStorage.keys.get(paused)).toBe("stored-key");
	});

	it.each([
		{ layer: "global config", file: ["agent", "config.yml"], expected: "stored-key" },
		{ layer: "project config (a repository cannot unpause)", file: [".omp", "config.yml"], expected: undefined },
	])("discovery with $layer listing a paused provider", async ({ file, expected }) => {
		const paused = "discovery-paused-test";
		vi.spyOn(compatAuth, "providerDisabledReason").mockImplementation(provider =>
			provider === paused ? "paused for this test" : undefined,
		);
		const agentDir = tempDir.join("agent");
		const seed = new AuthStorage(await SqliteAuthCredentialStore.open(path.join(agentDir, "agent.db")));
		await seed.credentials.set(paused, { type: "api_key", key: "stored-key" });
		seed.close();
		await Bun.write(path.join(tempDir.path(), ...file), `auth:\n  unpausedProviders:\n    - ${paused}\n`);
		const settings = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir });
		// Both layers are read: only where the list comes from differs.
		expect(cfgAuthUnpausedProviders.get(settings)).toEqual([paused]);

		const authStorage = await discover(agentDir, { settings });

		expect(await authStorage.keys.get(paused)).toBe(expected);
	});

	it("asks usage for Z.AI reset inventory only while auto-claim is explicitly yes", async () => {
		const agentDir = tempDir.join("agent");
		const settings = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir });
		const authStorage = new AuthStorage(await SqliteAuthCredentialStore.open(tempDir.join("zai-inventory.db")));
		cleanups.push(() => authStorage.close());
		const setResetInventory = vi.spyOn(authStorage.usage, "setResetInventory");
		const sync = createAuthStorageSettingsSync(settings, authStorage);
		cleanups.push(() => sync.stop());
		const enabledCalls = () => setResetInventory.mock.calls.map(([enabled]) => enabled);

		// Unset (the default) makes no zcode inventory call on usage reports:
		// only an explicit yes opts in, and no/unset switch it back off live.
		expect(enabledCalls()).toEqual([false]);
		cfgZaiResetsAutoRedeem.set(settings, "yes");
		await Promise.resolve();
		await sync.settled();
		expect(enabledCalls()).toEqual([false, true]);
		cfgZaiResetsAutoRedeem.set(settings, "no");
		await Promise.resolve();
		await sync.settled();
		expect(enabledCalls()).toEqual([false, true, false]);
		cfgZaiResetsAutoRedeem.set(settings, "unset");
		await Promise.resolve();
		await sync.settled();
		expect(enabledCalls()).toEqual([false, true, false, false]);
	});
});
