import { afterEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { compact, DEFAULT_COMPACTION_SETTINGS } from "@oh-my-pi/pi-agent-core/compaction";
import * as ai from "@oh-my-pi/pi-ai";
import { getOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createFileOps } from "@oh-my-pi/snapcompact";
import * as catalog from "../src/antigravity/catalog";
import { api } from "../src/antigravity/stream";
import { ModelRegistry } from "../src/config/model-registry";
import { CHAT_MODEL_ROLE_IDS, getRoleInfo } from "../src/config/model-roles";
import { resolveModelRoleValue } from "../src/config/model-resolver";
import { Settings } from "../src/config/settings";
import { builtinProviderSource, ensureBuiltinProvider } from "../src/extensibility/extensions/builtin";
import { RpcClient } from "../src/modes/rpc/rpc-client";
import { type CreateAgentSessionOptions, createAgentSession } from "../src/sdk";
import type { AgentSession } from "../src/session/agent-session";
import { SessionManager } from "../src/session/session-manager";
import { unmeteredMessage } from "../src/utils/title-generator";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { getTestModel } from "./helpers/model-fixtures";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

const other = getTestModel("antigravity-cli");
const native = { ...other, api, provider: "antigravity" };

async function sessionTree() {
	const tmp = await TempDir.create("antigravity-lifecycle-");
	const authStorage = createInMemoryAuthStorage();
	const registry = new ModelRegistry(authStorage, tmp.join("models.yml"), { cacheDbPath: tmp.join("models.db") });
	const sessions: AgentSession[] = [];
	return {
		registry,
		async open(options: CreateAgentSessionOptions) {
			const { session } = await createAgentSession({
				...bareSessionOptions(),
				cwd: tmp.path(),
				agentDir: tmp.path(),
				sessionManager: SessionManager.inMemory(tmp.path()),
				modelRegistry: registry,
				settings: Settings.isolated(),
				hasUI: true,
				deferInteractiveStartupWork: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
				...options,
			});
			sessions.push(session);
			return session;
		},
		async [Symbol.asyncDispose]() {
			for (const session of sessions.reverse()) await session.dispose();
			registry.clearSourceRegistrations(builtinProviderSource);
			authStorage.close();
			await tmp[Symbol.asyncDispose]();
		},
	};
}

function requestHooks(session: AgentSession) {
	return session
		.extensionRunner!.getLoadedExtensions()
		.flatMap(extension =>
			extension.path === builtinProviderSource ? (extension.handlers.get("before_provider_request") ?? []) : [],
		);
}

afterEach(() => vi.restoreAllMocks());

test("native parent and child bind separate request hooks without shifting or forwarding SDK inline IDs", async () => {
	await using tree = await sessionTree();
	const register = vi.spyOn(tree.registry, "registerProvider");
	const parent = await tree.open({
		model: native,
		extensions: [pi => pi.registerFlag("caller", { type: "boolean" })],
	});
	const child = await tree.open({
		model: native,
		taskDepth: 1,
		preloadedPreparedExtensions: parent.preparedExtensions,
	});
	for (const session of [parent, child]) {
		expect(requestHooks(session)).toHaveLength(1);
		expect(session.preparedExtensions?.map(source => source.path)).toEqual(["<inline-0>"]);
		expect(session.extensionRunner!.getLoadedExtensions().find(ext => ext.flags.has("caller"))?.path).toBe(
			"<inline-0>",
		);
	}
	expect(requestHooks(parent)[0]).not.toBe(requestHooks(child)[0]);
	expect(register.mock.calls.filter(([name]) => name === native.provider)).toHaveLength(1);
	const sibling = await tree.open({
		model: other,
		taskDepth: 1,
		preloadedPreparedExtensions: parent.preparedExtensions,
	});
	expect(requestHooks(sibling)).toHaveLength(0);
	expect(tree.registry.getDiscoveryProviderId(native.provider)).toBe(native.provider);
	expect(ai.getCustomApi(api)).toBeDefined();
});

test("/model resolves all compatible Antigravity roles and leaves incompatible kinds unavailable", async () => {
	await using tree = await sessionTree();
	const settings = Settings.isolated();
	const selector = "antigravity/gemini-4-carbon:high";
	settings.setModelRole("smol", selector);
	tree.registry.authStorage.keys.setRuntime(native.provider, "test-key");
	vi.spyOn(catalog, "fetchDynamicModels").mockResolvedValue(
		catalog.parseAgyModelList("gemini-4-carbon-low\tCarbon (Low)\ngemini-4-carbon-high\tCarbon (High)"),
	);
	const session = await tree.open({ settings, model: other });
	await tree.registry.refreshProvider(native.provider, "online");
	const ctx = session.extensionRunner!.createContext();
	const chat = tree.registry.find(native.provider, "gemini-4-carbon")!;
	expect(chat.api).toBe(api);
	for (const role of [...CHAT_MODEL_ROLE_IDS, "judge", "custom-fast"]) {
		settings.setModelRole(role, selector);
		expect(getRoleInfo(role, settings).accepts(chat)).toBe(true);
		expect(ctx.models.resolve(`@${role}`)?.id).toBe(chat.id);
		expect(resolveModelRoleValue(`@${role}`, [chat], { settings }).thinkingLevel).toBe(ai.Effort.High);
	}
	const image = tree.registry.find(native.provider, catalog.imageModel)!;
	expect(getRoleInfo("image", settings).accepts(image)).toBe(true);
	for (const role of ["web", "speech", "dictation"]) expect(getRoleInfo(role, settings).accepts(chat)).toBe(false);
});

test("a cold CLI role selects native Antigravity before the first request", async () => {
	await using tree = await sessionTree();
	const settings = Settings.isolated();
	settings.setModelRole("native-test", `antigravity/${native.id}`);
	vi.spyOn(catalog, "fetchDynamicModels").mockResolvedValue(catalog.parseAgyModelList(`${native.id}\tTest model`));
	const session = await tree.open({ settings, modelPattern: "native-test" });
	expect(session.model).toMatchObject({ id: native.id, provider: native.provider, api });
	expect(requestHooks(session)).toHaveLength(1);
});

test.each(["default", "resume"] as const)("cold UI %s selects native chat before background discovery", async mode => {
	await using tree = await sessionTree();
	const id = "gemini-4-carbon";
	const selector = `${native.provider}/${id}`;
	const sessionManager = SessionManager.inMemory();
	if (mode === "resume") sessionManager.appendModelChange(selector);
	const settings = Settings.isolated({ modelRoles: { default: mode === "default" ? selector : "default" } });
	await tree.registry.authStorage.credentials.set(native.provider, {
		type: "oauth",
		access: "test-access",
		refresh: "test-refresh",
		expires: Date.now() + 3_600_000,
	});
	const discover = vi
		.spyOn(catalog, "fetchDynamicModels")
		.mockResolvedValue(catalog.parseAgyModelList(`${id}\tCarbon`));
	const session = await tree.open({ settings, sessionManager });
	expect(session.model).toMatchObject({ id, provider: native.provider, api });
	expect(ai.getCustomApi(session.model!.api)?.sourceId).toBe(builtinProviderSource);
	expect(requestHooks(session)).toHaveLength(1);
	expect(discover).toHaveBeenCalledTimes(1);
});

test.each(["earlier", "later", "restored", "explicit"] as const)(
	"cold UI respects %s native default precedence",
	async mode => {
		await using tree = await sessionTree();
		const fallback = getTestModel("anthropic");
		const saved = `${fallback.provider}/${fallback.id}`;
		const preferred = "antigravity/gemini-4-carbon";
		const role = mode === "later" ? `${saved}, ${preferred}` : `${preferred}, ${saved}`;
		const settings = Settings.isolated({ modelRoles: { default: role } });
		const sessionManager = SessionManager.inMemory();
		if (mode === "restored") sessionManager.appendModelChange(saved);
		tree.registry.authStorage.keys.setRuntime(fallback.provider, "test-key");
		tree.registry.authStorage.keys.setRuntime(native.provider, "test-key");
		const discover = vi
			.spyOn(catalog, "fetchDynamicModels")
			.mockResolvedValue(catalog.parseAgyModelList("gemini-4-carbon\tCarbon"));
		const session = await tree.open({ settings, sessionManager, model: mode === "explicit" ? fallback : undefined });
		const expected = mode === "earlier" ? preferred : saved;
		expect(`${session.model?.provider}/${session.model?.id}`).toBe(expected);
		expect(session.model?.api).toBe(mode === "earlier" ? api : fallback.api);
		expect(discover).toHaveBeenCalledTimes(mode === "earlier" ? 1 : 0);
	},
);

test.each(["settings", "explicit thinking", "explicit scope", "disabled", "excluded"] as const)(
	"cold UI resolves the higher-priority native default against the startup scope: %s",
	async mode => {
		await using tree = await sessionTree();
		const fallback = getTestModel("anthropic");
		const fallbackId = `${fallback.provider}/${fallback.id}`;
		const preferred = "antigravity/gemini-4-carbon";
		const settings = Settings.isolated({
			modelRoles: { default: `${preferred}:high, ${fallbackId}:low` },
			enabledModels: mode === "excluded" ? [fallbackId] : [preferred, fallbackId],
			disabledProviders: mode === "disabled" ? [native.provider] : [],
		});
		tree.registry.authStorage.keys.setRuntime(fallback.provider, "test-key");
		tree.registry.authStorage.keys.setRuntime(native.provider, "test-key");
		const discover = vi
			.spyOn(catalog, "fetchDynamicModels")
			.mockResolvedValue(
				catalog.parseAgyModelList("gemini-4-carbon-low\tCarbon (Low)\ngemini-4-carbon-high\tCarbon (High)"),
			);
		const session = await tree.open({
			settings,
			model: fallback,
			modelFromSettings: true,
			scopedModels: [{ model: fallback, thinkingLevel: ai.Effort.Low }],
			scopedModelsFromSettings: mode !== "explicit scope",
			thinkingLevel: ai.Effort.Low,
			thinkingLevelFromSettings: mode !== "explicit thinking",
		});
		const nativeWins = mode === "settings" || mode === "explicit thinking";
		expect(`${session.model?.provider}/${session.model?.id}`).toBe(nativeWins ? preferred : fallbackId);
		if (nativeWins) expect(session.thinkingLevel).toBe(mode === "settings" ? ai.Effort.High : ai.Effort.Low);
		expect(discover).toHaveBeenCalledTimes(nativeWins ? 1 : 0);
	},
);

test.each(["https://example.invalid/v1", "local://agy-cli"])(
	"a static Antigravity extension at %s keeps its own transport and request hooks",
	async baseUrl => {
		await using tree = await sessionTree();
		const model = {
			...getTestModel("openai"),
			provider: native.provider,
			baseUrl,
			id: "external-chat",
		};
		const session = await tree.open({
			model,
			extensions: [
				pi =>
					pi.registerProvider(model.provider, {
						api: model.api,
						baseUrl: model.baseUrl,
						apiKey: "test-key",
						models: catalog.parseAgyModelList(`${model.id}\tTest model`),
					}),
			],
		});
		ensureBuiltinProvider(tree.registry, model.provider);
		expect(tree.registry.find(model.provider, model.id)?.api).toBe(model.api);
		expect(tree.registry.getDiscoveryProviderId(model.provider)).toBeUndefined();
		expect(requestHooks(session)).toHaveLength(0);
	},
);

test("a dynamic extension's local chat model is not rebound to an absent built-in transport", async () => {
	await using tree = await sessionTree();
	const model = { ...other, provider: native.provider, api: "antigravity-acp", baseUrl: "local://agy-cli" };
	const session = await tree.open({
		model,
		extensions: [
			pi =>
				pi.registerProvider(model.provider, {
					api: model.api,
					baseUrl: model.baseUrl,
					fetchDynamicModels: async () => catalog.parseAgyModelList("external-chat\tTest model"),
				}),
		],
	});
	expect(session.model?.api).toBe(model.api);
	expect(requestHooks(session)).toHaveLength(0);
});

test("a preselected Antigravity chat seed cannot dispatch to the legacy transport", async () => {
	await using tree = await sessionTree();
	const seed = { ...other, provider: native.provider, baseUrl: "local://agy-cli" };
	const session = await tree.open({ model: seed });
	expect(session.model).toMatchObject({ id: seed.id, provider: seed.provider, api });
	expect(seed.api).toBe("antigravity-acp");
	const legacy = await tree.open({ model: other });
	expect(legacy.model?.api).toBe(other.api);
	expect(requestHooks(legacy)).toHaveLength(0);
});

test("another provider stays untouched until login and concurrent first Antigravity requests bind only once", async () => {
	await using tree = await sessionTree();
	const session = await tree.open({ model: other });
	expect(tree.registry.getDiscoveryProviderId(native.provider)).toBeUndefined();
	expect(requestHooks(session)).toHaveLength(0);
	ensureBuiltinProvider(tree.registry, native.provider);
	expect(getOAuthProvider(native.provider)?.sourceId).toBe(builtinProviderSource);
	expect(requestHooks(session)).toHaveLength(0);
	const { onPayload } = session.prepareSimpleStreamOptions({});
	await Promise.all([onPayload!({}, native), onPayload!({}, native)]);
	expect(requestHooks(session)).toHaveLength(1);
});

async function fakeAgy(tmp: TempDir) {
	const executable = tmp.join("agy.ts");
	await Bun.write(
		executable,
		`#!/usr/bin/env bun
import * as fs from "node:fs/promises";
const command = Bun.argv.slice(2).join(" ");
await fs.appendFile(import.meta.dir + "/calls", command + "\\n");
if (command === "login --no-browser") {
	console.log("https://accounts.google.com/test");
	if ((await Bun.stdin.text()).trim() !== "test-code") process.exit(2);
	await Bun.write(process.env.HOME + "/.gemini/antigravity-cli/antigravity-oauth-token-unified",
		JSON.stringify({token: {access_token: "test-access", refresh_token: "test-refresh", expiry: "2099-01-01T00:00:00Z"}}));
} else if (command === "login --status") console.log("Signed in as test@example.com");
else if (command === "models") console.log("gemini-4-carbon\\tGemini Carbon");
else process.exit(1);
`,
	);
	await fs.chmod(executable, 0o755);
	return {
		AGY_BIN: executable,
		HOME: tmp.path(),
		PATH: path.dirname(process.execPath),
		PI_CODING_AGENT_DIR: tmp.join("agent"),
		PI_TEST_RUNTIME: "1",
	};
}

const childSetup = `
import { ModelRegistry } from "./src/config/model-registry";
import { Settings } from "./src/config/settings";
import { createInMemoryAuthStorage } from "./test/helpers/agent-session-setup";
globalThis.fetch = async () => { throw new Error("Unexpected network request"); };
const cwd = process.env.HOME;
const authStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(authStorage, cwd + "/models.yml");
const settings = Settings.isolated();
`;

test("cold one-shot commands leave CLI accounts untouched until an explicit model listing", async () => {
	await using tmp = await TempDir.create("antigravity-discovery-");
	const env = await fakeAgy(tmp);
	await Bun.write(tmp.join(".gemini", "antigravity-cli", "antigravity-oauth-token-unified"), "{}");
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`${childSetup}
import { loadCliExtensionProviders } from "./src/sdk";
import { runModelsListing } from "./src/cli/models-cli";
await loadCliExtensionProviders(modelRegistry, settings, cwd, { disableExtensionDiscovery: true });
const listing = { modelRegistry, cwd, json: true, disableExtensionDiscovery: true };
await runModelsListing({ ...listing, pattern: "openai" });
if (await Bun.file(cwd + "/calls").exists()) throw new Error("Unrelated command launched agy");
await authStorage.credentials.set("antigravity", {
	type: "oauth", access: "test-access", refresh: "test-refresh", expires: Date.now() + 3_600_000,
});
await runModelsListing({ ...listing, pattern: "antigravity" });
authStorage.close();
`,
		],
		{ cwd: path.resolve(import.meta.dir, ".."), env, stdout: "pipe", stderr: "pipe", timeout: 10_000 },
	);
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		Bun.readableStreamToText(child.stdout),
		Bun.readableStreamToText(child.stderr),
	]);
	if (code !== 0) throw new Error(`CLI discovery exited with ${code}: ${stderr}`);
	expect(stdout).toContain("antigravity/gemini-4-carbon");
	expect(await Bun.file(tmp.join("calls")).text()).toBe("models\n");
	expect(await fs.readdir(tmp.join(".gemini"))).toEqual(["antigravity-cli"]);
});

