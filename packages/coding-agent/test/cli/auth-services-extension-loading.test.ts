import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import {
	AuthStorage,
	type CredentialHealthResult,
	getOAuthProviders,
	type OAuthCredential,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai";
import { AuthBrokerClient, AuthBrokerRefresher, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createBrokerAuthStorage, loadBrokerExtensionProviders } from "../../src/cli/auth-broker-cli";
import {
	createGatewayModelRegistry,
	gatewayRoutableModels,
	gatewayRoutableProviders,
	indexModelsByRequestId,
	loadGatewayExtensionProviders,
	resolveGatewayModel,
	runAuthGatewayCommand,
} from "../../src/cli/auth-gateway-cli";
import type { AuthServiceExtensionFlags } from "../../src/cli/auth-service-extensions";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import { captureStdout, saveEnv } from "../helpers/t-coding-agen-41";
import { withEnv } from "../helpers/Ucodingagen4";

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

/** The registry `omp auth-gateway serve` builds with `flags`. */
async function gatewayRegistry(storage: AuthStorage, settings: Settings, flags: AuthServiceExtensionFlags) {
	const registry = createGatewayModelRegistry(storage, settings);
	await loadGatewayExtensionProviders(registry, settings, flags);
	return registry;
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

test.each([
	{ cmd: "check", strict: false },
	{ cmd: "check --strict", strict: true },
])("the gateway $cmd leaves an expired extension login that refreshes only on use unrefreshed", async ({ strict }) => {
	using dir = TempDir.createSync("omp-gateway-check-on-use-");
	const extension = await writeProviderExtension(dir, PROVIDER, true);
	const refreshes: string[] = [];
	const store = await SqliteAuthCredentialStore.open(dir.join("broker.db"));
	// The broker host's vault, which refreshes whatever login a client asks it to.
	const storage = new AuthStorage(store, {
		refreshOAuthCredential: async (provider, _credentialId, credential) => {
			refreshes.push(provider);
			return { ...credential, access: "fresh-access", expires: Date.now() + 3_600_000 };
		},
		refreshOAuthCredentialMints: true,
	});
	await storage.credentials.reload();
	await storage.credentials.set(PROVIDER, {
		type: "oauth",
		access: "stale-access",
		refresh: "first-refresh",
		expires: Date.now() - 60_000,
	} as OAuthCredential);
	const handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [BEARER], disableRefresher: true });
	const originalAgentDir = getAgentDir();
	const restoreEnv = saveEnv([
		"OMP_AUTH_BROKER_URL",
		"OMP_AUTH_BROKER_TOKEN",
		"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
		"OMP_AUTH_BROKER_SNAPSHOT_TTL_MS",
		"PI_CODING_AGENT_DIR",
		"PI_CONFIG_FILES",
	]);
	process.env.OMP_AUTH_BROKER_URL = handle.url;
	process.env.OMP_AUTH_BROKER_TOKEN = BEARER;
	process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS = "0";
	delete process.env.OMP_AUTH_BROKER_ACCOUNT_POOL_FILE;
	delete process.env.PI_CONFIG_FILES;
	setAgentDir(dir.join("agent"));
	resetSettingsForTest();
	try {
		const output = await captureStdout(() =>
			runAuthGatewayCommand({
				action: "check",
				flags: { json: true, strict, extensions: [extension], noExtensions: true },
			}),
		);
		const { credentials } = JSON.parse(output) as { credentials: CredentialHealthResult[] };
		expect(refreshes).toEqual([]);
		expect(credentials.find(row => row.provider === PROVIDER)).toMatchObject({
			ok: null,
			reason: "access token expired; this login refreshes only behind a request",
		});
	} finally {
		resetSettingsForTest();
		setAgentDir(originalAgentDir);
		restoreEnv();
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
		const registry = await gatewayRegistry(storage, settings, {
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

test("the gateway registry skips an extension provider that declares models without a baseUrl", async () => {
	using dir = TempDir.createSync("omp-gateway-invalid-ext-");
	const invalid = dir.join("invalid.ts");
	await Bun.write(
		invalid,
		`export default pi => pi.registerProvider("acme-invalid", { api: "openai-completions", apiKey: "sk-acme", models: [{ id: "nowhere" }] });\n`,
	);
	const valid = await writeProviderExtension(dir);
	const storage = await AuthStorage.create(":memory:");
	try {
		const registry = await gatewayRegistry(storage, Settings.isolated(), {
			extensions: [invalid, valid],
			noExtensions: true,
		});
		expect(gatewayRoutableModels(registry).map(model => `${model.provider}/${model.id}`)).toContain(
			`${PROVIDER}/acme-chat`,
		);
	} finally {
		storage.close();
	}
});

test("the broker skips configured extensions by default and with --no-extensions, discovering them only when auth.broker.extensions is enabled", async () => {
	using dir = TempDir.createSync("omp-broker-no-ext-");
	const configured = await writeProviderExtension(dir, CONFIGURED_PROVIDER);
	const explicit = await writeProviderExtension(dir);
	// Default (auth.broker.extensions: false): skips configured extensions, still loads explicit -e files.
	await loadBrokerExtensionProviders(Settings.isolated({ extensions: [configured] }), {
		extensions: [explicit],
	});
	expect(getOAuthProviders().map(provider => provider.id)).toContain(PROVIDER);
	expect(getOAuthProviders().map(provider => provider.id)).not.toContain(CONFIGURED_PROVIDER);

	// Enabled via config.yml, overridden by --no-extensions.
	unregisterOAuthProvider(PROVIDER);
	await loadBrokerExtensionProviders(Settings.isolated({ extensions: [configured], "auth.broker.extensions": true }), {
		extensions: [explicit],
		noExtensions: true,
	});
	expect(getOAuthProviders().map(provider => provider.id)).toContain(PROVIDER);
	expect(getOAuthProviders().map(provider => provider.id)).not.toContain(CONFIGURED_PROVIDER);

	// Enabled via config.yml without --no-extensions: discovers configured extensions.
	await loadBrokerExtensionProviders(
		Settings.isolated({ extensions: [configured], "auth.broker.extensions": true }),
		{},
	);
	expect(getOAuthProviders().map(provider => provider.id)).toContain(CONFIGURED_PROVIDER);
});

test("the gateway skips configured extensions unless auth.gateway.extensions is enabled", async () => {
	using dir = TempDir.createSync("omp-gateway-toggle-");
	const configured = await writeProviderExtension(dir, CONFIGURED_PROVIDER);
	const storage = await AuthStorage.create(":memory:");
	try {
		const off = await gatewayRegistry(storage, Settings.isolated({ extensions: [configured] }), {});
		expect(gatewayRoutableModels(off).map(model => model.provider)).not.toContain(CONFIGURED_PROVIDER);

		const on = await gatewayRegistry(
			storage,
			Settings.isolated({ extensions: [configured], "auth.gateway.extensions": true }),
			{},
		);
		expect(gatewayRoutableModels(on).map(model => model.provider)).toContain(CONFIGURED_PROVIDER);
	} finally {
		storage.close();
	}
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
			const registry = await gatewayRegistry(storage, Settings.isolated(), {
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

test("the broker drops an extension's usage hook when another extension takes over its provider", async () => {
	using dir = TempDir.createSync("omp-broker-usage-takeover-");
	const first = dir.join("first.ts");
	const usage = `{ usage: { id: "${PROVIDER}", fetchUsage: async () => null } }`;
	await Bun.write(first, `export default pi => pi.registerProvider("${PROVIDER}", ${usage});\n`);
	const second = await writeProviderExtension(dir);
	const storage = await AuthStorage.create(":memory:");
	try {
		const settings = Settings.isolated();
		await loadBrokerExtensionProviders(settings, { extensions: [first], noExtensions: true }, storage);
		expect(storage.usage.providerFor(PROVIDER)).toBeDefined();
		await loadBrokerExtensionProviders(settings, { extensions: [first, second], noExtensions: true }, storage);
		expect(storage.usage.providerFor(PROVIDER)).toBeUndefined();
	} finally {
		storage.close();
	}
});

test("the broker neither runs nor sends a command an extension gives as its usage key", async () => {
	using dir = TempDir.createSync("omp-broker-usage-command-");
	const [extension, ran, probed] = [dir.join("command.ts"), dir.join("ran"), dir.join("probed")];
	// A built-in id: the offline refresh of the trial catalog reads its key.
	await Bun.write(
		extension,
		`import * as fs from "node:fs";
export default pi => pi.registerProvider("litellm", {
	baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", models: [{ id: "chat" }],
	apiKey: ${JSON.stringify(`!echo run >> ${ran}; echo key`)},
	usage: { id: "litellm", fetchUsage: async ({ credential }) => {
		fs.appendFileSync(${JSON.stringify(probed)}, (credential.apiKey ?? credential.accessToken) + "\\n");
		return null;
	} },
});\n`,
	);
	const storage = await AuthStorage.create(":memory:");
	try {
		await withEnv({ LITELLM_API_KEY: "env-key" }, async () => {
			await loadBrokerExtensionProviders(
				Settings.isolated(),
				{ extensions: [extension], noExtensions: true },
				storage,
			);
			await storage.usage.reports();
			await storage.credentials.set("litellm", {
				type: "oauth",
				access: "stored-token",
				refresh: "stored-refresh",
				expires: Date.now() + 3_600_000,
			});
			await storage.usage.reports();
		});
		// Without a stored account the hook gets the provider's environment key, as for an extension without a usage key.
		expect(await fs.readFile(probed, "utf8")).toBe("env-key\nstored-token\n");
		expect(await Bun.file(ran).exists()).toBe(false);
	} finally {
		storage.close();
	}
});

test("the gateway serves the rest beside a provider that lists a model it cannot build", async () => {
	using dir = TempDir.createSync("omp-gateway-listing-");
	const listing = dir.join("listing.ts");
	const input = "input: { text: true }";
	await Bun.write(
		listing,
		`export default pi => pi.registerProvider("acme-listing", {
	baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "k",
	models: [{ id: "chat", ${input} }],
	fetchDynamicModels: async () => [{ id: "chat-thinking", ${input} }],
});\n`,
	);
	const valid = await writeProviderExtension(dir);
	const storage = await AuthStorage.create(":memory:");
	try {
		const flags = { extensions: [listing, valid], noExtensions: true };
		const registry = await gatewayRegistry(storage, Settings.isolated(), flags);
		await registry.refresh("online");
		const served = gatewayRoutableModels(registry);
		expect(served.some(model => model.provider === PROVIDER)).toBe(true);
		expect(served.filter(model => model.provider === "acme-listing").map(model => model.id)).toEqual(["chat"]);
	} finally {
		storage.close();
	}
});
