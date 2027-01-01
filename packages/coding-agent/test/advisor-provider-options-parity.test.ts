/**
 * Contract: the advisor `Agent` built by `#buildAdvisorRuntime` inherits the session's
 * provider-shaping options (stream hooks, prompt cache key, provider session state,
 * transport settings) so its requests cache and route like the main turn (#3639).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { Agent, type AgentOptions, type StreamFn } from "@oh-my-pi/pi-agent-core";
import type { Context, FetchImpl, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai/auth-retry";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SessionAccountPoolScope } from "@oh-my-pi/pi-coding-agent/config/account-pools";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	cfgProvidersOpenaiResponsesWebsockets,
	cfgProvidersOpenaiWebsockets,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { endpoint as responsesEndpoint } from "../../ai/test/fixtures/openai-responses-server";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

/** Provider-facing advisor session ids must be UUIDv7 (#5040). */
const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function metadataSessionId(options: SimpleStreamOptions | undefined): string {
	const userId = options?.metadata?.user_id;
	if (typeof userId !== "string") throw new Error("Expected metadata.user_id");
	const parsed: unknown = JSON.parse(userId);
	if (!parsed || typeof parsed !== "object" || !("session_id" in parsed) || typeof parsed.session_id !== "string") {
		throw new Error("Expected metadata.user_id.session_id");
	}
	return parsed.session_id;
}

