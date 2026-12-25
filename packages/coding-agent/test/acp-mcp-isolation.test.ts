import { afterAll, describe, expect, it, mock } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAcpSessionFactory } from "@oh-my-pi/pi-coding-agent/main";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const authStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(authStorage);

afterAll(() => {
	authStorage.close();
});

type FactoryOptions = Parameters<typeof createAcpSessionFactory>[0];

function factory(dir: TempDir, overrides: Pick<FactoryOptions, "createSession"> & Partial<FactoryOptions>) {
	return createAcpSessionFactory({
		baseOptions: {},
		settings: Settings.isolated(),
		sessionDir: dir.join("sessions"),
		authStorage,
		modelRegistry,
		parsedArgs: { invalidFlagValues: [] },
		rawArgs: [],
		...overrides,
	});
}

function recordCreation(
	overrides: Partial<AgentSession> = {},
	onCreate?: (options: CreateAgentSessionOptions) => void,
) {
	const session = { addDisposer: mock(), setScopedModelsRefresher: mock(), ...overrides } as unknown as AgentSession;
	return mock(async (options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
		onCreate?.(options);
		return {
			session,
			extensionsResult: options.preloadedExtensions ?? { extensions: [], errors: [], runner: undefined },
			eventBus: options.eventBus ?? new EventBus(),
			setToolUIContext: () => {},
		} as CreateAgentSessionResult;
	});
}

it("ignores host MCP even when base options opt in (#1234)", async () => {
	using dir = TempDir.createSync("pi-acp-mcp-isolation-");
	const createSession = recordCreation();
	await factory(dir, { baseOptions: { enableMCP: true }, createSession })(dir.path());
	expect(createSession.mock.calls[0]?.[0].enableMCP).toBe(false);
});

it("passes the launch's MCP-disabled policy to the ACP agent handle", async () => {
	using dir = TempDir.createSync("pi-acp-no-mcp-");
	const enabledCreate = recordCreation();
	const enabled = await factory(dir, { createSession: enabledCreate })(dir.path());
	expect(enabled).toMatchObject({ mcpDisabled: false });
	expect(enabledCreate.mock.calls[0]?.[0].mcpUriAccess).toBe(true);
	const disabledCreate = recordCreation();
	const disabled = await factory(dir, {
		baseOptions: { enableMCP: false },
		createSession: disabledCreate,
	})(dir.path());
	expect(disabled).toMatchObject({ mcpDisabled: true });
	expect(disabledCreate.mock.calls[0]?.[0].mcpUriAccess).toBe(false);
});

it("rejects missing tools and disposes the completed session", async () => {
	using dir = TempDir.createSync("pi-acp-tool-allowlist-");
	const dispose = mock(async () => {});
	const createSession = recordCreation({ getAllToolNames: () => ["read"], dispose });
	const open = factory(dir, {
		createSession,
		parsedArgs: { tools: ["read", "missing"], invalidFlagValues: [] },
		rawArgs: ["--tools", "read,missing"],
	});
	await expect(open(dir.path())).rejects.toThrow(/Unknown tool in --tools: missing/);
	expect(dispose).toHaveBeenCalledTimes(1);
});

it.each([false, true])("loads only trusted extensions before creating the session (throws=%s)", async throws => {
	using dir = TempDir.createSync("pi-acp-trusted-extension-");
	const trusted = dir.join("trusted.ts");
	const fired = dir.join("event-fired");
	const ambient = dir.join("ambient-loaded");
	await Bun.write(
		dir.join(".omp/extensions/ambient.ts"),
		`await Bun.write(${JSON.stringify(ambient)}, "loaded"); export default function () {}`,
	);
	await Bun.write(
		trusted,
		throws
			? 'throw new Error("trusted extension fixture");'
			: `import { writeFileSync } from "node:fs"; export default function (pi) { pi.events.on("acp-session-live", () => writeFileSync(${JSON.stringify(fired)}, "fired")); }`,
	);
	const createSession = recordCreation({}, options => options.eventBus?.emit("acp-session-live", undefined));
	const open = factory(dir, {
		baseOptions: { disableExtensionDiscovery: true, additionalExtensionPaths: [trusted] },
		parsedArgs: { trustedExtensions: [trusted], invalidFlagValues: [] },
		createSession,
	});
	if (throws) {
		await expect(open(dir.path())).rejects.toThrow(/Trusted extension failed to load.*fixture/);
		expect(createSession).not.toHaveBeenCalled();
	} else {
		await open(dir.path());
		expect(await Bun.file(fired).text()).toBe("fired");
	}
	expect(await Bun.file(ambient).exists()).toBe(false);
});

it("re-resolves the title policy in the session cwd (PR #3736)", async () => {
	using dir = TempDir.createSync("pi-acp-title-prompt-");
	const project = dir.join("project");
	await Bun.write(`${project}/.omp/TITLE_SYSTEM.md`, "Project-specific title policy.");
	const createSession = recordCreation();
	await factory(dir, { baseOptions: { titleSystemPrompt: "Launch-cwd policy" }, createSession })(project);
	expect(createSession.mock.calls[0]?.[0].titleSystemPrompt).toBe("Project-specific title policy.");
});

describe("createAcpSessionFactory scope rebuild after discovery", () => {
	it("does not write the scope of a session disposed while discovery is pending", async () => {
		using tempDir = TempDir.createSync("pi-acp-scope-disposal-");
		const scopeModel = (id: string): Model<Api> =>
			buildModel({
				id,
				name: id,
				api: "anthropic-messages",
				provider: "prov",
				baseUrl: "https://example.com",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 8_192,
			});
		let available = [scopeModel("a")];
		const discovery = Promise.withResolvers<void>();
		const registry = {
			getAvailable: () => available,
			getDiscoverableProviders: () => [],
			createStartupModelCacheHydrator: () => async () => {},
			refresh: async () => {},
			awaitBackgroundRefresh: () => discovery.promise,
			reapplyModelPolicies: () => {},
		} as unknown as ModelRegistry;
		const scopeWrites: string[][] = [];
		const fakeSession = {
			isDisposed: false,
			scopedModels: [] as Array<{ model: Model }>,
			addDisposer: mock(),
			setScopedModelsRefresher: mock(),
			setScopedModels(models: Array<{ model: Model }>) {
				scopeWrites.push(models.map(entry => entry.model.id));
				this.scopedModels = models;
			},
		};
		const open = factory(tempDir, {
			settings: Settings.isolated({ enabledModels: ["prov/a", "prov/b"] }),
			modelRegistry: registry,
			createSession: async () =>
				({ session: fakeSession, setToolUIContext: () => {} }) as unknown as CreateAgentSessionResult,
		});
		await open(tempDir.path());
		expect(scopeWrites).toEqual([["a"]]);

		fakeSession.isDisposed = true;
		available = [scopeModel("a"), scopeModel("b")];
		discovery.resolve();
		await Bun.sleep(0);

		expect(scopeWrites).toEqual([["a"]]);
	});
});
