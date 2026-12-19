import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { AuthStorage, getOAuthProviders, type OAuthCredential, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { AuthBrokerClient, AuthBrokerRefresher, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createBrokerAuthStorage, loadBrokerExtensionProviders } from "../../src/cli/auth-broker-cli";
import {
	createGatewayModelRegistry,
	gatewayRoutableModels,
	gatewayRoutableProviders,
	indexModelsByRequestId,
	resolveGatewayModel,
} from "../../src/cli/auth-gateway-cli";
import { Settings } from "../../src/config/settings";

const PROVIDER = "acme-login";
const CONFIGURED_PROVIDER = "acme-configured";
const BEARER = "broker-ext-token";
// POSIX mode bits do not deny reads to root and are not enforced on Windows.
const skipPermissionTests = process.platform === "win32" || process.getuid?.() === 0;

afterEach(() => {
	unregisterOAuthProvider(PROVIDER);
	unregisterOAuthProvider(CONFIGURED_PROVIDER);
});

/**
 * An extension provider with one chat model and an OAuth login, refreshed only behind a request when
 * `refreshOnUseOnly` is set.
 */
async function writeProviderExtension(dir: TempDir, provider = PROVIDER, refreshOnUseOnly = false): Promise<string> {
	const file = dir.join(`${provider}.ts`);
	await Bun.write(
		file,
		`export default function (pi) {
	pi.registerProvider(${JSON.stringify(provider)}, {
		baseUrl: "http://127.0.0.1:9/v1",
		api: "openai-completions",
		models: [{
			id: "acme-chat",
			name: "Acme Chat",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 4096,
		}],
		oauth: {
			name: "Acme",
			refreshOnUseOnly: ${refreshOnUseOnly},
			login: async () => { throw new Error("no login in tests"); },
			refreshToken: async credentials => ({ ...credentials, access: "fresh-access", expires: Date.now() + 3_600_000 }),
		},
	});
}
`,
	);
	return file;
}

/** Runs `use` with an extension path inside a directory nobody may enter, so stat'ing it fails with EACCES. */
async function withUnreadableExtension(dir: TempDir, use: (unreadable: string) => Promise<void>): Promise<void> {
	const locked = dir.join("locked");
	const unreadable = dir.join("locked", "account.ts");
	await Bun.write(unreadable, "export default function () {}\n");
	await fs.chmod(locked, 0o000);
	try {
		await use(unreadable);
	} finally {
		await fs.chmod(locked, 0o700);
	}
}

test("the broker sweep skips an extension login that refreshes only on use", async () => {
	using dir = TempDir.createSync("omp-broker-ext-on-use-");
	const extension = await writeProviderExtension(dir, PROVIDER, true);
	const store = await SqliteAuthCredentialStore.open(dir.join("broker.db"));
	const storage = createBrokerAuthStorage(store);
	await storage.credentials.reload();
	await storage.credentials.set(PROVIDER, {
		type: "oauth",
		access: "stale-access",
		refresh: "first-refresh",
		expires: Date.now() + 60_000,
	} as OAuthCredential);
	await loadBrokerExtensionProviders(Settings.isolated(), { extensions: [extension], noExtensions: true }, storage);
	const handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [BEARER] });
	try {
		await new AuthBrokerRefresher({ storage }).tick();
		const result = await new AuthBrokerClient({ url: handle.url, token: BEARER }).fetchSnapshot();
		if (result.status !== 200) throw new Error("expected a snapshot");
		expect(storage.credentials.get(PROVIDER)).toMatchObject({ access: "stale-access" });
		expect(result.snapshot.credentials.find(entry => entry.provider === PROVIDER)?.rotatesInMs).toBeNull();
	} finally {
		await handle.close();
		storage.close();
		store.close();
	}
});

test("the gateway serves the models of an extension provider it holds a login for", async () => {
	using dir = TempDir.createSync("omp-gateway-ext-models-");
	const extension = await writeProviderExtension(dir);
	const storage = await AuthStorage.create(":memory:");
	try {
		await storage.credentials.set(PROVIDER, { type: "api_key", key: "sk-acme" });
		const settings = Settings.isolated();
		const registry = await createGatewayModelRegistry(storage, settings, {
			extensions: [extension],
			noExtensions: true,
		});
		const index = indexModelsByRequestId(
			gatewayRoutableModels(registry),
			gatewayRoutableProviders(storage, settings),
		);
		expect(resolveGatewayModel(`${PROVIDER}/acme-chat`, index)).toMatchObject({
			provider: PROVIDER,
			id: "acme-chat",
		});
	} finally {
		storage.close();
	}
});

test("the broker skips configured extensions with --no-extensions but loads --extension files", async () => {
	using dir = TempDir.createSync("omp-broker-no-ext-");
	const configured = await writeProviderExtension(dir, CONFIGURED_PROVIDER);
	const explicit = await writeProviderExtension(dir);
	await loadBrokerExtensionProviders(Settings.isolated({ extensions: [configured] }), {
		extensions: [explicit],
		noExtensions: true,
	});
	const ids = getOAuthProviders().map(provider => provider.id);
	expect(ids).toContain(PROVIDER);
	expect(ids).not.toContain(CONFIGURED_PROVIDER);
});

test.skipIf(skipPermissionTests)("the broker skips an extension path it cannot read and loads the rest", async () => {
	using dir = TempDir.createSync("omp-broker-unreadable-ext-");
	const readable = await writeProviderExtension(dir);
	await withUnreadableExtension(dir, unreadable =>
		loadBrokerExtensionProviders(Settings.isolated(), { extensions: [unreadable, readable], noExtensions: true }),
	);
	expect(getOAuthProviders().map(provider => provider.id)).toContain(PROVIDER);
});

test.skipIf(skipPermissionTests)("the gateway skips an extension path it cannot read and serves the rest", async () => {
	using dir = TempDir.createSync("omp-gateway-unreadable-ext-");
	const readable = await writeProviderExtension(dir);
	const storage = await AuthStorage.create(":memory:");
	try {
		await withUnreadableExtension(dir, async unreadable => {
			const registry = await createGatewayModelRegistry(storage, Settings.isolated(), {
				extensions: [unreadable, readable],
				noExtensions: true,
			});
			expect(gatewayRoutableModels(registry).map(model => `${model.provider}/${model.id}`)).toContain(
				`${PROVIDER}/acme-chat`,
			);
		});
	} finally {
		storage.close();
	}
});
