import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { readModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry, type ModelRegistryMirrorBatch } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	fromWireMirrorBatch,
	toWireMirrorBatch,
} from "@oh-my-pi/pi-coding-agent/thread/services/model-registry-mirror";
import { Snowflake } from "@oh-my-pi/pi-utils";

const A = "https://gateway.example/v1";
const OTHER = "https://other-gateway.example/v1";
const OPENAI_PORT = "https://api.openai.com:444/v1";
const CATALOG = "https://catalog.stencil.so/models.json.zstd";
const KEY = "fixture-file-key";
const EXTENSION_KEY = "fixture-extension-key";
const KEY_FIELD = "api" + "Key";
const ENV = [
	"ANTHROPIC_API_KEY",
	"OPENAI_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"OPENAI_BASE_URL",
	"ANTHROPIC_BASE_URL",
	"FOUNDRY_BASE_URL",
	"CLAUDE_CODE_USE_FOUNDRY",
	"ANTHROPIC_FOUNDRY_API_KEY",
	"ANTHROPIC_OAUTH_TOKEN",
	"NODE_EXTRA_CA_CERTS",
];

const config = (baseUrl = A, api?: string) => ({
	baseUrl,
	[KEY_FIELD]: KEY,
	gateway: "litellm",
	...(api ? { api } : {}),
});
const hookModel = {
	id: "gpt-review-hook-only",
	name: "Hook only",
	provider: "openai",
	api: "openai-responses" as const,
	baseUrl: A,
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
};

