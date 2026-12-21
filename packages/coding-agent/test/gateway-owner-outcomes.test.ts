import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { readModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { Snowflake } from "@oh-my-pi/pi-utils";

const A = "https://gateway.example/v1";
const B = "https://other-gateway.example/v1";
const CATALOG = "https://catalog.stencil.so/models.json.zstd";
const KEY = "api" + "Key";
const K1 = "fixture-key-one";
const K2 = "fixture-key-two";
const ENV = [
	"ANTHROPIC_API_KEY",
	"OPENAI_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"OPENAI_BASE_URL",
	"ANTHROPIC_BASE_URL",
	"FOUNDRY_BASE_URL",
	"CLAUDE_CODE_USE_FOUNDRY",
	"CLAUDE_CODE_CLIENT_CERT",
	"CLAUDE_CODE_CLIENT_KEY",
	"ANTHROPIC_FOUNDRY_API_KEY",
	"ANTHROPIC_OAUTH_TOKEN",
	"NODE_EXTRA_CA_CERTS",
];

// The bundled Anthropic chat catalog, read from the catalog itself, not from the registry under test.
const ANTHROPIC_CATALOG = getBundledModels("anthropic")
	.filter(model => modelKind(model) === "chat")
	.map(model => model.id);
const DEV_EXTRA = "review-modelsdev-extra";
const DEV_CATALOG = {
	anthropic: {
		models: {
			[DEV_EXTRA]: {
				id: DEV_EXTRA,
				name: "Review models.dev extra",
				tool_call: true,
				reasoning: false,
				modalities: { input: ["text"], output: ["text"] },
				limit: { context: 120000, output: 4096 },
				cost: { input: 1, output: 2, cache_read: 0, cache_write: 0 },
			},
		},
	},
};

type Config = { baseUrl: string; [KEY: string]: string };
const config = (baseUrl: string, key: string, gateway: boolean): Config => ({
	baseUrl,
	[KEY]: key,
	...(gateway ? { gateway: "litellm" } : {}),
});
const row = (id: string, mode = "responses") => ({ id, mode });
const reply = (...data: Array<Record<string, unknown>>) => Response.json({ object: "list", data });
const unavailable = () => new Response("unavailable", { status: 503 });

// The production cache namespace contract, applied to fixture-only addresses and keys.
function cacheId(provider: string, baseUrl: string, key: string, gateway: boolean): string {
	const namespace = resolveModelCacheProviderId(provider, { baseUrl });
	return `${namespace}:${gateway ? "gateway-litellm-v1" : "endpoint-v3"}:${Bun.hash(`${key}\u0000${baseUrl}`).toString(36)}`;
}

describe("gateway owner changes and discovery outcomes", () => {
	let dir: string;
	let configPath: string;
	let dbPath: string;
	let auth: AuthStorage;
	let savedEnv: Array<[string, string | undefined]>;

	beforeEach(async () => {
		resetSettingsForTest();
		savedEnv = ENV.map(name => [name, Bun.env[name]]);
		for (const name of ENV) delete Bun.env[name];
		dir = path.join(os.tmpdir(), `gateway-owner-outcomes-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		configPath = path.join(dir, "models.json");
		dbPath = path.join(dir, "models.db");
		auth = await AuthStorage.create(":memory:");
	});
	afterEach(() => {
		auth.close();
		resetSettingsForTest();
		for (const [name, value] of savedEnv) {
			if (value === undefined) delete Bun.env[name];
			else Bun.env[name] = value;
		}
	});

	function configure(provider: string, value: Config) {
		const oldMtime = fs.existsSync(configPath) ? fs.statSync(configPath).mtimeMs : 0;
		fs.writeFileSync(configPath, JSON.stringify({ providers: { [provider]: value } }));
		if (oldMtime) {
			const changed = new Date(Math.max(Date.now(), oldMtime + 1000));
			fs.utimesSync(configPath, changed, changed);
		}
	}
	const registry = (fetch: FetchImpl) => new ModelRegistry(auth, configPath, { fetch, cacheDbPath: dbPath });
	const offered = (r: ModelRegistry, provider: string) =>
		r
			.getAvailableForProviders(new Set([provider]), "chat")
			.map(model => model.id)
			.sort();
	const cached = (provider: string, url: string, key: string, gateway = true) =>
		readModelCache(cacheId(provider, url, key, gateway), 60 * 60 * 1000, Date.now, dbPath);
	const cacheView = (provider: string, url: string, key: string, gateway = true) => {
		const entry = cached(provider, url, key, gateway);
		return (
			entry && {
				authoritative: entry.authoritative,
				payloadAuthoritative: entry.payloadAuthoritative,
				ids: entry.models.map(model => model.id).sort(),
			}
		);
	};

	for (const scenario of [
		{
			label: "a: opt-in removed",
			old: config(A, K1, true),
			current: config(A, K1, false),
			gateway: false,
			currentId: "gpt-live-1.1",
			oldId: "openai/chat-latest",
			oldMode: "chat",
		},
		{
			label: "b: opt-in added",
			old: config(A, K1, false),
			current: config(A, K1, true),
			gateway: true,
			currentId: "gpt-review-current",
			oldId: "gpt-review-old-base",
			oldMode: "responses",
		},
		{
			label: "c: address changed",
			old: config(A, K1, true),
			current: config(B, K1, true),
			gateway: true,
			currentId: "gpt-review-current",
			oldId: "openai/gpt-review-old-address",
			oldMode: "responses",
		},
		{
			label: "d: key reference changed",
			old: config(A, K1, true),
			current: config(A, K2, true),
			gateway: true,
			currentId: "gpt-review-current",
			oldId: "openai/gpt-review-old-key",
			oldMode: "responses",
		},
	]) {
		test(`R8${scenario.label}: the old held reply cannot replace the current owner`, async () => {
			// Seed a real, distinguishable row for the new owner before starting the held pass.
			configure("openai", scenario.current);
			const seedFetch: FetchImpl = async input =>
				String(input) === CATALOG
					? unavailable()
					: reply(row(scenario.currentId, scenario.currentId === "gpt-live-1.1" ? "realtime" : "responses"));
			await registry(seedFetch).refreshProvider("openai", "online");
			expect(cacheView("openai", scenario.current.baseUrl, scenario.current[KEY], scenario.gateway)).toMatchObject({
				authoritative: true,
				payloadAuthoritative: true,
				ids: [scenario.currentId],
			});

			configure("openai", scenario.old);
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const calls: Array<{ url: string; key: string | null }> = [];
			const fetch: FetchImpl = async (input, init) => {
				const url = String(input);
				if (url === CATALOG) return unavailable();
				if (!url.startsWith(A) && !url.startsWith(B)) return unavailable();
				calls.push({ url, key: new Headers(init?.headers).get("authorization") });
				if (calls.length === 1) {
					started.resolve();
					await release.promise;
					return reply(row(scenario.oldId, scenario.oldMode));
				}
				return unavailable();
			};
			const active = registry(fetch);
			const oldPass = active.refreshProvider("openai", "online");
			await started.promise;
			try {
				configure("openai", scenario.current);
				await active.refreshProvider("openai", "online");
				expect(calls).toEqual([
					{ url: `${scenario.old.baseUrl}/models`, key: `Bearer ${scenario.old[KEY]}` },
					{ url: `${scenario.current.baseUrl}/models`, key: `Bearer ${scenario.current[KEY]}` },
				]);
				expect(offered(active, "openai")).toEqual([scenario.currentId]);
				const currentState = active.getProviderDiscoveryState("openai");
				expect(currentState?.models).toEqual([scenario.currentId]);
				const currentCache = cacheView("openai", scenario.current.baseUrl, scenario.current[KEY], scenario.gateway);
				expect(currentCache).toEqual({
					authoritative: false,
					payloadAuthoritative: true,
					ids: [scenario.currentId],
				});
				release.resolve();
				await oldPass;
				expect(offered(active, "openai")).toEqual([scenario.currentId]);
				expect(active.getProviderDiscoveryState("openai")).toEqual(currentState);
				expect(cacheView("openai", scenario.current.baseUrl, scenario.current[KEY], scenario.gateway)).toEqual(
					currentCache,
				);
				expect(offered(registry(fetch), "openai")).toEqual([scenario.currentId]);
			} finally {
				release.resolve();
				await oldPass;
			}
		});
	}
	test("R8e: a held reply from an endpoint a reload left neither lands nor writes a row", async () => {
		configure("openai", config(B, K1, false));
		const seed: FetchImpl = async input =>
			String(input) === CATALOG ? unavailable() : reply(row("gpt-review-current-base"));
		await registry(seed).refreshProvider("openai", "online");
		expect(cacheView("openai", B, K1, false)).toMatchObject({
			authoritative: true,
			ids: ["gpt-review-current-base"],
		});
		configure("openai", config(A, K1, false));
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const calls: Array<{ url: string; key: string | null }> = [];
		const fetch: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url === CATALOG) return unavailable();
			calls.push({ url, key: new Headers(init?.headers).get("authorization") });
			if (url === `${A}/models`) {
				started.resolve();
				await release.promise;
				return reply(row("gpt-review-old-base"));
			}
			return unavailable();
		};
		const active = registry(fetch);
		const oldPass = active.refreshProvider("openai", "online");
		await started.promise;
		try {
			configure("openai", config(B, K1, false));
			await active.refreshProvider("openai", "online");
			expect(calls.map(call => call.url)).toEqual([`${A}/models`, `${B}/models`]);
			expect(calls.every(call => call.key === `Bearer ${K1}`)).toBe(true);
			const before = {
				offered: offered(active, "openai"),
				cacheA: cacheView("openai", A, K1, false),
				cacheB: cacheView("openai", B, K1, false),
			};
			release.resolve();
			await oldPass;
			const after = {
				offered: offered(active, "openai"),
				cacheA: cacheView("openai", A, K1, false),
				cacheB: cacheView("openai", B, K1, false),
			};
			expect(before.offered).toEqual(["gpt-review-current-base"]);
			expect(after).toEqual(before);
			expect(offered(registry(fetch), "openai")).toEqual(["gpt-review-current-base"]);
		} finally {
			release.resolve();
			await oldPass;
		}
	});

	test("R8f: the new K1 row survives the older K1 reply and a restart", async () => {
		configure("openai", config(A, K1, true));
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const keys: Array<string | null> = [];
		const fetch: FetchImpl = async (input, init) => {
			if (String(input) === CATALOG) return unavailable();
			const key = new Headers(init?.headers).get("authorization");
			keys.push(key);
			if (keys.length === 1) {
				started.resolve();
				await release.promise;
				return reply(row("openai/gpt-review-old-k1"));
			}
			if (key === `Bearer ${K2}`) return unavailable();
			return reply(row("openai/gpt-review-new-k1"));
		};
		const active = registry(fetch);
		const oldPass = active.refreshProvider("openai", "online");
		await started.promise;
		try {
			configure("openai", config(A, K2, true));
			await active.refreshProvider("openai", "online");
			configure("openai", config(A, K1, true));
			await active.refreshProvider("openai", "online");
			expect(keys).toEqual([`Bearer ${K1}`, `Bearer ${K2}`, `Bearer ${K1}`]);
			expect(offered(active, "openai")).toEqual(["openai/gpt-review-new-k1"]);
			const state = active.getProviderDiscoveryState("openai");
			expect(state?.models).toEqual(["openai/gpt-review-new-k1"]);
			expect(cacheView("openai", A, K1)).toEqual({
				authoritative: true,
				payloadAuthoritative: true,
				ids: ["openai/gpt-review-new-k1"],
			});
			release.resolve();
			await oldPass;
			expect(offered(active, "openai")).toEqual(["openai/gpt-review-new-k1"]);
			expect(active.getProviderDiscoveryState("openai")).toEqual(state);
			expect(cacheView("openai", A, K1)).toEqual({
				authoritative: true,
				payloadAuthoritative: true,
				ids: ["openai/gpt-review-new-k1"],
			});
			expect(offered(registry(fetch), "openai")).toEqual(["openai/gpt-review-new-k1"]);
		} finally {
			release.resolve();
			await oldPass;
		}
	});

	for (const outcome of [
		{
			label: "nonempty success",
			first: "rows",
			second: null,
			dev: false,
			live: ["anthropic/claude-sonnet-4-5"],
			restart: ["anthropic/claude-sonnet-4-5"],
			flags: [true, true],
		},
		{
			label: "empty success",
			first: "empty",
			second: null,
			dev: false,
			live: [],
			restart: ANTHROPIC_CATALOG,
			flags: [false, false],
		},
		{
			label: "failure after nonempty success",
			first: "rows",
			second: "failure",
			dev: false,
			live: ["anthropic/claude-sonnet-4-5"],
			restart: ["anthropic/claude-sonnet-4-5"],
			flags: [false, true],
		},
		{
			label: "failure after empty success, models.dev fails",
			first: "empty",
			second: "failure",
			dev: false,
			live: ANTHROPIC_CATALOG,
			restart: ANTHROPIC_CATALOG,
			flags: [false, false],
		},
		{
			label: "failure after empty success, models.dev succeeds",
			first: "empty",
			second: "failure",
			dev: true,
			live: [...ANTHROPIC_CATALOG, DEV_EXTRA],
			restart: [...ANTHROPIC_CATALOG, DEV_EXTRA],
			flags: [false, false],
		},
		{
			label: "first failure, models.dev fails",
			first: "failure",
			second: null,
			dev: false,
			live: ANTHROPIC_CATALOG,
			restart: ANTHROPIC_CATALOG,
			flags: [false, false],
		},
		{
			label: "first failure, models.dev succeeds",
			first: "failure",
			second: null,
			dev: true,
			live: [...ANTHROPIC_CATALOG, DEV_EXTRA],
			restart: [...ANTHROPIC_CATALOG, DEV_EXTRA],
			flags: [false, false],
		},
	] as const) {
		test(`R9: ${outcome.label}`, async () => {
			configure("anthropic", config(A, K1, true));
			let phase: "rows" | "empty" | "failure" = outcome.first;
			let devUp = outcome.second === null && outcome.dev;
			const requests: Array<{ url: string; key: string | null }> = [];
			let catalogRequests = 0;
			const fetch: FetchImpl = async (input, init) => {
				const url = String(input);
				if (url === CATALOG) {
					catalogRequests++;
					return devUp ? Response.json(DEV_CATALOG) : unavailable();
				}
				if (url.startsWith(A) && new URL(url).pathname.endsWith("/models")) {
					requests.push({ url, key: new Headers(init?.headers).get("x-api-key") });
					if (phase === "failure") return unavailable();
					return phase === "empty" ? reply() : reply(row("anthropic/claude-sonnet-4-5", "chat"));
				}
				return unavailable();
			};
			const active = registry(fetch);
			await active.refreshProvider("anthropic", "online");
			if (outcome.second) {
				phase = outcome.second;
				devUp = outcome.dev;
				await active.refreshProvider("anthropic", "online");
			}
			expect(requests.length).toBe(outcome.second ? 2 : 1);
			expect(catalogRequests).toBeGreaterThan(0);
			expect(requests.every(request => request.key === K1)).toBe(true);
			expect(offered(active, "anthropic")).toEqual([...outcome.live].sort());
			const entry = cached("anthropic", A, K1);
			// With neither source having succeeded, a snapshot may be absent.
			if (entry !== null || outcome.first !== "failure" || outcome.dev) {
				expect(entry).not.toBeNull();
				expect([entry?.authoritative, entry?.payloadAuthoritative]).toEqual([...outcome.flags]);
				if (outcome.dev) expect(entry?.models.map(model => model.id)).toContain(DEV_EXTRA);
			}
			const restarted = registry(fetch);
			expect(offered(restarted, "anthropic")).toEqual([...outcome.restart].sort());
		});
	}
});