test("RPC login pastes the agy code and stores the signed-in account", async () => {
	await using tmp = await TempDir.create("antigravity-login-");
	const client = new RpcClient({
		cwd: path.resolve(import.meta.dir, ".."),
		env: await fakeAgy(tmp),
		command: () => [
			process.execPath,
			"-e",
			`${childSetup}
import { createAgentSession } from "./src/sdk";
import { runRpcMode } from "./src/modes/rpc/rpc-mode";
import { SessionManager } from "./src/session/session-manager";
import { bareSessionOptions } from "./test/helpers/sdk-bare-session";
const { session } = await createAgentSession({
	...bareSessionOptions(), modelRegistry, cwd, settings, toolNames: [], sessionManager: SessionManager.inMemory(cwd),
});
await runRpcMode(session);
`,
		],
	});
	await client.start();
	try {
		const urls: string[] = [];
		await client.login(native.provider, {
			onOpenUrl: url => urls.push(url),
			onManualCodeInput: () => "https://example.test/callback?code=test-code",
		});
		expect(urls).toEqual(["https://accounts.google.com/test"]);
		expect(await client.getLogoutAccounts(native.provider)).toMatchObject([
			{ provider: native.provider, type: "oauth", label: "test@example.com" },
		]);
	} finally {
		await client.stop();
	}
}, 15_000);

