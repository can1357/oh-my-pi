import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { withAuth } from "@oh-my-pi/pi-ai/auth-retry";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { invalidateAllCommandConfigs, resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import * as piUtils from "@oh-my-pi/pi-utils";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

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

	test("a credential refresh still re-runs a kept row's header command after its source is rebound", async () => {
		const headerFile = file("rebound-header.txt", "stale-dynamic");
		const registry = registryWith({});
		let offline = false;
		const config: ProviderConfigInput = {
			baseUrl: "https://dyn.example.com/v1",
			api: "openai-completions",
			apiKey: "literal-key",
			fetchDynamicModels: async () => {
				if (offline) throw new Error("endpoint down");
				return [dynModel({ "x-model-token": tokenCommand(headerFile) })];
			},
		};
		registry.registerProvider("dyn-proxy", config, "ext://dyn");
		await registry.refreshProvider("dyn-proxy", "online");
		const header = async () => {
			const model = registry.find("dyn-proxy", "dyn-model");
			return model && (await registry.resolveModelHeaders(model))?.["x-model-token"];
		};
		expect(await header()).toBe("stale-dynamic");

		await registry.replaceSourceRegistrations(["ext://dyn"], [{ name: "dyn-proxy", config, sourceId: "ext://dyn" }]);
		fs.writeFileSync(headerFile, "fresh-dynamic");
		offline = true;
		await registry.refreshProvider("dyn-proxy", "online", { refreshCommandCredentials: true });
		expect(await header()).toBe("fresh-dynamic");
	});
});