describe("AgentSession advisor provider-options parity", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;
	let cacheDir: TempDir;
	let tempDir: TempDir;
	let session: AgentSession;
	let sessionManager: SessionManager;

	beforeAll(() => {
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		// Isolated discovery cache keeps the bundled catalog authoritative.
		cacheDir = TempDir.createSync("pi-advisor-parity-cache-");
		modelRegistry = new ModelRegistry(authStorage, cacheDir.join("models.yml"), {
			settings: Settings.isolated(),
			cacheDbPath: cacheDir.join("models.db"),
		});
		model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	});

	afterAll(() => {
		authStorage.close();
		closeModelCache();
		cacheDir.removeSync();
	});

	beforeEach(() => {
		tempDir = TempDir.createSync("pi-advisor-parity-");
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
	});

	afterEach(async () => {
		await session.dispose();
		await tempDir.remove().catch(() => {});
	});

	function startAdvisor(
		options: {
			config?: Partial<AgentSessionConfig>;
			agent?: Partial<AgentOptions>;
			role?: string;
			beforeEnable?: (session: AgentSession) => void;
		} = {},
	) {
		const captured: Array<SimpleStreamOptions | undefined> = [];
		const capture: StreamFn = (_m, _ctx, opts) => {
			captured.push(opts);
			throw new Error("capture-stop");
		};
		const mainAgent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			...options.agent,
		});
		session = new AgentSession({
			agent: mainAgent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"providers.openrouterVariant": "floor",
				"model.loopGuard.enabled": true,
			}),
			modelRegistry,
			advisorStreamFn: capture,
			...options.config,
		});
		session.settings.setModelRole("advisor", options.role ?? "anthropic/claude-sonnet-4-5");
		options.beforeEnable?.(session);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const advisor = session.getAdvisorAgent();
		if (!advisor?.sessionId) throw new Error("Expected advisor agent with a provider session id");
		return { mainAgent, advisor, captured };
	}

	it("forwards SDK provider hooks, cache identity, and provider state onto the advisor's stream call", async () => {
		const onPayload = async (payload: unknown) => payload;
		const { advisor, captured } = startAdvisor({
			config: {
				onPayload,
				onResponse: async () => undefined,
				onSseEvent: () => {},
				transformProviderContext: async <T>(context: T): Promise<T> => context,
			},
		});
		// A live Codex global opt-in must not opt this Anthropic advisor into WebSockets.
		cfgProvidersOpenaiWebsockets.set(session.settings, "on");
		await advisor.prompt("ping").catch(() => {});

		const opts = captured[0]!;
		expect(typeof opts.onResponse).toBe("function");
		expect(typeof opts.onSseEvent).toBe("function");
		expect(opts.onPayload).toBe(onPayload);
		// Without a parent providerPromptCacheKey the advisor keys the cache by its own UUIDv7 session id.
		expect(opts.sessionId).toBe(advisor.sessionId);
		expect(opts.promptCacheKey).toBe(advisor.sessionId);
		expect(opts.providerSessionState).toBe(session.providerSessionState);
		expect(opts.preferWebsockets).toBeUndefined();
	});

	it("gives each advisor a provider transform of its own, apart from the main loop's", async () => {
		const mainRequests: Context[] = [];
		const advisorRequests: Context[][] = [];
		const { advisor } = startAdvisor({
			config: {
				advisorConfigs: [{ name: "alpha" }, { name: "beta" }],
				transformProviderContext: (context: Context) => {
					mainRequests.push(context);
					return context;
				},
				createAdvisorTransformProviderContext: () => {
					const requests: Context[] = [];
					advisorRequests.push(requests);
					return (context: Context) => {
						requests.push(context);
						return context;
					};
				},
			},
		});
		expect(advisorRequests).toHaveLength(2);
		await advisor.prompt("ping").catch(() => {});
		expect(advisorRequests[0]!.length).toBeGreaterThan(0);
		expect(advisorRequests[1]).toHaveLength(0);
		expect(mainRequests).toHaveLength(0);
	});

	it.each([true, false])("uses the model's WS veto %s on a real advisor request", async preferWebsockets => {
		const fixture = responsesEndpoint();
		const advisorModel = getBundledModel("openai", "gpt-5.4");
		const baseUrl = `${fixture.server.url.origin}/v1`;
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry.registerProvider("openai", {
			api: "openai-responses",
			apiKey: "test-key",
			baseUrl,
			models: [{ ...advisorModel, baseUrl, contextWindow: 128_000, maxTokens: 16_000, preferWebsockets }],
		});
		try {
			const { advisor } = startAdvisor({
				config: { advisorStreamFn: undefined },
				role: `openai/${advisorModel.id}`,
				beforeEnable: s => cfgProvidersOpenaiResponsesWebsockets.set(s.settings, true),
			});
			await advisor.prompt("ping");
			expect(fixture.requests).toHaveLength(preferWebsockets ? 1 : 0);
			expect(fixture.httpRequests).toHaveLength(preferWebsockets ? 0 : 1);
		} finally {
			modelRegistry.unregisterProvider("openai");
			await fixture.server.stop(true);
		}
	});

	it("caps Codex SSE attempts inside each advisor-level retry", async () => {
		authStorage.keys.setRuntime("openai-codex", "test-key");
		const captured: Array<{ model: Model; opts: SimpleStreamOptions | undefined }> = [];
		let requestCount = 0;
		const fetchMock: FetchImpl = async () => {
			requestCount += 1;
			throw new TypeError("The socket connection was closed unexpectedly");
		};
		const { advisor } = startAdvisor({
			config: {
				advisorStreamFn: (requestModel, context, opts) => {
					captured.push({ model: requestModel, opts });
					return streamSimple(requestModel, context, { ...opts, preferWebsockets: false, fetch: fetchMock });
				},
			},
			role: "openai-codex/gpt-5.6-sol",
			beforeEnable: s => cfgProvidersOpenaiWebsockets.set(s.settings, "on"),
		});
		await advisor.prompt("ping").catch(() => {});

		expect(captured[0]?.model.api).toBe("openai-codex-responses");
		expect(captured[0]?.opts?.codexSseMaxAttempts).toBe(1);
		expect(captured[0]?.opts?.preferWebsockets).toBe(true);
		expect(requestCount).toBe(1);
		expect(advisor.state.error).toContain("socket connection was closed unexpectedly");
	});

	it("reuses the main agent's providerPromptCacheKey unchanged so tan/shared sessions stay on the parent shard", () => {
		// #3640 review: a pinned parent key must pass through byte-for-byte; the session id stays advisor-scoped.
		const { advisor } = startAdvisor({ agent: { promptCacheKey: "tan-parent-cache-key" } });
		expect(advisor.promptCacheKey).toBe("tan-parent-cache-key");
		expect(advisor.sessionId).toMatch(UUID_V7_PATTERN);
		expect(advisor.sessionId).not.toBe(advisor.promptCacheKey);
	});

	it("propagates the advisor's own provider session id via metadata.user_id, distinct from the main agent (#6625)", async () => {
		const { mainAgent, advisor, captured } = startAdvisor();
		await advisor.prompt("ping").catch(() => {});
		const mainSessionId = metadataSessionId({ metadata: mainAgent.metadataForProvider("anthropic") });
		expect(metadataSessionId(captured[0])).toBe(advisor.sessionId!);
		expect(mainSessionId).toBeTruthy();
		expect(metadataSessionId(captured[0])).not.toBe(mainSessionId);
	});

	// fork() syncs the primary identity without resetSessionState(); the advisor must still rebind (#6625 review).
	it.each(["newSession", "fork"] as const)(
		"refreshes the advisor provider session identity after %s",
		async method => {
			const { mainAgent, advisor, captured } = startAdvisor();
			const previous = advisor.sessionId;

			expect(await session[method]()).toBe(true);
			expect(session.getAdvisorAgent()).toBe(advisor);
			expect(advisor.sessionId).toMatch(UUID_V7_PATTERN);
			expect(advisor.sessionId).not.toBe(previous);
			expect(advisor.sessionId).not.toBe(mainAgent.sessionId);
			// A fork inherits the parent's prompt-cache shard; a new session keys by the advisor's own id.
			expect(advisor.promptCacheKey).toBe(method === "fork" ? mainAgent.promptCacheKey : advisor.sessionId);

			await advisor.prompt("ping").catch(() => {});
			expect(metadataSessionId(captured[0])).toBe(advisor.sessionId!);
		},
	);

	it("keeps the advisor inside the primary session's OAuth account pool until dispose", async () => {
		const pooledStorage = createInMemoryAuthStorage();
		try {
			await pooledStorage.credentials.set(
				"anthropic",
				["a", "b", "c"].map(suffix => ({
					type: "oauth" as const,
					access: `access-${suffix}`,
					refresh: `refresh-${suffix}`,
					expires: Date.now() + 60 * 60_000,
					accountId: `account-${suffix}`,
					email: `${suffix}@example.com`,
					orgId: `org-${suffix}`,
				})),
			);
			pooledStorage.keys.setRuntime("anthropic", "runtime-key");
			const accountPoolScope = new SessionAccountPoolScope(
				pooledStorage,
				{ anthropic: ["email:c@example.com|org:org-c"] },
				sessionManager.getSessionId(),
			);
			const registry = new ModelRegistry(pooledStorage, tempDir.join("models.yml"), {
				settings: Settings.isolated(),
				cacheDbPath: tempDir.join("models.db"),
			});
			const { mainAgent, advisor } = startAdvisor({
				config: {
					modelRegistry: accountPoolScope.registry(registry),
					accountPoolScope,
					advisorStreamFn: undefined,
				},
			});
			const ids = [advisor.sessionId!, mainAgent.sessionId!];
			expect(await resolveApiKeyOnce(await advisor.getApiKey!(model))).toBe("access-c");
			for (const id of ids) expect(await pooledStorage.keys.get("anthropic", id)).toBe("access-c");

			// Dispose lifts the pool from every provider session id the session restricted.
			await session.dispose();
			for (const id of ids) expect(await pooledStorage.keys.get("anthropic", id)).toBe("runtime-key");
		} finally {
			await session.dispose();
			pooledStorage.close();
		}
	});
});
