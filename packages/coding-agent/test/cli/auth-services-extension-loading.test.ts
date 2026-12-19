import { afterEach, expect, test } from "bun:test";
import { AuthStorage, getOAuthProviders } from "@oh-my-pi/pi-ai";
import { unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import { TempDir } from "@oh-my-pi/pi-utils";
import { loadBrokerExtensionProviders } from "../../src/cli/auth-broker-cli";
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

afterEach(() => {
	unregisterOAuthProvider(PROVIDER);
	unregisterOAuthProvider(CONFIGURED_PROVIDER);
});

/** An extension provider with one chat model and an OAuth login. */
async function writeProviderExtension(dir: TempDir, provider = PROVIDER): Promise<string> {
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
			login: async () => { throw new Error("no login in tests"); },
		},
	});
}
`,
	);
	return file;
}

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
