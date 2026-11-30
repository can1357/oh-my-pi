import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { completeSimple, type OneshotRetryInfo, retryTransientCompletion, streamSimple } from "@oh-my-pi/pi-ai";
import { resolveApiKeyOnce, resolvedApiKeyBearer, withAuth } from "@oh-my-pi/pi-ai/auth-retry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import * as awsCredentials from "@oh-my-pi/pi-ai/providers/aws-credentials";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { SessionAccountPoolScope } from "@oh-my-pi/pi-coding-agent/config/account-pools";
import { invalidateAllCommandConfigs, resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as piUtils from "@oh-my-pi/pi-utils";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function nodeScript(script: string): string {
	return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

function stdoutCommand(value: string): string {
	if (process.platform !== "win32") return `!printf %s ${shellQuote(value)}`;
	return `!${nodeScript(`process.stdout.write(${JSON.stringify(value)})`)}`;
}

/** Command printing the current trimmed contents of `tokenFile`; appends "1" to `counterFile` per run when given, fails on "FAIL". */
function tokenCommand(tokenFile: string, counterFile?: string): string {
	if (process.platform !== "win32") {
		const count = counterFile ? `printf 1 >> ${shellQuote(counterFile)}; ` : "";
		return `!IFS= read -r token < ${shellQuote(tokenFile)}; ${count}[ "$token" = FAIL ] && exit 1; printf %s "$token"`;
	}
	const count = counterFile ? `fs.appendFileSync(${JSON.stringify(counterFile)}, "1");` : "";
	return `!${nodeScript(`const fs=require("node:fs");${count}const token=fs.readFileSync(${JSON.stringify(tokenFile)}, "utf8").trim();if(token==="FAIL")process.exit(1);process.stdout.write(token);`)}`;
}

/** Command that exits non-zero while carrying a credential-shaped argument. */
function failingCommandWithSecret(secret: string): string {
	if (process.platform !== "win32") return `!false --token=${secret}`;
	return `!${JSON.stringify(process.execPath)} -e "process.exit(1)" --token=${secret}`;
}

/** Command that prints `value` after a one-second delay. */
function slowStdoutCommand(value: string): string {
	if (process.platform !== "win32") return `!sleep 1; printf %s ${shellQuote(value)}`;
	return `!${nodeScript(`setTimeout(() => process.stdout.write(${JSON.stringify(value)}), 1000)`)}`;
}

const sse = (chunk: object | string) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`;

/** Fetch recording credential headers; 401s until both bearer and tenant header are refreshed, then streams "ok". */
function refreshGateFetch(seen: Array<{ auth?: string; tenant?: string }>): FetchImpl {
	return async (_url, init) => {
		const headers = (init?.headers ?? {}) as Record<string, string>;
		const auth = headers.Authorization;
		const tenant = headers["x-tenant-token"];
		seen.push({ auth, tenant });
		if (auth !== "Bearer fresh-bearer" || tenant !== "fresh-tenant") {
			return Response.json({ error: { message: "invalid api key", type: "authentication_error" } }, { status: 401 });
		}
		const choice = (delta: object, finish_reason: string | null) => ({
			id: "cmpl",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta, finish_reason }],
		});
		return new Response(
			sse(choice({ role: "assistant", content: "ok" }, null)) + sse(choice({}, "stop")) + sse("[DONE]"),
			{ status: 200, headers: { "Content-Type": "text/event-stream" } },
		);
	};
}

const dynModel = (headers: Record<string, string>) => ({
	id: "dyn-model",
	name: "Dyn",
	reasoning: false,
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 4096,
	maxTokens: 1024,
	headers,
});

describe("ModelRegistry command-resolved models.yml values", () => {
	test("does not run a command-backed value outside an enterable project", async () => {
		const enterable = spyOn(piUtils, "directoryIsEnterable").mockResolvedValue(false);
		try {
			expect(await resolveConfigValue("!printf %s home-secret")).toBeUndefined();
		} finally {
			enterable.mockRestore();
		}
	});

	let tempDir = "";
	let authStorage: AuthStorage;
	let modelsPath = "";

	beforeEach(async () => {
		tempDir = path.join(os.tmpdir(), `pi-test-model-command-values-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsPath = path.join(tempDir, "models.json");
		authStorage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		authStorage.close();
		if (!tempDir || !fs.existsSync(tempDir)) return;
		try {
			removeSyncWithRetries(tempDir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
		}
	});

	/** Writes `content` to a temp file and returns its path. */
	const file = (name: string, content = "") => {
		const p = path.join(tempDir, name);
		fs.writeFileSync(p, content);
		return p;
	};
	const runs = (counterFile: string) => fs.readFileSync(counterFile, "utf8");

	function registryWith(providers: Record<string, object>): ModelRegistry {
		fs.writeFileSync(modelsPath, JSON.stringify({ providers }));
		return new ModelRegistry(authStorage, modelsPath);
	}

	/** Registry with a `custom-proxy/custom-model` openai-completions provider, plus `extra` provider fields. */
	function proxy(extra: object): { registry: ModelRegistry; model: Model } {
		const registry = registryWith({
			"custom-proxy": {
				baseUrl: "https://custom-proxy.example.com/v1",
				api: "openai-completions",
				models: [{ id: "custom-model", name: "Custom Model" }],
				...extra,
			},
		});
		const model = registry.find("custom-proxy", "custom-model");
		if (!model) throw new Error("Expected custom model");
		return { registry, model };
	}

	/** Tracked command-backed apiKey proxy; returns the token and counter files too. */
	function trackedProxy(initial: string, extra: object = {}) {
		const tokenFile = file("token.txt", initial);
		const counterFile = file("counter.txt");
		return { tokenFile, counterFile, ...proxy({ apiKey: tokenCommand(tokenFile, counterFile), ...extra }) };
	}

	/** Caches stale bearer+tenant, rotates both out of band, and asserts one live stream retries with fresh values. */
	async function expect401RefreshesHeaders(
		registry: ModelRegistry,
		model: Model,
		bearerFile: string,
		tenantFile: string,
	) {
		expect((await registry.resolveModelHeaders(model))?.["x-tenant-token"]).toBe("stale-tenant");
		expect(await registry.getApiKey(model)).toBe("stale-bearer");
		fs.writeFileSync(bearerFile, "fresh-bearer");
		fs.writeFileSync(tenantFile, "fresh-tenant");

		const seen: Array<{ auth?: string; tenant?: string }> = [];
		const handle = streamSimple(
			model,
			{ systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{ apiKey: registry.resolver(model), fetch: refreshGateFetch(seen), maxTokens: 16 },
		);
		for await (const _event of handle) {
			// drain
		}
		expect((await handle.result()).stopReason).not.toBe("error");
		expect(seen).toEqual([
			{ auth: "Bearer stale-bearer", tenant: "stale-tenant" },
			{ auth: "Bearer fresh-bearer", tenant: "fresh-tenant" },
		]);
	}

	test("provider apiKey and headers resolve from command stdout", async () => {
		const registry = registryWith({
			anthropic: {
				baseUrl: "https://anthropic-proxy.example.com/v1",
				apiKey: stdoutCommand("cmd-api-key"),
				authHeader: true,
				headers: { "X-Api-Key": stdoutCommand("cmd-header") },
			},
		});
		expect(registry.hasCommandBackedApiKey("anthropic")).toBe(true);
		expect(registry.hasCommandBackedApiKey("openai")).toBe(false);
		const models = registry.getAll().filter(model => model.provider === "anthropic");

		expect(models.length).toBeGreaterThan(1);
		for (const model of models) {
			const headers = await registry.resolveModelHeaders(model);
			expect(headers?.Authorization).toBe("Bearer cmd-api-key");
			expect(headers?.["X-Api-Key"]).toBe("cmd-header");
		}
		expect(await registry.getApiKey(models[0])).toBe("cmd-api-key");
	});

	test("modelOverrides headers resolve from command stdout", async () => {
		const { registry, model } = proxy({
			apiKey: stdoutCommand("cmd-api-key"),
			authHeader: true,
			modelOverrides: { "custom-model": { headers: { "X-Model-Key": stdoutCommand("cmd-model-header") } } },
		});
		const headers = await registry.resolveModelHeaders(model);
		expect(headers?.["X-Model-Key"]).toBe("cmd-model-header");
		expect(headers?.Authorization).toBe("Bearer cmd-api-key");
	});

	test("runtime API keys win without executing configured credential commands", async () => {
		authStorage.keys.setRuntime("custom-proxy", "runtime-key");
		const { registry, model, counterFile } = trackedProxy("configured-key");

		expect(await registry.getApiKey(model)).toBe("runtime-key");
		expect(await registry.getApiKeyForProvider("custom-proxy")).toBe("runtime-key");
		expect(runs(counterFile)).toBe("");
	});

	test("401 reruns a command-backed API key and updates live auth headers", async () => {
		const { registry, model, tokenFile, counterFile } = trackedProxy("stale-key", { authHeader: true });
		expect(await registry.getApiKey(model)).toBe("stale-key");
		fs.writeFileSync(tokenFile, "fresh-key");

		const attemptedKeys: string[] = [];
		const result = await withAuth(registry.resolver(model), async key => {
			attemptedKeys.push(key);
			if (key === "stale-key") throw Object.assign(new Error("401 authentication_error"), { status: 401 });
			if (key === "fresh-key") return "ok";
			throw new Error(`Unexpected API key: ${key}`);
		});

		expect(result).toBe("ok");
		expect(attemptedKeys).toEqual(["stale-key", "fresh-key"]);
		expect(runs(counterFile)).toBe("11");
		expect((await registry.resolveModelHeaders(model))?.Authorization).toBe("Bearer fresh-key");
	});

	test("failed 401 refresh discards the rejected command-backed key", async () => {
		const { registry, model, tokenFile, counterFile } = trackedProxy("stale-key", { authHeader: true });
		expect(await registry.getApiKey(model)).toBe("stale-key");
		fs.writeFileSync(tokenFile, "FAIL");

		const refreshed = await registry.resolver(model)({
			lastChance: false,
			error: Object.assign(new Error("401 authentication_error"), { status: 401 }),
			previousKey: "stale-key",
		});

		expect(refreshed).toBeUndefined();
		expect(runs(counterFile)).toBe("11");
		expect(await registry.getApiKey(model)).toBeUndefined();
		expect((await registry.resolveModelHeaders(model))?.Authorization).toBeUndefined();
	});

	test.each([
		["provider", (tenant: string) => ({ headers: { "x-tenant-token": tenant } })],
		[
			"custom model",
			(tenant: string) => ({
				models: [{ id: "custom-model", name: "Custom Model", headers: { "x-tenant-token": tenant } }],
			}),
		],
		[
			"modelOverrides",
			(tenant: string) => ({ modelOverrides: { "custom-model": { headers: { "x-tenant-token": tenant } } } }),
		],
	])("401 refreshes a command-backed %s header and retries with the fresh value", async (_label, headerConfig) => {
		const bearerFile = file("bearer.txt", "stale-bearer");
		const tenantFile = file("tenant.txt", "stale-tenant");
		const { registry, model } = proxy({
			apiKey: tokenCommand(bearerFile),
			...headerConfig(tokenCommand(tenantFile)),
		});
		await expect401RefreshesHeaders(registry, model, bearerFile, tenantFile);
	});

	test("401 refreshes a fetchDynamicModels command-backed header", async () => {
		const bearerFile = file("bearer.txt", "stale-bearer");
		const tenantFile = file("tenant.txt", "stale-tenant");
		const registry = registryWith({});
		registry.registerProvider("dyn-proxy", {
			baseUrl: "https://dyn.example.com/v1",
			api: "openai-completions",
			apiKey: tokenCommand(bearerFile),
			authHeader: true,
			fetchDynamicModels: async () => [dynModel({ "x-tenant-token": tokenCommand(tenantFile) })],
		});
		await registry.refreshProvider("dyn-proxy", "online");
		const model = registry.find("dyn-proxy", "dyn-model");
		if (!model) throw new Error("Expected dynamic model");
		await expect401RefreshesHeaders(registry, model, bearerFile, tenantFile);
	});

	test("resolveConfigValue runs a command once for concurrent callers and re-runs only after invalidation", async () => {
		const counterFile = file("counter.txt");
		const tokenFile = file("token.txt", "initial");
		const config = tokenCommand(tokenFile, counterFile);

		expect(await Promise.all([1, 2, 3].map(() => resolveConfigValue(config)))).toEqual([
			"initial",
			"initial",
			"initial",
		]);
		fs.writeFileSync(tokenFile, "rotated");
		expect(await resolveConfigValue(config)).toBe("initial");
		expect(runs(counterFile)).toBe("1");

		invalidateAllCommandConfigs();
		expect(await resolveConfigValue(config)).toBe("rotated");
	});

	test("refresh('online') re-runs a command-backed API key only when credentials refresh is requested", async () => {
		const { registry, model, tokenFile, counterFile } = trackedProxy("stale-key", { authHeader: true });
		expect(await registry.getApiKey(model)).toBe("stale-key");
		expect(runs(counterFile)).toBe("1");

		fs.writeFileSync(tokenFile, "fresh-key");
		// Background / policy reloads and passive online discovery must not spawn credential helpers.
		await registry.refresh("online-if-uncached");
		await registry.refresh("offline");
		await registry.refresh("online");
		expect(await registry.getApiKey(model)).toBe("stale-key");
		expect(runs(counterFile)).toBe("1");

		// User-facing recovery: `omp models refresh`, TUI F5.
		await registry.refresh("online", { refreshCommandCredentials: true });
		expect(await registry.getApiKey(model)).toBe("fresh-key");
		expect(runs(counterFile)).toBe("11");
		const refreshed = registry.find("custom-proxy", "custom-model");
		expect(refreshed && (await registry.resolveModelHeaders(refreshed))?.Authorization).toBe("Bearer fresh-key");
	});

	test("failed commands back off until refresh('online') retries them", async () => {
		const { registry, model, tokenFile, counterFile } = trackedProxy("FAIL", { authHeader: true });
		// Catalog construction records the command without executing it.
		expect(runs(counterFile)).toBe("");
		expect(await registry.getApiKey(model)).toBeUndefined();

		// Helper is healthy again, but the failure backoff blocks getApiKey until online refresh clears it.
		fs.writeFileSync(tokenFile, "recovered-key");
		expect(await registry.getApiKey(model)).toBeUndefined();
		expect(runs(counterFile)).toBe("1");

		await registry.refresh("online", { refreshCommandCredentials: true });
		expect(await registry.getApiKey(model)).toBe("recovered-key");
		expect(runs(counterFile)).toBe("11");
	});

	test("a failing apiKey command fails a turn's request as retryable without naming the command", async () => {
		const secret = "sk-synthetic-command-secret";
		const { registry, model } = proxy({ apiKey: failingCommandWithSecret(secret) });

		const context: Context = { systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		const error = await streamSimple(model, context, { apiKey: registry.turnResolver(model) })
			.result()
			.then(
				() => undefined,
				(failure: unknown) => failure,
			);

		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(AIError.MissingApiKeyError);
		expect(AIError.retriable(AIError.classify(error))).toBe(true);
		const message = (error as Error).message;
		expect(message).toContain("custom-proxy");
		expect(message).not.toContain(secret);
		expect(message).not.toContain("--token");
	});

	test("a oneshot completion whose apiKey command failed fails fast instead of waiting out the failure backoff", async () => {
		const { registry, model } = proxy({ apiKey: "!false" });

		// Title, commit-message, memory and auto-repair oneshots resolve keys through
		// `registry.resolver()`; a retry here would sleep out the 30 s backoff.
		const retries: OneshotRetryInfo[] = [];
		const stopRetrying = new AbortController();
		const context: Context = { systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		const outcome = await retryTransientCompletion(
			() => completeSimple(model, context, { apiKey: registry.resolver(model) }),
			{
				signal: stopRetrying.signal,
				onRetry: info => {
					retries.push(info);
					stopRetrying.abort();
				},
			},
		).then(
			message => message.errorMessage,
			(failure: unknown) => (failure instanceof Error ? failure.message : String(failure)),
		);

		expect(retries).toEqual([]);
		expect(outcome).toContain("No API key");
	});

	test("a provider with no apiKey configured still fails with the non-retryable missing-key error", async () => {
		const envKey = spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic model");

		const context: Context = { systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		const error = await streamSimple(model, context, { apiKey: registry.resolver(model) })
			.result()
			.then(
				() => undefined,
				(failure: unknown) => failure,
			)
			.finally(() => envKey.mockRestore());

		expect(error).toBeInstanceOf(AIError.MissingApiKeyError);
		expect(AIError.retriable(AIError.classify(error))).toBe(false);
	});

	/**
	 * Prompt a real AgentSession whose provider key is a helper that fails on its
	 * first run; with `manualRetry`, `/retry` the failed turn once it settles. With
	 * `fallback`, the model's `retry.fallbackChains` entry is a provider that needs no
	 * key (`serves`) or one with no credential at all (`cannot`).
	 */
	async function runCommandKeyedTurn(
		maxRetries: number,
		helperRecovers: boolean,
		manualRetry = false,
		provider = "custom-proxy",
		fallback: "none" | "serves" | "cannot" = "none",
	) {
		const tokenFile = file("token.txt", "FAIL");
		const counterFile = file("counter.txt");
		// The `cannot` fallback is a bundled provider with no stored login and no environment key.
		if (fallback === "cannot") spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		const registry = registryWith({
			[provider]: {
				baseUrl: "https://custom-proxy.example.com/v1",
				api: "openai-completions",
				apiKey: tokenCommand(tokenFile, counterFile),
				models: [{ id: "custom-model", name: "Custom Model" }],
			},
			...(fallback === "serves"
				? {
						"fallback-proxy": {
							baseUrl: "https://fallback-proxy.example.com/v1",
							api: "openai-completions",
							auth: "none",
							models: [{ id: "fallback-model", name: "Fallback Model" }],
						},
					}
				: {}),
		});
		const model = registry.find(provider, "custom-model");
		if (!model) throw new Error("Expected custom model");

		const mock = createMockModel({ responses: [{ content: ["answered with the command key"], stopReason: "stop" }] });
		const sentKeys: Array<string | undefined> = [];
		const sentProviders: string[] = [];
		const agent = new Agent({
			getApiKey: requestModel => registry.turnResolver(requestModel, agent.sessionId),
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (requestModel, streamContext, options) => {
				const seeded =
					typeof options?.apiKey === "function"
						? options.apiKey({ lastChance: false, error: undefined })
						: options?.apiKey;
				if (seeded instanceof Promise) throw new Error("Expected the agent loop to seed its resolved key");
				sentKeys.push(resolvedApiKeyBearer(seeded));
				sentProviders.push(requestModel.provider);
				return mock.stream(requestModel, streamContext, options);
			},
		});
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": true,
				"retry.maxRetries": maxRetries,
				"retry.baseDelayMs": 500,
				"retry.modelFallback": fallback !== "none",
				...(fallback === "none"
					? {}
					: {
							"retry.fallbackChains": {
								default: [
									fallback === "serves" ? "fallback-proxy/fallback-model" : "anthropic/claude-sonnet-4-5",
								],
							},
						}),
				"features.unexpectedStopDetection": "none",
			}),
			modelRegistry: registry,
		});
		// Backoff sleeps advance a virtual clock instead of waiting; the wall
		// clock the command failure window reads follows that same clock.
		mockSchedulerWaitWithClock();
		const wallStart = Date.now();
		const monotonicStart = performance.now();
		vi.spyOn(Date, "now").mockImplementation(() => Math.floor(wallStart + performance.now() - monotonicStart));
		let retries = 0;
		const retryEnds: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") {
				retries += 1;
				// A recovering helper succeeds from here on; only its failure window delays the next run.
				if (helperRecovers) fs.writeFileSync(tokenFile, "recovered-key");
			}
			if (event.type === "auto_retry_end") retryEnds.push(event);
		});

		try {
			await session.prompt("Use the command-keyed provider.");
			await session.waitForIdle();
			const firstRun = { retries, helperRuns: runs(counterFile).length };
			if (manualRetry) {
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
			}
			const helperRuns = runs(counterFile).length;
			return {
				lastMessage: agent.state.messages.at(-1),
				sentKeys,
				sentProviders,
				retries,
				retryEnds,
				helperRuns,
				elapsedMs: Date.now() - wallStart,
				manualRetry: { retries: retries - firstRun.retries, helperRuns: helperRuns - firstRun.helperRuns },
			};
		} finally {
			await session.dispose();
			await sessionManager.close();
			vi.restoreAllMocks();
		}
	}

	test.each([1, 10])(
		"a turn whose apiKey command failed retries once the failure window passes and completes (maxRetries %d)",
		async maxRetries => {
			const run = await runCommandKeyedTurn(maxRetries, true);

			expect(run.lastMessage).toMatchObject({
				role: "assistant",
				stopReason: "stop",
				content: [{ type: "text", text: "answered with the command key" }],
			});
			expect(run.sentKeys).toEqual(["recovered-key"]);
			expect(run.retryEnds).toEqual([expect.objectContaining({ success: true })]);
			// The retry waited out the helper's failure window, then re-ran it.
			expect(run.helperRuns).toBe(2);
			expect(run.helperRuns).toBe(run.retries + 1);
			expect(run.elapsedMs).toBeGreaterThanOrEqual(30_000);
		},
	);

	test("a createAgentSession turn whose apiKey command failed retries and completes once the command recovers", async () => {
		const mockSource = "test/model-registry-command-values/create-agent-session";
		registerMockApi(mockSource);
		const { registry, tokenFile, counterFile } = trackedProxy("FAIL");
		const mock = createMockModel({
			provider: "custom-proxy",
			id: "mock-turn-model",
			responses: [{ content: ["answered with the command key"], stopReason: "stop" }],
		});
		// No `getApiKey`: the session's turns resolve keys through createAgentSession's default.
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			modelRegistry: registry,
			model: mock,
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": true,
				"retry.maxRetries": 10,
				"retry.baseDelayMs": 500,
				"retry.modelFallback": false,
				"features.unexpectedStopDetection": "none",
				"todo.enabled": false,
				"todo.reminders": false,
			}),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			toolNames: [],
		});
		mockSchedulerWaitWithClock();
		const wallStart = Date.now();
		const monotonicStart = performance.now();
		vi.spyOn(Date, "now").mockImplementation(() => Math.floor(wallStart + performance.now() - monotonicStart));
		const retryEnds: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") fs.writeFileSync(tokenFile, "recovered-key");
			if (event.type === "auto_retry_end") retryEnds.push(event);
		});

		try {
			await session.prompt("Use the command-keyed provider.");
			await session.waitForIdle();

			const last = session.agent.state.messages.at(-1);
			expect(last).toMatchObject({ role: "assistant", stopReason: "stop" });
			expect(mock.calls).toHaveLength(1);
			expect(retryEnds).toEqual([expect.objectContaining({ success: true })]);
			expect(runs(counterFile).length).toBeGreaterThanOrEqual(2);
		} finally {
			await session.dispose();
			vi.restoreAllMocks();
			unregisterCustomApis(mockSource);
		}
	});

	// A provider name can hold a space; the cap must still count its key-command failures.
	test.each(["custom-proxy", "custom proxy"])(
		"a turn whose apiKey command never produces a key stops after 3 command retries without a request (provider %p)",
		async provider => {
			// retry.maxRetries at its default of 10: the key-command cap ends the turn first.
			const run = await runCommandKeyedTurn(10, false, false, provider);

			expect(run.sentKeys).toEqual([]);
			expect(run.retries).toBe(3);
			// The prompt's key check plus one run per retry, each after the 30 s failure window.
			expect(run.helperRuns).toBe(4);
			expect(run.elapsedMs).toBeGreaterThanOrEqual(90_000);
			expect(run.retryEnds).toEqual([expect.objectContaining({ success: false })]);
			expect(run.lastMessage).toMatchObject({
				role: "assistant",
				stopReason: "error",
				errorMessage: expect.stringContaining(`The apiKey command for provider ${provider} produced no key`),
			});
		},
	);

	test("a turn whose apiKey command failed walks a fallback chain that can serve at once, without waiting out the backoff", async () => {
		// If this regresses, the turn holds on the failed command for its 30 s backoff although its fallback chain
		// has a model with a key, or it never reaches that model.
		const run = await runCommandKeyedTurn(10, false, false, "custom-proxy", "serves");

		expect(run.sentProviders).toEqual(["fallback-proxy"]);
		expect(run.helperRuns).toBe(1);
		expect(run.elapsedMs).toBeLessThan(30_000);
		expect(run.lastMessage).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	test("a turn whose apiKey command failed and whose fallback chain cannot serve waits out the backoff, up to the key-command cap", async () => {
		// If this regresses, a chain whose every entry lacks a key either ends the turn at once, or keeps it from
		// running the command again once its backoff has passed.
		const run = await runCommandKeyedTurn(10, false, false, "custom-proxy", "cannot");

		expect(run.sentKeys).toEqual([]);
		expect(run.retries).toBe(3);
		expect(run.helperRuns).toBe(4);
		expect(run.elapsedMs).toBeGreaterThanOrEqual(90_000);
		expect(run.lastMessage).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorMessage: expect.stringContaining("The apiKey command for provider custom-proxy produced no key"),
		});
	});

	test("/retry after a turn whose apiKey command used up retry.maxRetries gets a fresh key-command budget", async () => {
		const run = await runCommandKeyedTurn(2, false, true);

		expect(run.sentKeys).toEqual([]);
		// The retried turn gets its own 2 retries, and each runs the helper again.
		expect(run.manualRetry).toEqual({ retries: 2, helperRuns: 2 });
		expect(run.retryEnds).toEqual([
			expect.objectContaining({ success: false }),
			expect.objectContaining({ success: false }),
		]);
	});

	test("a provider that runs without a key still dispatches a turn keyless when its apiKey command fails", async () => {
		const counterFile = file("counter.txt");
		const registry = registryWith({
			"bedrock-mantle": { apiKey: tokenCommand(file("token.txt", "FAIL"), counterFile) },
		});
		const model = registry.getAll().find(candidate => candidate.provider === "bedrock-mantle");
		if (!model) throw new Error("Expected a bundled bedrock-mantle model");
		// Keyless bedrock-mantle signs with the AWS credential chain.
		const credentials = spyOn(awsCredentials, "resolveAwsCredentials").mockResolvedValue({
			accessKeyId: "AKIDSYNTHETIC",
			secretAccessKey: "synthetic-secret",
		});
		const requests: string[] = [];
		const captureFetch: FetchImpl = Object.assign(
			async (input: string | URL | Request) => {
				requests.push(String(input instanceof Request ? input.url : input));
				return new Response("captured", { status: 418 });
			},
			{ preconnect: fetch.preconnect },
		);

		const context: Context = { systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		await streamSimple(model, context, { apiKey: registry.turnResolver(model), fetch: captureFetch, maxTokens: 16 })
			.result()
			.catch(() => undefined)
			.finally(() => credentials.mockRestore());

		expect(runs(counterFile)).toBe("1");
		expect(requests.length).toBeGreaterThan(0);
	});

	test("an abort while withAuth resolves a slow apiKey command reports the abort, not a missing key", async () => {
		const { registry, model } = proxy({ apiKey: slowStdoutCommand("slow-key") });
		const controller = new AbortController();
		const reason = new Error("synthetic user abort");
		let attempts = 0;

		const pending = withAuth(
			registry.resolver(model),
			async () => {
				attempts += 1;
				return "sent";
			},
			{ signal: controller.signal },
		);
		controller.abort(reason);

		await expect(pending).rejects.toBe(reason);
		expect(attempts).toBe(0);
	});

	test("a registry restricted to OAuth account pools keeps the apiKey command turn retry and abort handling", async () => {
		const registry = new SessionAccountPoolScope(authStorage, { anthropic: [] }, "pooled-session").registry(
			registryWith({
				"failing-proxy": {
					baseUrl: "https://failing-proxy.example.com/v1",
					api: "openai-completions",
					apiKey: failingCommandWithSecret("sk-synthetic-command-secret"),
					models: [{ id: "custom-model", name: "Custom Model" }],
				},
				"slow-proxy": {
					baseUrl: "https://slow-proxy.example.com/v1",
					api: "openai-completions",
					apiKey: slowStdoutCommand("slow-key"),
					models: [{ id: "custom-model", name: "Custom Model" }],
				},
			}),
		);
		const failing = registry.find("failing-proxy", "custom-model");
		const slow = registry.find("slow-proxy", "custom-model");
		if (!failing || !slow) throw new Error("Expected custom models");

		await expect(resolveApiKeyOnce(registry.turnResolver(failing, "turn-session"))).rejects.toBeInstanceOf(
			AIError.CredentialUnavailableError,
		);

		const controller = new AbortController();
		const reason = new Error("synthetic user abort");
		let attempts = 0;
		const pending = withAuth(
			registry.resolver(slow),
			async () => {
				attempts += 1;
				return "sent";
			},
			{ signal: controller.signal },
		);
		controller.abort(reason);

		await expect(pending).rejects.toBe(reason);
		expect(attempts).toBe(0);
	});

	test("refreshProvider('online') invalidates only that provider's command cache, and only on request", async () => {
		const token = { a: file("token-a.txt", "a-stale"), b: file("token-b.txt", "b-stale") };
		const counter = { a: file("counter-a.txt"), b: file("counter-b.txt") };
		const provider = (id: "a" | "b") => ({
			baseUrl: `https://${id}.example.com/v1`,
			api: "openai-completions",
			apiKey: tokenCommand(token[id], counter[id]),
			models: [{ id: `model-${id}`, name: id }],
		});
		const registry = registryWith({ "proxy-a": provider("a"), "proxy-b": provider("b") });
		expect(await registry.getApiKeyForProvider("proxy-a")).toBe("a-stale");
		expect(await registry.getApiKeyForProvider("proxy-b")).toBe("b-stale");

		fs.writeFileSync(token.a, "a-fresh");
		fs.writeFileSync(token.b, "b-fresh");
		// Hover / auto-refresh: live catalog, same cached credential.
		await registry.refreshProvider("proxy-a", "online");
		expect(await registry.getApiKeyForProvider("proxy-a")).toBe("a-stale");
		expect(runs(counter.a)).toBe("1");

		await registry.refreshProvider("proxy-a", "online", { refreshCommandCredentials: true });
		expect(await registry.getApiKeyForProvider("proxy-a")).toBe("a-fresh");
		expect(await registry.getApiKeyForProvider("proxy-b")).toBe("b-stale");
		expect(runs(counter.a)).toBe("11");
		expect(runs(counter.b)).toBe("1");
	});

	test("refreshProvider('online') re-runs extension-registered command-backed headers", async () => {
		const providerFile = file("provider-header.txt", "stale-provider");
		const modelFile = file("model-header.txt", "stale-model");
		const providerCounter = file("provider-counter.txt");
		const modelCounter = file("model-counter.txt");
		const registry = registryWith({});
		registry.registerProvider("ext-proxy", {
			baseUrl: "https://ext.example.com/v1",
			api: "openai-completions",
			apiKey: "literal-key",
			headers: { "x-tenant-token": tokenCommand(providerFile, providerCounter) },
			models: [
				{ ...dynModel({ "x-model-token": tokenCommand(modelFile, modelCounter) }), id: "ext-model", name: "Ext" },
			],
		});
		const headers = async () => {
			const model = registry.find("ext-proxy", "ext-model");
			const resolved = model ? await registry.resolveModelHeaders(model) : undefined;
			return [resolved?.["x-tenant-token"], resolved?.["x-model-token"], runs(providerCounter), runs(modelCounter)];
		};

		expect(await headers()).toEqual(["stale-provider", "stale-model", "1", "1"]);
		fs.writeFileSync(providerFile, "fresh-provider");
		fs.writeFileSync(modelFile, "fresh-model");
		await registry.refreshProvider("ext-proxy", "online", { refreshCommandCredentials: true });
		expect(await headers()).toEqual(["fresh-provider", "fresh-model", "11", "11"]);
	});

	test("refreshProvider re-runs fetchDynamicModels header commands after explicit credential refresh", async () => {
		const headerFile = file("dynamic-header.txt", "stale-dynamic");
		const counterFile = file("dynamic-counter.txt");
		const registry = registryWith({});
		registry.registerProvider("dyn-proxy", {
			baseUrl: "https://dyn.example.com/v1",
			api: "openai-completions",
			apiKey: "literal-key",
			fetchDynamicModels: async () => [dynModel({ "x-model-token": tokenCommand(headerFile, counterFile) })],
		});
		const header = async () => {
			const model = registry.find("dyn-proxy", "dyn-model");
			return [model && (await registry.resolveModelHeaders(model))?.["x-model-token"], runs(counterFile)];
		};

		await registry.refreshProvider("dyn-proxy", "online");
		expect(await header()).toEqual(["stale-dynamic", "1"]);
		fs.writeFileSync(headerFile, "fresh-dynamic");
		await registry.refreshProvider("dyn-proxy", "online");
		expect(await header()).toEqual(["stale-dynamic", "1"]);
		await registry.refreshProvider("dyn-proxy", "online", { refreshCommandCredentials: true });
		expect(await header()).toEqual(["fresh-dynamic", "11"]);
	});
});
