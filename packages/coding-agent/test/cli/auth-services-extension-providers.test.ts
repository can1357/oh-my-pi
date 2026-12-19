import { afterEach, expect, test } from "bun:test";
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

afterEach(() => {
	unregisterOAuthProvider(PROVIDER);
	unregisterOAuthProvider(CONFIGURED_PROVIDER);
});

/**
 * An extension provider with one chat model and an OAuth login whose refresh posts the refresh token to `tokenUrl`,
 * refreshed only behind a request when `refreshOnUseOnly` is set.
 */
async function writeProviderExtension(
	dir: TempDir,
	tokenUrl: string,
	provider = PROVIDER,
	refreshOnUseOnly = false,
): Promise<string> {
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
			refreshToken: async credentials => {
				const response = await fetch(${JSON.stringify(tokenUrl)}, { method: "POST", body: credentials.refresh });
				const { access, refresh } = await response.json();
				return { ...credentials, access, refresh, expires: Date.now() + 3_600_000 };
			},
		},
	});
}
`,
	);
	return file;
}

test("the broker refreshes the login of an extension provider", async () => {
	using dir = TempDir.createSync("omp-broker-ext-refresh-");
	const refreshTokens: string[] = [];
	using tokenServer = Bun.serve({
		port: 0,
		async fetch(req) {
			refreshTokens.push(await req.text());
			return Response.json({ access: `fresh-access-${refreshTokens.length}`, refresh: "rotated-refresh" });
		},
	});
	const extension = await writeProviderExtension(dir, `http://127.0.0.1:${tokenServer.port}/token`);
	const store = await SqliteAuthCredentialStore.open(dir.join("broker.db"));
	const storage = createBrokerAuthStorage(store);
	await storage.credentials.reload();
	await storage.credentials.set(PROVIDER, {
		type: "oauth",
		access: "stale-access",
		refresh: "first-refresh",
		expires: Date.now() - 60_000,
	} as OAuthCredential);
	const id = storage.credentials.list(PROVIDER)[0].id;
	await loadBrokerExtensionProviders(Settings.isolated(), { extensions: [extension], noExtensions: true }, storage);
	const handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [BEARER], disableRefresher: true });
	try {
		await new AuthBrokerClient({ url: handle.url, token: BEARER }).refreshCredential(id);
		expect(refreshTokens).toEqual(["first-refresh"]);
		expect(storage.credentials.get(PROVIDER)).toMatchObject({ access: "fresh-access-1", refresh: "rotated-refresh" });
	} finally {
		await handle.close();
		storage.close();
		store.close();
	}
});

test("the broker sweep skips an extension login that refreshes only on use", async () => {
	using dir = TempDir.createSync("omp-broker-ext-on-use-");
	const refreshTokens: string[] = [];
	using tokenServer = Bun.serve({
		port: 0,
		async fetch(req) {
			refreshTokens.push(await req.text());
			return Response.json({ access: "fresh-access", refresh: "rotated-refresh" });
		},
	});
	const extension = await writeProviderExtension(dir, `http://127.0.0.1:${tokenServer.port}/token`, PROVIDER, true);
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
		expect(refreshTokens).toEqual([]);
		expect(result.snapshot.credentials.find(entry => entry.provider === PROVIDER)?.rotatesInMs).toBeNull();
	} finally {
		await handle.close();
		storage.close();
		store.close();
	}
});

test("the gateway serves the models of an extension provider it holds a login for", async () => {
	using dir = TempDir.createSync("omp-gateway-ext-models-");
	const extension = await writeProviderExtension(dir, "http://127.0.0.1:9/token");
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
	const configured = await writeProviderExtension(dir, "http://127.0.0.1:9/token", CONFIGURED_PROVIDER);
	const explicit = await writeProviderExtension(dir, "http://127.0.0.1:9/token");
	await loadBrokerExtensionProviders(Settings.isolated({ extensions: [configured] }), {
		extensions: [explicit],
		noExtensions: true,
	});
	const ids = getOAuthProviders().map(provider => provider.id);
	expect(ids).toContain(PROVIDER);
	expect(ids).not.toContain(CONFIGURED_PROVIDER);
});
