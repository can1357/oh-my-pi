import { afterEach, beforeEach, expect, test } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, getOAuthProviders } from "@oh-my-pi/pi-ai";
import { unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import { getPluginsDir, TempDir } from "@oh-my-pi/pi-utils";
import { __resetDirsFromEnvForTests } from "@oh-my-pi/pi-utils/dirs";
import { loadBrokerExtensionProviders } from "../../src/cli/auth-broker-cli";
import { createGatewayModelRegistry, gatewayRoutableModels } from "../../src/cli/auth-gateway-cli";
import { Settings } from "../../src/config/settings";
import { clearClaudePluginRootsCache } from "../../src/discovery/helpers";
import { getEnabledPlugins } from "../../src/extensibility/plugins/loader";
import { saveEnv } from "../helpers/t-coding-agen-41";
import { declarePlugins, installPlugins, lockPlugins } from "../helpers/Ucodingagen30";

const PROVIDER = "acme-valid";
const MODEL = `${PROVIDER}/acme-chat`;

let dir: TempDir;
let restoreEnv: () => void;

/** Points the user config root, and so the ambient extensions and plugins, at an empty temp directory. */
beforeEach(() => {
	dir = TempDir.createSync("omp-auth-services-broken-");
	restoreEnv = saveEnv(["PI_CONFIG_DIR", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE", "XDG_DATA_HOME"]);
	for (const key of ["PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE", "XDG_DATA_HOME"]) delete process.env[key];
	process.env.PI_CONFIG_DIR = path.relative(os.homedir(), dir.join("config"));
	__resetDirsFromEnvForTests();
});

afterEach(() => {
	clearClaudePluginRootsCache();
	unregisterOAuthProvider(PROVIDER);
	restoreEnv();
	__resetDirsFromEnvForTests();
	dir.removeSync();
});

const VALID_CONFIG = `{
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
	oauth: { name: "Acme", login: async () => { throw new Error("no login in tests"); } },
}`;

async function writeExtension(file: string, provider: string, config: string): Promise<string> {
	await Bun.write(file, `export default pi => pi.registerProvider(${JSON.stringify(provider)}, ${config});\n`);
	return file;
}

/** Installs the plugins `good`, which registers the valid provider, and `bad`; returns the plugin root. */
async function installGoodAndBad(): Promise<string> {
	const root = getPluginsDir();
	await installPlugins(root, "good", "bad");
	await declarePlugins(root, "bad", "good");
	await lockPlugins(root, "bad", "good");
	await writeExtension(path.join(root, "node_modules", "good", "ext.ts"), PROVIDER, VALID_CONFIG);
	return root;
}

async function brokerLogins(extensions?: string[]): Promise<string[]> {
	await loadBrokerExtensionProviders(Settings.isolated(), { extensions, noExtensions: extensions !== undefined });
	return getOAuthProviders().map(provider => provider.id);
}

async function gatewayModels(extensions?: string[]): Promise<string[]> {
	const storage = await AuthStorage.create(":memory:");
	try {
		const registry = await createGatewayModelRegistry(storage, Settings.isolated(), {
			extensions,
			noExtensions: extensions !== undefined,
		});
		return gatewayRoutableModels(registry).map(model => `${model.provider}/${model.id}`);
	} finally {
		storage.close();
	}
}

test("the gateway skips an extension provider that declares models without a baseUrl and serves the rest", async () => {
	const invalid = await writeExtension(
		dir.join("invalid.ts"),
		"acme-invalid",
		`{ api: "openai-completions", apiKey: "sk-acme", models: [{ id: "nowhere" }] }`,
	);
	const valid = await writeExtension(dir.join("valid.ts"), PROVIDER, VALID_CONFIG);
	expect(await gatewayModels([invalid, valid])).toContain(MODEL);
});

test("the broker skips an extension provider registered without a config and loads the rest", async () => {
	const invalid = await writeExtension(dir.join("invalid.ts"), "acme-invalid", "undefined");
	const valid = await writeExtension(dir.join("valid.ts"), PROVIDER, VALID_CONFIG);
	expect(await brokerLogins([invalid, valid])).toContain(PROVIDER);
});

test.each([
	["malformed JSON", "{ not json"],
	["no object", "null"],
	["a manifest that is no object", JSON.stringify({ version: "1.0.0", omp: "ext.ts" })],
	[
		"a feature whose extensions are no list",
		JSON.stringify({ version: "1.0.0", omp: { features: { extra: { default: true, extensions: 1 } } } }),
	],
])("both auth services skip a plugin whose package.json holds %s and load its siblings", async (_label, manifest) => {
	const root = await installGoodAndBad();
	await Bun.write(path.join(root, "node_modules", "bad", "package.json"), manifest);
	expect(await brokerLogins()).toContain(PROVIDER);
	expect(await gatewayModels()).toContain(MODEL);
});

test.each(["package.json", "omp-plugins.lock.json"])(
	"both auth services start without the plugins of a root whose %s is malformed",
	async file => {
		const root = await installGoodAndBad();
		await Bun.write(path.join(root, file), "{ not json");
		const explicit = await writeExtension(dir.join("configured.ts"), "acme-configured", VALID_CONFIG);
		const settings = Settings.isolated({ extensions: [explicit] });
		try {
			await loadBrokerExtensionProviders(settings, {});
			const logins = getOAuthProviders().map(provider => provider.id);
			expect(logins).toContain("acme-configured");
			// The lockfile may disable a plugin, so none of the root's plugins load while it cannot be read.
			expect(logins).not.toContain(PROVIDER);
		} finally {
			unregisterOAuthProvider("acme-configured");
		}
	},
);

test("a session still fails on a malformed plugin manifest after an auth service skipped it", async () => {
	const root = await installGoodAndBad();
	await Bun.write(path.join(root, "node_modules", "bad", "package.json"), "{ not json");
	expect(await brokerLogins()).toContain(PROVIDER);
	await expect(getEnabledPlugins(process.cwd())).rejects.toThrow();
});