test("online titles use the owning session directory", async () => {
	await using tree = await sessionTree();
	const settings = Settings.isolated({ modelRoles: { tiny: `${native.provider}/${native.id}` } });
	const session = await tree.open({ model: native, settings });
	vi.spyOn(tree.registry, "getAvailable").mockReturnValue([native]);
	vi.spyOn(tree.registry, "getApiKey").mockResolvedValue("test-key");
	const completion = vi
		.spyOn(ai, "completeSimple")
		.mockResolvedValue(unmeteredMessage(native, "<title>Check the catalog</title>"));
	expect(await session.generateTitle("Check the new model catalog for changes")).toBe("Check the catalog");
	expect(completion.mock.calls[0]?.[2]?.cwd).toBe(session.sessionManager.getCwd());
});

test("split compaction keeps the same cwd for history, turn prefix and short summary", async () => {
	await using tmp = await TempDir.create("antigravity-compaction-");
	const directories: (string | undefined)[] = [];
	const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
	await compact(
		{
			firstKeptEntryId: "kept",
			messagesToSummarize: [user("Earlier history")],
			turnPrefixMessages: [user("Current request")],
			recentMessages: [user("Recent message")],
			isSplitTurn: true,
			tokensBefore: 100_000,
			fileOps: createFileOps(),
			settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled: false },
		},
		native,
		"test-key",
		undefined,
		undefined,
		{
			sessionId: "compaction",
			cwd: tmp.path(),
			completeImpl: async (model, _context, options) => {
				directories.push(options.cwd);
				return unmeteredMessage(model, "Catalog updated");
			},
		},
	);
	expect(directories).toEqual([tmp.path(), tmp.path(), tmp.path()]);
});
