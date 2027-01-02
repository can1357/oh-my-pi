import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { kNoAuth, ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const LM_NATIVE = "http://127.0.0.1:1234/api/v0/models";
const LM_OPENAI = "http://127.0.0.1:1234/v1/models";

/** A fetch answering URLs containing a key with its JSON body (re-evaluated per request); anything else 404s. */
const routes =
	(table: Record<string, () => unknown>): FetchImpl =>
	input => {
		const url = String(input);
		for (const key in table) if (url.includes(key)) return Promise.resolve(Response.json(table[key]!()));
		return Promise.resolve(new Response(null, { status: 404 }));
	};

/** LM Studio serving one `big-model` whose JIT-load state `isLoaded()` reports. */
const jitFetch = (isLoaded: () => boolean) =>
	routes({
		[LM_NATIVE]: () => ({
			data: [
				{
					id: "big-model",
					type: "llm",
					state: isLoaded() ? "loaded" : "not-loaded",
					max_context_length: 262144,
					loaded_context_length: isLoaded() ? 81920 : null,
				},
			],
		}),
		[LM_OPENAI]: () => ({ data: [{ id: "big-model", object: "model" }] }),
	});

describe("ModelRegistry LM Studio Fixes", () => {
	let tempDir: string;
	let authStorage: AuthStorage;
	const createRegistry = async (fetch: FetchImpl) => {
		const registry = new ModelRegistry(authStorage, path.join(tempDir, "models.json"), { fetch });
		await registry.refresh();
		return registry;
	};

	beforeEach(async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-test-lm-studio-fixes-"));
		authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
	});

	afterEach(() => {
		authStorage.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	test("auto-discovers both ollama and lm-studio models independently", async () => {
		const registry = await createRegistry(
			routes({
				":11434/api/tags": () => ({ models: [{ name: "ollama-model" }] }),
				[LM_OPENAI]: () => ({ data: [{ id: "lm-studio-model" }] }),
			}),
		);
		for (const [provider, id] of [
			["ollama", "ollama-model"],
			["lm-studio", "lm-studio-model"],
		]) {
			expect(registry.getAvailable().some(m => m.provider === provider && m.id === id)).toBe(true);
		}
	});

	test("marks LM Studio native VLM models as image-capable", async () => {
		const registry = await createRegistry(
			routes({
				[LM_NATIVE]: () => ({
					data: [
						{ id: "qwen/qwen3.6-27b", type: "vlm", capabilities: ["tool_use"], max_context_length: 262144 },
						{ id: "plain-llm", type: "llm" },
					],
				}),
				[LM_OPENAI]: () => ({ data: [{ id: "qwen/qwen3.6-27b" }, { id: "plain-llm" }] }),
			}),
		);
		expect(registry.find("lm-studio", "qwen/qwen3.6-27b")).toMatchObject({
			input: ["text", "image"],
			contextWindow: 262144,
		});
		expect(registry.find("lm-studio", "plain-llm")?.input).toEqual(["text"]);
	});

	test("LM_STUDIO_BASE_URL can target any local OpenAI-compatible /v1 server", async () => {
		const originalBaseUrl = Bun.env.LM_STUDIO_BASE_URL;
		Bun.env.LM_STUDIO_BASE_URL = "http://127.0.0.1:11434/v1";
		try {
			const registry = await createRegistry(
				routes({ ":11434/v1/models": () => ({ data: [{ id: "omlx-model" }] }) }),
			);
			// Implicit discovery stays under the built-in lm-studio provider even when the base URL points to oMLX.
			expect(registry.getAll().some(m => m.provider === "lm-studio" && m.id === "omlx-model")).toBe(true);
		} finally {
			if (originalBaseUrl === undefined) delete Bun.env.LM_STUDIO_BASE_URL;
			else Bun.env.LM_STUDIO_BASE_URL = originalBaseUrl;
		}
	});

	test("refreshSelectedModelMetadata tracks the LM Studio JIT-load lifecycle", async () => {
		let loaded = false;
		const registry = await createRegistry(jitFetch(() => loaded));
		// Discovery while unloaded records the architectural ceiling.
		const discovered = registry.find("lm-studio", "big-model")!;
		expect(discovered.contextWindow).toBe(262144);
		// JIT load adopts the loaded window; unload falls back to the max instead of retaining it.
		for (const [state, window] of [
			[true, 81920],
			[false, 262144],
		] as const) {
			loaded = state;
			expect((await registry.refreshSelectedModelMetadata(discovered)).contextWindow).toBe(window);
			expect(registry.find("lm-studio", "big-model")?.contextWindow).toBe(window);
		}
	});

	test("first successful inference refreshes the live session context window", async () => {
		let loaded = false;
		const modelRegistry = await createRegistry(jitFetch(() => loaded));
		// Registered while unloaded, then JIT-loaded on the first request.
		loaded = true;
		// The mock fires onResponse (via responseHeaders) with a 200, like a real provider after the JIT load.
		const mockModel = createMockModel({
			provider: "lm-studio",
			id: "big-model",
			baseUrl: "http://127.0.0.1:1234/v1",
			contextWindow: 262144,
			responses: [{ content: ["ok"], responseHeaders: {} }],
		});
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: mockModel, systemPrompt: ["Test"], tools: [] },
				streamFn: mockModel.stream,
			}),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});
		try {
			expect(session.model?.contextWindow).toBe(262144);
			await session.prompt("hi");
			await session.waitForIdle();
			expect(session.model?.contextWindow).toBe(81920);
		} finally {
			await session.dispose();
		}
	});
});

