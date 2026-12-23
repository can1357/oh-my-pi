import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, getOAuthProviders } from "@oh-my-pi/pi-ai";
import { unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import { getProviderHooks, setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { getAgentDir, getPluginsDir, getProjectDir, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { __resetDirsFromEnvForTests } from "@oh-my-pi/pi-utils/dirs";
import { runAuthBrokerCommand } from "../../src/cli/auth-broker-cli";
import { gatewayRoutableModels } from "../../src/cli/auth-gateway-cli";
import { ModelRegistry } from "../../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import { clearClaudePluginRootsCache } from "../../src/discovery/helpers";
import { getEnabledPlugins } from "../../src/extensibility/plugins/loader";
import { loadCliExtensionProviders } from "../../src/sdk";
import { captureStdout, saveEnv } from "../helpers/t-coding-agen-41";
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
	resetSettingsForTest();
});

afterEach(() => {
	resetSettingsForTest();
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

/** The logins `omp auth-broker list` offers. */
async function brokerLogins(extensions?: string[]): Promise<string[]> {
	const flags = { json: true, extensions, noExtensions: extensions !== undefined };
	const listed = await captureStdout(() => runAuthBrokerCommand({ action: "list", flags }));
	return (JSON.parse(listed) as { id: string }[]).map(provider => provider.id);
}

/** The models the gateway routes, its registry loaded with the options `omp auth-gateway serve` passes. */
async function gatewayModels(extensions?: string[]): Promise<string[]> {
	const storage = await AuthStorage.create(":memory:");
	try {
		const settings = Settings.isolated();
		const registry = new ModelRegistry(storage, undefined, { ignoreLocalModelConfig: true, settings });
		await loadCliExtensionProviders(registry, settings, getProjectDir(), {
			additionalExtensionPaths: extensions,
			disableExtensionDiscovery: extensions !== undefined,
			includeAmbientHooks: false,
			skipInvalid: true,
			discoverModels: false,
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

test.each([
	["an unknown rule directive", `rules: { "not-a-directive": true }`],
	["a header that is no string", `headers: { "x-acme": 1 }`],
	[
		"a stream handler for a built-in api",
		`api: "anthropic-messages", streamSimple: () => { throw new Error("unused"); }`,
	],
])("a provider the services skip for %s leaves no stream hook or login behind", async (_label, invalidField) => {
	const invalid = await writeExtension(
		dir.join("invalid.ts"),
		"anthropic",
		`{
	stream: () => { throw new Error("the skipped provider served a request"); },
	oauth: { name: "Skipped", login: async () => { throw new Error("no login in tests"); } },
	${invalidField},
}`,
	);
	const valid = await writeExtension(dir.join("valid.ts"), PROVIDER, VALID_CONFIG);
	try {
		expect(await gatewayModels([invalid, valid])).toContain(MODEL);
		expect(getProviderHooks("anthropic")).toBeUndefined();
		expect(getOAuthProviders().map(provider => provider.name)).not.toContain("Skipped");

		unregisterOAuthProvider(PROVIDER);
		expect(await brokerLogins([invalid, valid])).toContain(PROVIDER);
		expect(getOAuthProviders().map(provider => provider.name)).not.toContain("Skipped");
	} finally {
		setProviderHooks("anthropic", undefined);
		unregisterOAuthProvider("anthropic");
	}
});

const ACME = `baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "sk-acme"`;
const BAD_PRICES = `rules: { "cost-patch": { "effective-rates": "2026-01-01" } }`;

test.each([
	[
		"a rule its declared model cannot be priced under",
		"acme-invalid",
		`${ACME}, models: [{ id: "chat" }], ${BAD_PRICES}`,
	],
	[
		"an optional rule its declared model cannot be priced under",
		"acme-invalid",
		`${ACME}, models: [{ id: "chat" }], optionalRules: { "cost-patch": { "effective-rates": "2026-01-01" } }`,
	],
	["a rule no bundled model can be priced under", "anthropic", `baseUrl: "https://relay.example", ${BAD_PRICES}`],
	["a model name that is no string", "acme-invalid", `${ACME}, models: [{ id: "chat", name: 5 }]`],
	["a model id that is no string", "acme-invalid", `${ACME}, models: [{ id: 5 }]`],
	["a model baseUrl that is no string", "acme-invalid", `${ACME}, models: [{ id: "chat", baseUrl: 5 }]`],
	["a compaction model that is no string", "acme-invalid", `${ACME}, models: [{ id: "chat", compactionModel: 5 }]`],
	[
		"a promotion target that is no string",
		"acme-invalid",
		`${ACME}, models: [{ id: "chat", contextPromotionTarget: 5 }]`,
	],
	["a compaction model that is null", "acme-invalid", `${ACME}, models: [{ id: "chat", compactionModel: null }]`],
	[
		"a promotion target that is null",
		"acme-invalid",
		`${ACME}, models: [{ id: "chat", contextPromotionTarget: null }]`,
	],
	["thinking that is null", "acme-invalid", `${ACME}, models: [{ id: "chat", thinking: null }]`],
	["a provider baseUrl that is no string", "anthropic", `baseUrl: 5`],
	["a false baseUrl over a bundled provider", "openrouter", `baseUrl: false, headers: { "x-team": "a" }`],
	[
		"a model pair whose input is no list",
		"acme-invalid",
		`${ACME}, models: [{ id: "chat", input: { text: true } }, { id: "chat-thinking", input: { text: true } }]`,
	],
])("the gateway serves the rest beside a provider with %s", async (_label, name, fields) => {
	const config = `{ ${fields}, stream: () => { throw new Error("the skipped provider served a request"); } }`;
	const invalid = await writeExtension(dir.join("invalid.ts"), name, config);
	const valid = await writeExtension(dir.join("valid.ts"), PROVIDER, VALID_CONFIG);
	try {
		const models = await gatewayModels([invalid, valid]);
		expect(models).toContain(MODEL);
		expect(models.filter(model => model.startsWith("acme-invalid/"))).toEqual([]);
		expect(getProviderHooks(name)).toBeUndefined();
	} finally {
		setProviderHooks(name, undefined);
		setRuntimeProviderRule(name, undefined);
	}
});

test("the gateway keeps a provider's models when its extension then sets a rule they cannot be priced under", async () => {
	const file = dir.join("twice.ts");
	const calls = [`{ ${ACME}, models: [{ id: "chat" }] }`, `{ ${BAD_PRICES} }`];
	const body = calls.map(config => `pi.registerProvider("acme-twice", ${config});`).join(" ");
	await Bun.write(file, `export default pi => { ${body} };\n`);
	const valid = await writeExtension(dir.join("valid.ts"), PROVIDER, VALID_CONFIG);
	try {
		expect(await gatewayModels([file, valid])).toEqual(expect.arrayContaining(["acme-twice/chat", MODEL]));
	} finally {
		setRuntimeProviderRule("acme-twice", undefined);
	}
});

const LOGIN = (name: string) =>
	`oauth: { name: "${name}", login: async () => { throw new Error("no login in tests"); } }`;

/** Loads `calls`, one extension per inner list, into the broker and the gateway; returns each one's login name. */
async function takeoverLogins(calls: string[][]): Promise<{ broker?: string; gateway?: string }> {
	const extensions = await Promise.all(
		calls.map(async (configs, index) => {
			const file = dir.join(`takeover-${index}.ts`);
			const body = configs.map(config => `pi.registerProvider("${PROVIDER}", { ${config} });`).join(" ");
			await Bun.write(file, `export default pi => { ${body} };\n`);
			return file;
		}),
	);
	const login = () => getOAuthProviders().find(provider => provider.id === PROVIDER)?.name;
	try {
		await brokerLogins(extensions);
		const broker = login();
		unregisterOAuthProvider(PROVIDER);
		await gatewayModels(extensions);
		return { broker, gateway: login() };
	} finally {
		setRuntimeProviderRule(PROVIDER, undefined);
	}
}

test.each([
	["before", 0],
	["after", 1],
])("both services skip a bad rule on an endpoint type registered %s a provider of that type", async (_label, index) => {
	const typed = await writeExtension(
		dir.join("typed.ts"),
		PROVIDER,
		`{ baseUrl: "http://127.0.0.1:9/v1", type: "vllm", apiKey: "sk-acme", models: [{ id: "chat" }], ${LOGIN("Typed")} }`,
	);
	const bad = await writeExtension(
		dir.join("bad.ts"),
		"vllm",
		`{ ${BAD_PRICES}, ${LOGIN("Skipped")}, stream: () => { throw new Error("the skipped provider served a request"); } }`,
	);
	const extensions = [typed];
	extensions.splice(index, 0, bad);
	const names = () => getOAuthProviders().map(provider => provider.name);
	try {
		expect(await gatewayModels(extensions)).toContain(`${PROVIDER}/chat`);
		expect(getProviderHooks("vllm")).toBeUndefined();
		expect(names()).not.toContain("Skipped");

		unregisterOAuthProvider(PROVIDER);
		await brokerLogins(extensions);
		expect(names()).toContain("Typed");
		expect(names()).not.toContain("Skipped");
	} finally {
		setProviderHooks("vllm", undefined);
		setRuntimeProviderRule("vllm", undefined);
		unregisterOAuthProvider("vllm");
	}
});

// Creating a symlink needs a privilege on Windows.
test.skipIf(process.platform === "win32")("both services skip an extension path that is a symlink loop", async () => {
	const loop = dir.join("loop.ts");
	await fs.symlink("loop.ts", loop);
	const valid = await writeExtension(dir.join("valid.ts"), PROVIDER, VALID_CONFIG);
	expect(await brokerLogins([loop, valid])).toContain(PROVIDER);
	expect(await gatewayModels([loop, valid])).toContain(MODEL);
});

const CHAT = `${ACME}, models: [{ id: "chat" }]`;

test.each([
	[
		"another extension's invalid takeover",
		[[`${CHAT}, ${LOGIN("First")}`], [`headers: { "x-acme": 1 }, ${LOGIN("Second")}`]],
		"First",
	],
	[
		"a rule its earlier models cannot be priced under",
		[[`${CHAT}, ${LOGIN("First")}`, `${BAD_PRICES}, ${LOGIN("Second")}`]],
		"First",
	],
	[
		"valid models that follow a skipped rule of the same extension",
		[[`${BAD_PRICES}, ${LOGIN("First")}`, `${CHAT}, ${LOGIN("Second")}`]],
		"Second",
	],
	[
		"a valid takeover from a provider with such a rule",
		[[`${BAD_PRICES}, ${LOGIN("First")}`], [`${CHAT}, ${LOGIN("Second")}`]],
		"Second",
	],
])("the broker and the gateway keep the same login after %s", async (_label, calls, expected) => {
	expect(await takeoverLogins(calls)).toEqual({ broker: expected, gateway: expected });
});

test.each([
	["a mode only", PROVIDER, `${ACME}, models: [{ id: "chat", reasoning: true, thinking: { mode: "effort" } }]`],
	["no fields", PROVIDER, `${ACME}, models: [{ id: "chat", reasoning: true, thinking: {} }]`],
	["an empty ladder", PROVIDER, `${ACME}, models: [{ id: "chat", reasoning: true, thinking: { efforts: [] } }]`],
])("sessions and both services load a model whose thinking has %s", async (_label, name, fields) => {
	const config = `{ ${fields}, ${LOGIN("Sparse")} }`;
	const extension = await writeExtension(dir.join("sparse.ts"), name, config);
	const storage = await AuthStorage.create(":memory:");
	try {
		const settings = Settings.isolated();
		const registry = new ModelRegistry(storage, undefined, { ignoreLocalModelConfig: true, settings });
		await loadCliExtensionProviders(registry, settings, getProjectDir(), {
			additionalExtensionPaths: [extension],
			disableExtensionDiscovery: true,
			discoverModels: false,
		});
		expect(registry.find(name, "chat")?.thinking?.efforts.length).toBeGreaterThan(0);

		unregisterOAuthProvider(name);
		expect(await gatewayModels([extension])).toContain(`${name}/chat`);

		unregisterOAuthProvider(name);
		await brokerLogins([extension]);
		expect(getOAuthProviders().map(provider => provider.name)).toContain("Sparse");
	} finally {
		unregisterOAuthProvider(name);
		storage.close();
	}
});

test("only the services load a bundled model an extension redeclares with a thinking mode and no efforts", async () => {
	const config = `{ ${ACME}, models: [{ id: "claude-opus-4-5", thinking: { mode: "effort" } }], ${LOGIN("Sparse")} }`;
	const extension = await writeExtension(dir.join("sparse.ts"), "anthropic", config);
	const storage = await AuthStorage.create(":memory:");
	try {
		expect(await gatewayModels([extension])).toContain("anthropic/claude-opus-4-5");
		unregisterOAuthProvider("anthropic");
		await brokerLogins([extension]);
		expect(getOAuthProviders().map(provider => provider.name)).toContain("Sparse");

		const settings = Settings.isolated();
		const registry = new ModelRegistry(storage, undefined, { ignoreLocalModelConfig: true, settings });
		await loadCliExtensionProviders(registry, settings, getProjectDir(), {
			additionalExtensionPaths: [extension],
			disableExtensionDiscovery: true,
			discoverModels: false,
		});
		expect(() => registry.find("anthropic", "claude-opus-4-5")).toThrow();
	} finally {
		unregisterOAuthProvider("anthropic");
		storage.close();
	}
});

test.each([
	["baseUrl is false", "baseUrl: false"],
	["models is an empty string", 'models: ""'],
])("the broker keeps the login of a provider whose %s", async (_label, field) => {
	const extension = await writeExtension(dir.join("empty.ts"), PROVIDER, `{ ${field}, ${LOGIN("Empty")} }`);
	expect(await brokerLogins([extension])).toContain(PROVIDER);
});

test("a session registers a provider whose rule both services skip", async () => {
	const extension = await writeExtension(dir.join("rule.ts"), "anthropic", `{ ${BAD_PRICES}, ${LOGIN("Rule")} }`);
	const names = () => getOAuthProviders().map(provider => provider.name);
	const storage = await AuthStorage.create(":memory:");
	try {
		await brokerLogins([extension]);
		await gatewayModels([extension]);
		expect(names()).not.toContain("Rule");

		const settings = Settings.isolated();
		const registry = new ModelRegistry(storage, undefined, { ignoreLocalModelConfig: true, settings });
		await loadCliExtensionProviders(registry, settings, getProjectDir(), {
			additionalExtensionPaths: [extension],
			disableExtensionDiscovery: true,
			discoverModels: false,
		});
		expect(names()).toContain("Rule");
	} finally {
		setRuntimeProviderRule("anthropic", undefined);
		unregisterOAuthProvider("anthropic");
		storage.close();
	}
});

test.each([
	["null", "null"],
	["no list of disabled plugins", `{ "disabled": true }`],
])("both auth services ignore project plugin overrides that hold %s", async (_label, overrides) => {
	await installGoodAndBad();
	await writeExtension(path.join(getPluginsDir(), "node_modules", "bad", "ext.ts"), "acme-other", VALID_CONFIG);
	const project = getProjectDir();
	try {
		setProjectDir(dir.path());
		await Bun.write(dir.join(".omp", "plugin-overrides.json"), overrides);
		clearClaudePluginRootsCache();
		expect(await brokerLogins()).toContain(PROVIDER);
		expect(await gatewayModels()).toContain(MODEL);
	} finally {
		setProjectDir(project);
		unregisterOAuthProvider("acme-other");
	}
});

test("the gateway serves a declared model whose optional fields are null", async () => {
	const nulls = `{ ${ACME}, models: [{ id: "chat", name: null, baseUrl: null, input: null, cost: null }], fetchDynamicModels: async () => [] }`;
	const extension = await writeExtension(dir.join("nulls.ts"), "acme-nulls", nulls);
	expect(await gatewayModels([extension])).toContain("acme-nulls/chat");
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
		const configured = await writeExtension(dir.join("configured.ts"), "acme-configured", VALID_CONFIG);
		await Bun.write(path.join(getAgentDir(), "config.yml"), JSON.stringify({ extensions: [configured] }));
		try {
			const logins = await brokerLogins();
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