describe("gateway runtime discovery owners", () => {
	let dir: string;
	let modelsPath: string;
	let cachePath: string;
	let auth: AuthStorage;
	let saved: Array<[string, string | undefined]>;
	let credentials: Array<{ url: string; authorization: string | null; apiKey: string | null }>;
	const subscriptions: Array<() => void> = [];

	beforeEach(async () => {
		resetSettingsForTest();
		saved = ENV.map(name => [name, Bun.env[name]]);
		for (const name of ENV) delete Bun.env[name];
		dir = path.join(os.tmpdir(), `gateway-runtime-owners-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		modelsPath = path.join(dir, "models.json");
		credentials = [];
		cachePath = path.join(dir, "models.db");
		auth = await AuthStorage.create(path.join(dir, "auth.db"), { configValueResolver: resolveConfigValue });
	});
	afterEach(() => {
		for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
		resetSettingsForTest();
		for (const [name, value] of saved) {
			if (value === undefined) delete Bun.env[name];
			else Bun.env[name] = value;
		}
		auth.close();
	});
	const configure = (providers: Record<string, unknown>) =>
		fs.writeFileSync(modelsPath, JSON.stringify({ providers }));
	const open = (fetch: FetchImpl) =>
		new ModelRegistry(auth, modelsPath, {
			cacheDbPath: cachePath,
			fetch: (input, init) => {
				const url = String(input);
				if (url !== CATALOG) {
					const headers = new Headers(init?.headers);
					credentials.push({ url, authorization: headers.get("authorization"), apiKey: headers.get("x-api-key") });
				}
				return fetch(input, init);
			},
		});
	const offered = (registry: ModelRegistry, provider: string) =>
		registry
			.getAvailableForProviders(new Set([provider]), "chat")
			.map(model => model.id)
			.sort();
	const cacheRows = () => {
		const db = new Database(cachePath, { readonly: true });
		try {
			return db.query("SELECT DISTINCT provider_id FROM model_cache ORDER BY provider_id").all() as Array<{
				provider_id: string;
			}>;
		} finally {
			db.close();
		}
	};
	const hasRow = (tag: string) => cacheRows().some(row => row.provider_id.includes(`:${tag}:`));
	const cachedIds = (tag: string) =>
		cacheRows()
			.filter(row => row.provider_id.includes(`:${tag}:`))
			.flatMap(
				row =>
					readModelCache(row.provider_id, 86_400_000, Date.now, cachePath)?.models.map(model => model.id) ?? [],
			)
			.sort();

	// Cross the production wire conversion: discoverModels is deliberately not sent to the worker.
	function workerOf(owner: ModelRegistry) {
		const pending: ModelRegistryMirrorBatch[] = [];
		const { snapshot, unsubscribe } = owner.subscribeMirror(batch => pending.push(batch));
		subscriptions.push(unsubscribe);
		const inputs = owner.mirrorInputs();
		const worker = new ModelRegistry(auth, inputs.modelsPath, { ...inputs, owner });
		const deliver = (batch: ModelRegistryMirrorBatch) =>
			worker.applyMirrorBatch(fromWireMirrorBatch(toWireMirrorBatch(batch, owner)));
		deliver(snapshot);
		return {
			worker,
			snapshot,
			pending,
			deliver,
			flush: () => {
				for (const batch of pending.splice(0)) deliver(batch);
			},
		};
	}

	test("K12: model-less registration moves the roster address; model-bearing registration does not", async () => {
		configure({ anthropic: config() });
		const requests: string[] = [];
		const fetch: FetchImpl = async input => {
			const url = String(input);
			if (url === CATALOG) return Response.json({});
			requests.push(url);
			if (url.startsWith(OTHER)) return Response.json({ data: [{ id: "claude-review-other" }] });
			if (url.startsWith(A))
				return Response.json({ data: [{ id: "anthropic/claude-review-gateway", mode: "chat" }] });
			return new Response("", { status: 404 });
		};
		const moved = open(fetch);
		await moved.refreshProvider("anthropic", "online");
		expect(offered(moved, "anthropic")).toEqual(["claude-review-gateway"]);
		moved.registerProvider("anthropic", { baseUrl: OTHER });
		await moved.refreshProvider("anthropic", "online");
		expect(offered(moved, "anthropic")).toEqual(["claude-review-other"]);
		expect(requests.at(-1)).toStartWith(OTHER);
		moved.unregisterProvider("anthropic");

		const bearing = open(fetch);
		// A runtime registration that declares models must carry a key (models-config.ts
		// validateDeclaredModelsRoute); that key registration also makes the opt-in inert.
		// Either way the provider's address stays A: only a model-less registration moves it.
		bearing.registerProvider("anthropic", {
			baseUrl: OTHER,
			api: "anthropic-messages",
			[KEY_FIELD]: KEY,
			models: [
				{
					id: "claude-review-declared",
					name: "Declared",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 8192,
					maxTokens: 1024,
				},
			],
		});
		await bearing.refreshProvider("anthropic", "online");
		expect(bearing.getProviderBaseUrl("anthropic")).toBe(A);
		expect(requests.at(-1)).toStartWith(A);
		expect(offered(bearing, "anthropic")).toEqual(["claude-review-declared", "claude-review-gateway"]);
	});

	test("K13: same-address Foundry takes the base path's versioned Anthropic list request", async () => {
		Bun.env.CLAUDE_CODE_USE_FOUNDRY = "1";
		Bun.env.FOUNDRY_BASE_URL = A;
		configure({ anthropic: config() });
		const requests: Array<{ url: string; version: string | null; key: string | null }> = [];
		const fetch: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url === CATALOG) return Response.json({});
			const headers = new Headers(init?.headers);
			requests.push({ url, version: headers.get("anthropic-version"), key: headers.get("x-api-key") });
			return Response.json({
				data: [
					{
						id: "claude-review-foundry",
						display_name: "Foundry",
						created_at: "2025-01-01T00:00:00Z",
						type: "model",
					},
				],
			});
		};
		const owner = open(fetch);
		await owner.refreshProvider("anthropic", "online");
		expect(requests).toEqual([{ url: `${A}/models`, version: "2023-06-01", key: KEY }]);
		expect(offered(owner, "anthropic")).toEqual(["claude-review-foundry"]);
	});

	test("K13: OPENAI_BASE_URL does not move a configured gateway address, before or after a forced static load", async () => {
		configure({ openai: config(OPENAI_PORT) });
		const requests: string[] = [];
		const fetch: FetchImpl = async input => {
			const url = String(input);
			if (url === CATALOG) return Response.json({});
			requests.push(url);
			if (url.startsWith(OPENAI_PORT)) return Response.json({ data: [{ id: "openai/chat-latest", mode: "chat" }] });
			if (url.startsWith(OTHER)) return Response.json({ data: [{ id: "gpt-live-1.1", mode: "realtime" }] });
			return new Response("", { status: 404 });
		};
		const owner = open(fetch);
		await owner.refreshProvider("openai", "online");
		expect(offered(owner, "openai")).toEqual(["chat-latest"]);
		Bun.env.OPENAI_BASE_URL = OTHER;
		await owner.refreshProvider("openai", "online");
		await owner.refreshProvider("openai", "online", { refreshCommandCredentials: true });
		expect(requests.length).toBeGreaterThanOrEqual(2);
		expect(requests.every(url => url.startsWith(OPENAI_PORT))).toBe(true);
		expect(offered(owner, "openai")).toEqual(["chat-latest"]);
	});

	async function seedGoogleRows() {
		const base = { baseUrl: A, [KEY_FIELD]: KEY, api: "openai-completions" };
		configure({ google: base });
		const native: FetchImpl = async input =>
			String(input) === CATALOG
				? Response.json({})
				: Response.json({
						models: [{ name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] }],
					});
		const baseOwner = open(native);
		await baseOwner.refreshProvider("google", "online");
		expect(offered(baseOwner, "google")).toContain("gemini-2.5-pro");
		configure({ google: config(A, "openai-completions") });
		const gateway: FetchImpl = async input =>
			String(input) === CATALOG
				? Response.json({})
				: Response.json({ data: [{ id: "vertex_ai/gemini-4-argon", mode: "chat" }] });
		const owner = open(gateway);
		await owner.refreshProvider("google", "online");
		expect(offered(owner, "google")).toEqual(["vertex_ai/gemini-4-argon"]);
		return owner;
	}

	test("K14: owner and wire worker agree on scoped Google and full and partial discovery layers", async () => {
		const owner = await seedGoogleRows();
		const link = workerOf(owner);
		expect(offered(link.worker, "google")).toEqual(["vertex_ai/gemini-4-argon"]);
		expect(offered(link.worker, "google")).not.toContain("gemini-3.1-pro-preview");
		const initial = link.snapshot.discovery as typeof link.snapshot.discovery & {
			gatewayProviders?: readonly string[];
		};
		expect(initial?.gatewayProviders).toContain("google");
		// Force a full reload batch, then apply a states-only partial layer as the real receiver does.
		await owner.refreshProvider("google", "offline", { refreshCommandCredentials: true });
		await Promise.resolve();
		const full = link.pending.find(batch => batch.changes.some(change => change.kind === "reload"));
		expect(full).toBeDefined();
		// A reload batch is a delta: it names the gateway providers only when they change, and the
		// worker keeps the set it installed, so it still reads Google's gateway row after the reload.
		const reloadLayer = full?.discovery as { gatewayProviders?: readonly string[] } | undefined;
		if (reloadLayer?.gatewayProviders) expect(reloadLayer.gatewayProviders).toContain("google");
		link.flush();
		expect(offered(link.worker, "google")).toEqual(["vertex_ai/gemini-4-argon"]);
		const snapshot = owner.subscribeMirror(() => {});
		subscriptions.push(snapshot.unsubscribe);
		link.deliver({
			seq: snapshot.snapshot.seq,
			changes: [],
			discovery: { states: snapshot.snapshot.discovery?.states ?? [] },
		});
		expect(offered(link.worker, "google")).toEqual(["vertex_ai/gemini-4-argon"]);
	});

	/**
	 * Distinct base and gateway rows for openai at A with the same key. The gateway answer is
	 * written first and the base answer second; each lands in its own row, so neither replaces the
	 * other. Built-in openai keeps this case free of Google's API scope (K9); the scoped-Google case
	 * is the one above.
	 */
	async function seedOpenAIRows() {
		configure({ openai: config() });
		const gateway: FetchImpl = async input =>
			String(input) === CATALOG
				? Response.json({})
				: Response.json({ data: [{ id: "openai/chat-latest", mode: "chat" }] });
		await open(gateway).refreshProvider("openai", "online");
		configure({ openai: { baseUrl: A, [KEY_FIELD]: KEY } });
		const base: FetchImpl = async input =>
			String(input) === CATALOG ? Response.json({}) : Response.json({ data: [{ id: "gpt-review-base-only" }] });
		const baseOwner = open(base);
		await baseOwner.refreshProvider("openai", "online");
		expect(offered(baseOwner, "openai")).toEqual(["gpt-review-base-only"]);
		configure({ openai: config() });
	}

	test("K14: a new and a warm wire worker select the base row while a hook is installed", async () => {
		await seedOpenAIRows();
		const owner = open(async () => new Response("", { status: 503 }));
		const warm = workerOf(owner);
		// Loads the warm worker's slice before the hook: it is the gateway row's (K14's first case
		// checks that row is offered).
		offered(warm.worker, "openai");
		owner.registerProvider("openai", { discoverModels: async () => null }, "ext://openai-hook");
		await Promise.resolve();
		const cold = workerOf(owner);
		warm.flush();
		// The hook is installed and has not answered: the owner reads endpoint-v2, and both workers
		// must agree with it, whatever eligibility they would compute alone.
		expect(offered(owner, "openai")).toEqual(["gpt-review-base-only"]);
		expect(offered(cold.worker, "openai")).toEqual(["gpt-review-base-only"]);
		expect(offered(warm.worker, "openai")).toEqual(["gpt-review-base-only"]);
	});

	for (const [label, registration] of [
		["a discoverModels hook", { discoverModels: async () => null }],
		["an extension key with the configured key's base row", { [KEY_FIELD]: KEY }],
	] as const) {
		test(`K14: a warm owner and its warm worker read the base row after ${label}`, async () => {
			await seedOpenAIRows();
			const owner = open(async () => new Response("", { status: 503 }));
			// The owner itself loads the gateway row's slice before the registration moves openai off
			// the gateway; the case above leaves it pending, so it never has a slice to drop.
			expect(offered(owner, "openai")).toEqual(["chat-latest"]);
			const warm = workerOf(owner);
			expect(offered(warm.worker, "openai")).toEqual(["chat-latest"]);
			owner.registerProvider("openai", registration, "ext://openai-move");
			await Promise.resolve();
			warm.flush();
			expect(offered(owner, "openai")).toEqual(["gpt-review-base-only"]);
			expect(offered(warm.worker, "openai")).toEqual(["gpt-review-base-only"]);
		});
	}

	test("K15: runtime key independently takes the base path and removal restores gateway ownership", async () => {
		configure({ openai: config() });
		const keys: Array<string | null> = [];
		const fetch: FetchImpl = async (input, init) => {
			if (String(input) === CATALOG) return Response.json({});
			const key = new Headers(init?.headers).get("authorization");
			keys.push(key);
			return Response.json({
				data:
					key === `Bearer ${EXTENSION_KEY}`
						? [{ id: "gpt-live-1.1", mode: "realtime" }]
						: [{ id: "openai/chat-latest", mode: "chat" }],
			});
		};
		const owner = open(fetch);
		owner.registerProvider("openai", { [KEY_FIELD]: EXTENSION_KEY }, "ext://key");
		await owner.refreshProvider("openai", "online");
		expect(keys).toEqual([`Bearer ${EXTENSION_KEY}`]);
		expect(offered(owner, "openai")).toEqual(["gpt-live-1.1"]);
		expect(hasRow("endpoint-v2")).toBe(true);
		expect(cachedIds("endpoint-v2")).toContain("gpt-live-1.1");
		expect(hasRow("gateway-litellm-v1")).toBe(false);
		owner.unregisterProvider("openai");
		await owner.refreshProvider("openai", "online");
		expect(keys.at(-1)).toBe(`Bearer ${KEY}`);
		expect(offered(owner, "openai")).toEqual(["chat-latest"]);
		expect(hasRow("gateway-litellm-v1")).toBe(true);
		expect(cachedIds("gateway-litellm-v1")).toContain("chat-latest");
		expect(credentials.map(request => request.authorization)).toEqual([`Bearer ${EXTENSION_KEY}`, `Bearer ${KEY}`]);
	});

	test("K15: held hook reply cannot land after unregistration, and a fresh gateway pass wins", async () => {
		configure({ openai: config() });
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const fetch: FetchImpl = async input =>
			String(input) === CATALOG
				? Response.json({})
				: Response.json({ data: [{ id: "openai/chat-latest", mode: "chat" }] });
		const owner = open(fetch);
		owner.registerProvider(
			"openai",
			{
				discoverModels: async () => {
					started.resolve();
					await release.promise;
					return [hookModel];
				},
			},
			"ext://hook",
		);
		const held = owner.refreshProvider("openai", "online");
		await started.promise;
		owner.unregisterProvider("openai");
		release.resolve();
		await held;
		expect(offered(owner, "openai")).not.toContain("gpt-review-hook-only");
		expect(owner.getProviderDiscoveryState("openai")?.models ?? []).not.toContain("gpt-review-hook-only");
		expect(cachedIds("gateway-litellm-v1")).not.toContain("gpt-review-hook-only");
		await owner.refreshProvider("openai", "online");
		expect(offered(owner, "openai")).toEqual(["chat-latest"]);
		expect(hasRow("gateway-litellm-v1")).toBe(true);
		expect(cachedIds("gateway-litellm-v1")).not.toContain("gpt-review-hook-only");
		expect(cachedIds("gateway-litellm-v1")).toContain("chat-latest");
	});

	test("K15: completed hook uses and persists the base row, not a gateway row", async () => {
		configure({ openai: config() });
		const fetch: FetchImpl = async input =>
			String(input) === CATALOG ? Response.json({}) : new Response("", { status: 503 });
		const owner = open(fetch);
		owner.registerProvider("openai", { discoverModels: async () => [hookModel] }, "ext://hook");
		await owner.refreshProvider("openai", "online");
		expect(offered(owner, "openai")).toEqual(["gpt-review-hook-only"]);
		expect(hasRow("endpoint-v2")).toBe(true);
		expect(cachedIds("endpoint-v2")).toContain("gpt-review-hook-only");
		expect(hasRow("gateway-litellm-v1")).toBe(false);
	});
});