/**
 * lm-studio's optional-key login stores the `empty-fallback` placeholder (`lm-studio-local`) when the user
 * just presses Enter. That placeholder must never count as a real credential, while a real key must reach
 * the wire. Runs real AuthStorage + ModelRegistry against an in-process Bun.serve emulating LM Studio.
 */
describe("empty-fallback login placeholder vs. wire auth", () => {
	const LM_KEY = "sk-lm-test-key";
	const VLLM_DEFAULT_MODELS_URL = "http://127.0.0.1:8000/v1/models";
	const VLLM_CUSTOM_URL = "http://gpu-box.internal:8001/v1";
	const VLLM_KEY = "vllm-secret";
	/** Authorization of every /models request that reached the emulated server. */
	const wire: Array<string | undefined> = [];
	/** Authorization headers seen by the synthetic built-in vllm probe. */
	const vllmProbeAuth: Array<string | undefined> = [];
	/** Every /models request sent to the custom vLLM endpoint, with its Authorization header. */
	const vllmCustomProbes: Array<{ url: string; auth: string | undefined }> = [];
	let authRequired = true;

	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req) {
			const { pathname } = new URL(req.url);
			const auth = req.headers.get("authorization") ?? undefined;
			const body =
				pathname === "/v1/models"
					? { data: [{ id: "qwen3-8b", object: "model", owned_by: "local" }] }
					: pathname === "/api/v0/models"
						? {
								data: [
									{
										id: "qwen3-8b",
										type: "llm",
										capabilities: [],
										state: "not-loaded",
										max_context_length: 32768,
									},
								],
							}
						: undefined;
			if (!body) return new Response(null, { status: 404 });
			wire.push(auth);
			return !authRequired || auth === `Bearer ${LM_KEY}`
				? Response.json(body)
				: Response.json({ error: { message: "Unauthorized" } }, { status: 401 });
		},
	});
	const serverOrigin = `http://127.0.0.1:${server.port}`;

	/** Routes the emulated LM Studio to the real server and answers everything else locally, so the suite is hermetic. */
	const hermeticFetch: FetchImpl = (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url.startsWith(`${serverOrigin}/`)) return fetch(url, init);
		if (url === VLLM_DEFAULT_MODELS_URL) {
			vllmProbeAuth.push(new Headers(init?.headers).get("Authorization") ?? undefined);
			return Promise.resolve(Response.json({ data: [{ id: "qwen3-8b", max_model_len: 32768 }] }));
		}
		if (url === `${VLLM_CUSTOM_URL}/models`) {
			vllmCustomProbes.push({ url, auth: new Headers(init?.headers).get("Authorization") ?? undefined });
			return Promise.resolve(Response.json({ data: [{ id: "gpt-oss-20b", max_model_len: 32768 }] }));
		}
		return Promise.resolve(new Response(null, { status: 404 }));
	};

	const MANAGED_ENV_KEYS = [
		"LM_STUDIO_BASE_URL",
		"LM_STUDIO_API_KEY",
		"OLLAMA_BASE_URL",
		"OLLAMA_HOST",
		"OLLAMA_API_KEY",
		"LLAMA_CPP_BASE_URL",
		"LLAMA_CPP_API_KEY",
		"VLLM_BASE_URL",
		"VLLM_API_KEY",
	] as const;
	const savedEnv = new Map<string, string | undefined>();

	beforeEach(() => {
		for (const key of MANAGED_ENV_KEYS) savedEnv.set(key, Bun.env[key]);
		Bun.env.LM_STUDIO_BASE_URL = `${serverOrigin}/v1`;
		// Sibling implicit providers probe a dead port so they fail fast and never touch a real local service.
		Bun.env.OLLAMA_BASE_URL = "http://127.0.0.1:1";
		Bun.env.LLAMA_CPP_BASE_URL = "http://127.0.0.1:1";
		for (const key of ["LM_STUDIO_API_KEY", "OLLAMA_API_KEY", "LLAMA_CPP_API_KEY", "VLLM_API_KEY"] as const) {
			delete Bun.env[key];
		}
	});

	afterEach(() => {
		for (const [key, value] of savedEnv) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
	});

	afterAll(() => {
		server.stop(true);
	});

	let tempDir = "";
	const storages: AuthStorage[] = [];

	beforeEach(() => {
		wire.length = 0;
		vllmProbeAuth.length = 0;
		vllmCustomProbes.length = 0;
		authRequired = true;
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-lm-studio-placeholder-"));
	});

	afterEach(() => {
		for (const storage of storages.splice(0)) storage.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	/** Boots storage (logging in to `provider` with `key` when given) and a hermetic registry over it. */
	async function boot(name: string, login?: { provider: string; key: string; endpoint?: string }) {
		const storage = await AuthStorage.create(path.join(tempDir, `${name}.db`));
		storages.push(storage);
		// A login with an endpoint answers the endpoint prompt first, then the key prompt.
		const answers = login?.endpoint === undefined ? [login?.key] : [login.endpoint, login.key];
		if (login)
			await storage.oauth.login(login.provider, { onAuth: () => {}, onPrompt: async () => answers.shift() ?? "" });
		const registry = new ModelRegistry(storage, path.join(tempDir, "models.yml"), {
			cacheDbPath: path.join(tempDir, "models.db"),
			fetch: hermeticFetch,
		});
		return { storage, registry };
	}

	/**
	 * Refresh only lm-studio discovery: a full `refresh("online")` rebuilds every built-in catalog synchronously
	 * on this event loop, which on a loaded runner pushed the discovery timeout ahead of the asserted 401.
	 */
	const refreshLmStudio = (registry: ModelRegistry) => registry.refreshDiscoverableProviders(["lm-studio"], "online");
	const lmModels = (registry: ModelRegistry) =>
		registry.getAvailable().flatMap(model => (model.provider === "lm-studio" ? [model.id] : []));

	test("a real login key is attached as a Bearer token to every lm-studio discovery request", async () => {
		// Failure mode: discovery leaves without Authorization and the list silently empties while the UI shows signed in.
		const { registry } = await boot("realkey", { provider: "lm-studio", key: LM_KEY });
		await refreshLmStudio(registry);
		expect(wire.length).toBeGreaterThan(0);
		for (const auth of wire) expect(auth).toBe(`Bearer ${LM_KEY}`);
		expect(lmModels(registry)).toContain("qwen3-8b");
		expect(registry.getProviderDiscoveryState("lm-studio")?.status).toBe("ok");
	}, 30_000);

	test("an empty-paste placeholder never presents lm-studio as authenticated while discovery 401s surface as an auth error", async () => {
		const { storage, registry } = await boot("placeholder", { provider: "lm-studio", key: "" });
		// The placeholder stays stored (so /logout can remove it); only the derived auth status must not claim it.
		expect(await storage.keys.peek("lm-studio")).toBe("lm-studio-local");
		expect(storage.keys.source("lm-studio")).toBeUndefined();
		expect(storage.keys.describe("lm-studio")).toBeUndefined();
		await refreshLmStudio(registry);
		// Bare requests to an auth-required server must surface as an auth state, not a silent empty list.
		expect(registry.getProviderDiscoveryState("lm-studio")?.status).toBe("unauthenticated");
		expect(lmModels(registry)).toEqual([]);
	}, 30_000);

	test("keyless lm-studio keeps discovering without an Authorization header, with and without a stored placeholder", async () => {
		// Failure mode (overcorrection): a fake bearer, a skipped probe, or a hidden provider breaks keyless setups.
		authRequired = false;
		for (const login of [undefined, { provider: "lm-studio", key: "" }]) {
			wire.length = 0;
			const { registry } = await boot(login ? "keyless-placeholder" : "keyless-fresh", login);
			await refreshLmStudio(registry);
			expect(wire.length).toBeGreaterThan(0);
			for (const auth of wire) expect(auth).toBeUndefined();
			expect(lmModels(registry)).toContain("qwen3-8b");
		}
	}, 30_000);

	test("a placeholder-only vllm login keeps discovered models requestable without bearer auth", async () => {
		// vllm shares the empty-fallback pattern without an implicit keyless mark; request credential
		// resolution once dropped the placeholder, so AgentSession rejected the prompt before any request.
		const { storage, registry } = await boot("vllm-placeholder", { provider: "vllm", key: "" });
		expect(await storage.keys.peek("vllm")).toBe(JSON.stringify({ token: "vllm-local" }));
		await registry.refresh("online");
		expect(vllmProbeAuth.length).toBeGreaterThan(0);
		for (const auth of vllmProbeAuth) expect(auth).toBeUndefined();
		const model = registry.find("vllm", "qwen3-8b")!;
		expect(await registry.getApiKey(model)).toBe(kNoAuth);
		// Explicit selection (`--model`, /model, setModel) gates on these.
		expect(registry.hasConfiguredAuth(model)).toBe(true);
		expect(registry.hasConcreteAuth("vllm")).toBe(true);
		expect(registry.getAvailable().some(entry => entry.provider === "vllm" && entry.id === "qwen3-8b")).toBe(true);
	}, 30_000);

	test("a vllm login with a custom endpoint probes that endpoint's /models with the entered key", async () => {
		// Failure mode: discovery ignores the stored endpoint and probes the default local server instead.
		const { registry } = await boot("vllm-custom", { provider: "vllm", key: VLLM_KEY, endpoint: VLLM_CUSTOM_URL });
		await registry.refreshDiscoverableProviders(["vllm"], "online");
		expect(vllmCustomProbes.map(probe => probe.url)).toEqual([`${VLLM_CUSTOM_URL}/models`]);
		expect(vllmCustomProbes[0]?.auth).toBe(`Bearer ${VLLM_KEY}`);
		expect(vllmProbeAuth).toEqual([]);
		expect(registry.find("vllm", "gpt-oss-20b")?.baseUrl).toBe(VLLM_CUSTOM_URL);
	}, 30_000);

	test("a bare vllm-local credential discovers without bearer auth", async () => {
		// Pre-envelope rows store the bare marker; discovery must drop it, never send Bearer vllm-local.
		const storage = await AuthStorage.create(path.join(tempDir, "vllm-bare.db"));
		storages.push(storage);
		// Sqlite replacement: a re-login's set overwrites the prior row, leaving only the bare marker.
		await storage.credentials.set("vllm", {
			type: "api_key",
			key: JSON.stringify({ token: "stale-secret", baseUrl: VLLM_CUSTOM_URL }),
		});
		await storage.credentials.set("vllm", { type: "api_key", key: "vllm-local" });
		expect(await storage.keys.peek("vllm")).toBe("vllm-local");
		const registry = new ModelRegistry(storage, path.join(tempDir, "models.yml"), {
			cacheDbPath: path.join(tempDir, "models.db"),
			fetch: hermeticFetch,
		});
		await registry.refreshDiscoverableProviders(["vllm"], "online");
		expect(vllmProbeAuth.length).toBeGreaterThan(0);
		for (const auth of vllmProbeAuth) expect(auth).not.toBe("Bearer vllm-local");
		for (const auth of vllmProbeAuth) expect(auth).toBeUndefined();
		const model = registry.find("vllm", "qwen3-8b")!;
		expect(await registry.getApiKey(model)).toBe(kNoAuth);
	}, 30_000);

	test("a vllm login with a custom endpoint and an empty key probes that endpoint without bearer auth", async () => {
		// Failure mode: the empty-key placeholder is sent as a bearer, or request setup falls back to the default endpoint.
		const { registry } = await boot("vllm-custom-keyless", { provider: "vllm", key: "", endpoint: VLLM_CUSTOM_URL });
		await registry.refreshDiscoverableProviders(["vllm"], "online");
		expect(vllmCustomProbes.map(probe => probe.url)).toEqual([`${VLLM_CUSTOM_URL}/models`]);
		expect(vllmCustomProbes[0]?.auth).toBeUndefined();
		expect(vllmProbeAuth).toEqual([]);
		const model = registry.find("vllm", "gpt-oss-20b")!;
		expect(model.baseUrl).toBe(VLLM_CUSTOM_URL);
		expect(await registry.getApiKey(model)).toBe(kNoAuth);
	}, 30_000);
});
