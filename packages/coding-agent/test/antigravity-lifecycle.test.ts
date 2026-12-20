import { afterEach, expect, test, vi } from "bun:test";
import { getCustomApi } from "@oh-my-pi/pi-ai";
import { getOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as catalog from "../src/antigravity/catalog";
import { api } from "../src/antigravity/stream";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { builtinProviderSource, ensureBuiltinProvider } from "../src/extensibility/extensions/builtin";
import { type CreateAgentSessionOptions, createAgentSession } from "../src/sdk";
import type { AgentSession } from "../src/session/agent-session";
import { SessionManager } from "../src/session/session-manager";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { getTestModel } from "./helpers/model-fixtures";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

const other = getTestModel("antigravity-cli");
const native = { ...other, api, provider: "antigravity" };

async function sessionTree() {
	const tmp = await TempDir.create("antigravity-lifecycle-");
	const authStorage = createInMemoryAuthStorage();
	const registry = new ModelRegistry(authStorage, tmp.join("models.yml"));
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
	expect(getCustomApi(api)).toBeDefined();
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
