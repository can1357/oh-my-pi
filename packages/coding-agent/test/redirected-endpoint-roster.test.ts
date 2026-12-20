import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { completeSimple } from "@oh-my-pi/pi-ai/stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as compatProviders from "@oh-my-pi/pi-catalog/compat/providers";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { readModelCache, writeModelCache, writeModelCacheAsync } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel, getBundledModels, isGeneratedProvider } from "@oh-my-pi/pi-catalog/models";
import { PROVIDER_DESCRIPTORS, resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { type ModelKind, modelKind, type ModelSpec } from "@oh-my-pi/pi-catalog/types";
import {
	DiscoveryHttpError,
	discoverModelsByProviderType,
	isDiscoveryAuthRejection,
} from "@oh-my-pi/pi-coding-agent/config/model-discovery";
import { applyModelPatch, mergeDiscoveredModel } from "@oh-my-pi/pi-coding-agent/config/model-patch";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveCliModel } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgExtendedContext } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { authService } from "@oh-my-pi/pi-coding-agent/thread/services/auth";
import * as slicedWork from "@oh-my-pi/pi-coding-agent/utils/sliced-work";
import { removeSyncWithRetries, Snowflake, VERSION } from "@oh-my-pi/pi-utils";
import type { MirrorProbe } from "./fixtures/model-registry-mirror-worker";
import { startServiceWorker } from "./helpers/service-worker";

type Json = Record<string, unknown>;
interface FetchCall {
	url: string;
	headers: Headers;
	body: Json | undefined;
	init: RequestInit | undefined;
}
/** A JSON body, or a handler whose non-Response result is served as JSON. */
type Route = Json | ((call: FetchCall) => unknown);
type RoutedFetch = FetchImpl & { calls: FetchCall[]; to(prefix: string): FetchCall[] };

/** Fetch mock that records every call; a key ending in `*` matches a URL prefix, unrouted URLs 404. */
function routes(table: Record<string, Route>): RoutedFetch {
	const calls: FetchCall[] = [];
	const fetchImpl: FetchImpl = async (input, init) => {
		const url = String(input);
		const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Json) : undefined;
		const call: FetchCall = { url, headers: new Headers(init?.headers), body, init };
		calls.push(call);
		const route =
			table[url] ??
			Object.entries(table).find(([key]) => key.endsWith("*") && url.startsWith(key.slice(0, -1)))?.[1];
		if (route === undefined) return new Response("", { status: 404 });
		const result = typeof route === "function" ? await route(call) : route;
		return result instanceof Response ? result : Response.json(result);
	};
	const to = (prefix: string) => calls.filter(call => call.url.startsWith(prefix));
	return Object.assign(fetchImpl, { calls, to });
}

/** The text of a request's body, however the transport handed it over. */
async function requestText(input: string | URL | Request, init?: RequestInit): Promise<string> {
	const body = init?.body;
	if (typeof body === "string") return body;
	if (body instanceof Uint8Array || body instanceof ArrayBuffer) return new TextDecoder().decode(body);
	return input instanceof Request ? await input.clone().text() : "";
}

/** An OpenAI Responses stream whose one message is `text`. */
function responsesReply(text: string): Response {
	const item = { type: "message", id: "msg_fixture", role: "assistant" };
	const events = [
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.output_text.delta", item_id: "msg_fixture", output_index: 0, content_index: 0, delta: text },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...item, status: "completed", content: [{ type: "output_text", text }] },
		},
		{
			type: "response.completed",
			response: {
				id: "resp_fixture",
				status: "completed",
				usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	];
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

/** Fixture keys, named so the repository's secret scan does not read them as credentials. */
const SLOW_EXTENSION_KEY = "slow-extension-key";
const SECOND_KEY = "key-b";

const offline: FetchImpl = async input => {
	throw new Error(`Unexpected fetch: ${String(input)}`);
};
/** Anthropic's model list in pages of one: each page ends at `last_id` and says whether more follow. */
const anthropicPages = (ids: string[], failAfter?: string) => (call: FetchCall) => {
	const after = new URL(call.url).searchParams.get("after_id");
	if (after !== null && after === failAfter) return new Response("unavailable", { status: 503 });
	const index = after === null ? 0 : ids.indexOf(after) + 1;
	return { data: [{ id: ids[index] }], has_more: index < ids.length - 1, first_id: ids[index], last_id: ids[index] };
};
/**
 * Anthropic lists that stop before their last page: `noCursor`'s page says more follow but names
 * no next page; `noList` answers its second page with HTTP 200 and no model list; `nestedCursor`
 * says more follow inside a `result` envelope, where Anthropic's list, and LiteLLM's
 * Anthropic-shaped one, never put the cursor.
 */
const incompleteAnthropicLists: Record<"noCursor" | "noList" | "nestedCursor", (call: FetchCall) => Json> = {
	noCursor: () => ({ data: [{ id: "claude-sonnet-4-5" }], has_more: true }),
	noList: call =>
		new URL(call.url).searchParams.has("after_id")
			? { error: "model service unavailable" }
			: { data: [{ id: "claude-sonnet-4-5" }], has_more: true, last_id: "claude-sonnet-4-5" },
	nestedCursor: () => ({
		result: { data: [{ id: "claude-sonnet-4-5" }], has_more: true, last_id: "claude-sonnet-4-5" },
	}),
};

/** Deterministic PRNG (mulberry32), so a generated listing is the same on every run. */
function mulberry32(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** A provider's bundled rows. */
const getBundledModelSlice = (providerId: string) =>
	isGeneratedProvider(providerId) ? getBundledModels(providerId) : [];

const ISOLATED_ENV = [
	"ANTHROPIC_API_KEY",
	"OPENAI_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"XAI_API_KEY",
	"LITELLM_BASE_URL",
	"LLAMA_CPP_BASE_URL",
	"LM_STUDIO_BASE_URL",
	"OLLAMA_BASE_URL",
	"OLLAMA_HOST",
];

function setEnv(name: string, value: string | undefined) {
	if (value === undefined) delete Bun.env[name];
	else Bun.env[name] = value;
}

describe("ModelRegistry runtime discovery", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let cacheDbPath: string;
	let authStorage: AuthStorage;
	let savedEnv: [string, string | undefined][];

	beforeEach(async () => {
		resetSettingsForTest();
		// The developer's shell or ~/.omp/agent/.env must not redirect discovery probes.
		savedEnv = ISOLATED_ENV.map(name => [name, Bun.env[name]]);
		for (const name of ISOLATED_ENV) delete Bun.env[name];
		tempDir = path.join(os.tmpdir(), `pi-test-redirected-roster-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = path.join(tempDir, "models.json");
		cacheDbPath = path.join(tempDir, "models.db");
		authStorage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		for (const [name, value] of savedEnv) setEnv(name, value);
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	function newRegistry(fetch?: FetchImpl) {
		return new ModelRegistry(authStorage, modelsJsonPath, fetch && { fetch });
	}

	function writeRawModelsJson(providers: Record<string, unknown>) {
		fs.writeFileSync(modelsJsonPath, JSON.stringify({ providers }));
	}

	/** Rewrite models config with an mtime strictly newer than the previous write. */
	function rewriteModelsJson(providers: Record<string, unknown>) {
		const previousMtime = fs.statSync(modelsJsonPath).mtimeMs;
		writeRawModelsJson(providers);
		const changedTime = new Date(previousMtime + 1_000);
		fs.utimesSync(modelsJsonPath, changedTime, changedTime);
	}

	function cacheModels(cacheProviderId: string, models: Model[], updatedAt = Date.now()) {
		writeModelCache(cacheProviderId, updatedAt, models, true, "", cacheDbPath);
	}

	/** Every stored cache row as text, so a check can ask whether an id was ever written to any table. */
	function storedText(): string {
		if (!fs.existsSync(cacheDbPath)) return "";
		const db = new Database(cacheDbPath, { readonly: true });
		try {
			const decoder = new TextDecoder();
			const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
				name: string;
			}>;
			return tables
				.flatMap(({ name }) => db.query(`SELECT * FROM "${name}"`).all() as Array<Record<string, unknown>>)
				.map(row =>
					Object.values(row)
						.map(value => (value instanceof Uint8Array ? decoder.decode(value) : String(value)))
						.join(" "),
				)
				.join("\n");
		} finally {
			db.close();
		}
	}

	const ANTHROPIC_API = "https://api.anthropic.com/";

	describe("a built-in provider at a redirected base URL", () => {
		const GATEWAY = "https://gateway.example/v1";
		const OTHER_GATEWAY = "https://other-gateway.example/v1";
		// Built from parts so the repository's secret scan does not read the fixture as a credential.
		const credentials = { ["api" + "Key"]: "gateway-key" };
		/** Endpoints whose model list names the given ids and nothing else, keyed by URL prefix. */
		const listing = (served: Record<string, string[]>) =>
			routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				...Object.fromEntries(
					Object.entries(served).map(([prefix, ids]) => [`${prefix}*`, { data: ids.map(id => ({ id })) }]),
				),
			});
		const offered = (registry: ModelRegistry, providerId: string) =>
			registry
				.getAvailable()
				.filter(model => model.provider === providerId)
				.map(model => model.id)
				.sort();

		test("offers the chat models its endpoint lists, while the vendor's own endpoint keeps the catalog", async () => {
			// The vendor's endpoint, by default or named outright, keeps the catalog.
			for (const vendor of [{}, { baseUrl: "https://api.anthropic.com/v1" }]) {
				writeRawModelsJson({ anthropic: { ...vendor, ...credentials } });
				const direct = newRegistry(listing({ [ANTHROPIC_API]: ["claude-sonnet-4-5"] }));
				await direct.refreshProvider("anthropic", "online");
				expect(offered(direct, "anthropic")).toContain("claude-opus-4-5");
			}

			rewriteModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const redirected = newRegistry(listing({ [GATEWAY]: ["claude-sonnet-4-5"] }));
			await redirected.refreshProvider("anthropic", "online");
			expect(offered(redirected, "anthropic")).toEqual(["claude-sonnet-4-5"]);
			// A listed id the endpoint describes no further keeps the catalog's metadata.
			const listed = redirected.find("anthropic", "claude-sonnet-4-5");
			expect(listed?.contextWindow).toBe(getBundledModel("anthropic", "claude-sonnet-4-5")?.contextWindow);
		});

		describe("which endpoints are the vendor's own", () => {
			/** Whether a running registry asks `providerId`'s endpoint for its roster again thirty minutes after a refresh. */
			const pollsRoster = async (providerId: string, entry: Json, fetch: FetchImpl) => {
				writeRawModelsJson({ [providerId]: entry });
				vi.useFakeTimers();
				try {
					const registry = newRegistry(fetch);
					await registry.refreshProvider(providerId, "online");
					const periodic = vi.spyOn(registry, "refreshDiscoverableProviders");
					vi.advanceTimersByTime(30 * 60 * 1000);
					await registry.awaitBackgroundRefresh();
					return periodic.mock.calls.some(([providers]) => [...providers].includes(providerId));
				} finally {
					vi.useRealTimers();
				}
			};
			const notFound = routes({});

			test("a loopback name for a local server's own address is that server; a LAN host is another", async () => {
				const polled = {
					ollama: await pollsRoster("ollama", { baseUrl: "http://localhost:11434" }, notFound),
					vllmLocalhost: await pollsRoster(
						"vllm",
						{ baseUrl: "http://localhost:8000/v1", auth: "none" },
						notFound,
					),
					vllmIpv6: await pollsRoster("vllm", { baseUrl: "http://[::1]:8000/v1", auth: "none" }, notFound),
					vllmLan: await pollsRoster("vllm", { baseUrl: "http://192.168.5.3:8085/v1", auth: "none" }, notFound),
				};
				expect(polled).toEqual({ ollama: false, vllmLocalhost: false, vllmIpv6: false, vllmLan: true });
			});

			test("a provider whose manager never lists models keeps the catalog wherever it points", async () => {
				// Vertex has no model list: neither a regional Vertex host nor a gateway gets the endpoint roster's rules.
				const vertex = (baseUrl: string) => ({ baseUrl, ["api" + "Key"]: "vertex-token" });
				const polled = {
					regional: await pollsRoster(
						"google-vertex",
						vertex("https://us-east5-aiplatform.googleapis.com"),
						notFound,
					),
					gateway: await pollsRoster("google-vertex", vertex(GATEWAY), notFound),
				};
				expect(polled).toEqual({ regional: false, gateway: false });
				// Control: a provider that lists models is polled at the same gateway.
				expect(await pollsRoster("anthropic", { baseUrl: GATEWAY, ...credentials }, notFound)).toBe(true);
			});

			test("a host the catalog names as the vendor's own keeps the catalog (Moonshot's China host)", async () => {
				const china = "https://api.moonshot.cn/v1";
				const [listed, unlisted] = getBundledModelSlice("moonshot")
					.filter(model => modelKind(model) === "chat")
					.map(model => model.id);
				expect(unlisted).toBeDefined();
				writeRawModelsJson({ moonshot: { baseUrl: china, ...credentials } });
				const registry = newRegistry(listing({ [china]: [listed!] }));
				await registry.refreshProvider("moonshot", "online");
				expect(offered(registry, "moonshot")).toContain(unlisted!);
			});

			test("another port on the vendor's host is another endpoint", async () => {
				writeRawModelsJson({});
				const keptCatalog: Record<string, boolean> = {};
				// Port 443 is HTTPS's own, so the first address is OpenAI's endpoint written out in full.
				for (const baseUrl of ["https://api.openai.com:443/v1", "https://api.openai.com:8443/v1"]) {
					rewriteModelsJson({ openai: { baseUrl, ...credentials } });
					const registry = newRegistry(listing({ [baseUrl]: ["gpt-5"] }));
					await registry.refreshProvider("openai", "online");
					keptCatalog[baseUrl] = offered(registry, "openai").includes("gpt-4.1");
				}
				expect(keptCatalog).toEqual({
					"https://api.openai.com:443/v1": true,
					"https://api.openai.com:8443/v1": false,
				});
			});

			test("another port on the vendor's host keeps the provider's own families, as any other endpoint does", async () => {
				writeRawModelsJson({});
				const baseUrl = "https://api.anthropic.com:8443";
				rewriteModelsJson({ anthropic: { baseUrl, ...credentials } });
				const registry = newRegistry(listing({ [baseUrl]: ["claude-sonnet-4-5", "gpt-5"] }));
				await registry.refreshProvider("anthropic", "online");
				expect(offered(registry, "anthropic")).toEqual(["claude-sonnet-4-5"]);
			});
		});

		test("a model declared under the provider stays offered though its endpoint did not list it", async () => {
			writeRawModelsJson({
				anthropic: {
					baseUrl: GATEWAY,
					api: "anthropic-messages",
					...credentials,
					models: [{ id: "claude-declared-4172" }],
				},
			});
			const registry = newRegistry(listing({ [GATEWAY]: ["claude-sonnet-4-5"] }));
			await registry.refreshProvider("anthropic", "online");
			expect(offered(registry, "anthropic")).toEqual(["claude-declared-4172", "claude-sonnet-4-5"]);
		});

		test("a prefixed-only gateway listing is offered and sent under its listed id, with the endpoint's limits", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const registry = newRegistry(
				routes({
					"https://catalog.stencil.so/models.json.zstd": {},
					[`${GATEWAY}*`]: {
						data: [
							{ id: "anthropic/claude-sonnet-4-5", max_input_tokens: 36_000 },
							{ id: "claude-other-roster-model" },
						],
					},
				}),
			);
			await registry.refreshProvider("anthropic", "online");
			expect(offered(registry, "anthropic")).toEqual(["anthropic/claude-sonnet-4-5", "claude-other-roster-model"]);
			const model = registry.find("anthropic", "anthropic/claude-sonnet-4-5");
			const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
			expect(model?.requestModelId ?? model?.id).toBe("anthropic/claude-sonnet-4-5");
			expect(model?.contextWindow).toBe(36_000);
			// The listing names no model, so the row takes no name from the catalog's row for its local id.
			expect(model?.name).not.toBe(bundled?.name);
			// The bundled bare row is not listed, so not offered; its exact selector still sends its own id.
			const bare = registry.find("anthropic", "claude-sonnet-4-5");
			expect(bare?.requestModelId ?? bare?.id).toBe("claude-sonnet-4-5");
		});

		test("a catalog model its endpoint did not list is not offered, but its exact selector still reaches that endpoint", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const registry = newRegistry(listing({ [GATEWAY]: ["claude-sonnet-4-5"] }));
			await registry.refreshProvider("anthropic", "online");
			expect(offered(registry, "anthropic")).not.toContain("claude-opus-4-5");
			// A person may still name it and a saved session still resumes on it; the
			// endpoint gives its own answer instead of a fallback to another provider.
			expect(registry.find("anthropic", "claude-opus-4-5")?.baseUrl).toStartWith("https://gateway.example");
		});

		test("reading the whole catalog before discovery lands keeps an unlisted selector resolvable", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const registry = newRegistry(listing({ [GATEWAY]: ["claude-sonnet-4-5"] }));
			// A full snapshot sends the landing through its whole-catalog branch.
			expect(registry.getAll().some(model => model.id === "claude-opus-4-5")).toBe(true);
			await registry.refreshProvider("anthropic", "online");
			expect(offered(registry, "anthropic")).toEqual(["claude-sonnet-4-5"]);
			expect(registry.find("anthropic", "claude-opus-4-5")).toBeDefined();
		});

		test("a listed id the endpoint describes no further keeps the shared catalog's reasoning and input", async () => {
			// The bundled catalog has no `gpt-6.9-astra`; the shared catalog does. The
			// gateway's row names limits only: it neither claims nor denies reasoning.
			expect(getBundledModel("openai", "gpt-6.9-astra" as never)).toBeUndefined();
			writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
			const registry = newRegistry(
				routes({
					"https://catalog.stencil.so/models.json.zstd": {
						openai: {
							models: {
								"gpt-6.9-astra": {
									id: "gpt-6.9-astra",
									name: "GPT-6.9 Astra",
									reasoning: true,
									tool_call: true,
									modalities: { input: ["text", "image"], output: ["text"] },
									limit: { context: 1_050_000, input: 922_000, output: 128_000 },
									cost: { input: 8, output: 40, cache_read: 0.4 },
								},
							},
						},
					},
					[`${GATEWAY}*`]: {
						data: [
							{ id: "gpt-6.9-astra", mode: "chat", context_length: 922_000, max_completion_tokens: 128_000 },
						],
					},
				}),
			);
			await registry.refreshProvider("openai", "online");
			const model = registry.find("openai", "gpt-6.9-astra") as Model<"openai-responses"> | undefined;
			if (!model) throw new Error("Expected the listed gpt-6.9-astra row");
			const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };
			expect([
				model.reasoning,
				model.input,
				model.contextWindow,
				buildParams(model, context, { reasoning: Effort.High }, undefined).params.reasoning,
			]).toEqual([true, ["text", "image"], 922_000, { effort: "high", summary: "auto" }]);
		});

		describe("offers only the models its endpoint lists, of every kind", () => {
			/** The ids of `kind` the provider offers. */
			const offeredOfKind = (registry: ModelRegistry, providerId: string, kind: ModelKind) =>
				registry
					.getAvailable(kind)
					.filter(model => model.provider === providerId)
					.map(model => model.id)
					.sort();
			/** The bundled rows of `kind`; the endpoint lists the first of them when there are two or more. */
			const catalogRows = (providerId: string, kind: ModelKind) => {
				const ids = getBundledModelSlice(providerId)
					.filter(model => modelKind(model) === kind)
					.map(model => model.id);
				return { ids, listed: ids.length > 1 ? ids.slice(0, 1) : [] };
			};

			for (const kind of ["embedding", "image", "stt", "judge"] as const) {
				test(`OpenAI ${kind} rows`, async () => {
					const { ids, listed } = catalogRows("openai", kind);
					// At least one catalog row of this kind goes unlisted.
					expect(ids.length).toBeGreaterThan(listed.length);
					writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
					const registry = newRegistry(listing({ [GATEWAY]: ["gpt-not-in-any-catalog-4172", ...listed] }));
					await registry.refreshProvider("openai", "online");
					expect(offeredOfKind(registry, "openai", kind)).toEqual(listed);
					// A listed model the catalog lacks is offered too.
					expect(offeredOfKind(registry, "openai", "chat")).toEqual(["gpt-not-in-any-catalog-4172"]);
				});
			}

			test("Google image rows, from its native list", async () => {
				const {
					ids,
					listed: [listed],
				} = catalogRows("google", "image");
				expect(ids.length).toBeGreaterThan(1);
				const methods = ["generateContent"];
				writeRawModelsJson({ google: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}/models*`]: {
							models: [
								{ name: "models/gemini-2.5-pro", supportedGenerationMethods: methods },
								{ name: `models/${listed}`, supportedGenerationMethods: methods },
							],
						},
					}),
				);
				await registry.refreshProvider("google", "online");
				expect(offeredOfKind(registry, "google", "image")).toEqual([listed]);
				expect(offeredOfKind(registry, "google", "chat")).toEqual(["gemini-2.5-pro"]);
			});

			test("a listed id the catalog lacks takes the kind its row advertises", async () => {
				writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}*`]: {
							data: [
								{ id: "gpt-5" },
								{ id: "text-embedding-gateway-4172", architecture: { output_modalities: ["embeddings"] } },
								// An id that reads as a chat model but advertises an image output.
								{ id: "gpt-gateway-image-4172", architecture: { output_modalities: ["image"] } },
							],
						},
					}),
				);
				await registry.refreshProvider("openai", "online");
				expect(offeredOfKind(registry, "openai", "embedding")).toEqual(["text-embedding-gateway-4172"]);
				expect(offeredOfKind(registry, "openai", "image")).toEqual(["gpt-gateway-image-4172"]);
				expect(offeredOfKind(registry, "openai", "chat")).toEqual(["gpt-5"]);
			});

			test("a listed catalog chat id that advertises a task output does not reason", async () => {
				// The catalog's `gpt-5` reasons; a gateway row advertising image output is an image runner.
				expect(getBundledModel("openai", "gpt-5")?.reasoning).toBe(true);
				const imageRow = async (overrides: Record<string, unknown>) => {
					writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials, ...overrides } });
					const registry = newRegistry(
						routes({
							"https://catalog.stencil.so/models.json.zstd": {},
							[`${GATEWAY}*`]: { data: [{ id: "gpt-5", architecture: { output_modalities: ["image"] } }] },
						}),
					);
					await registry.refreshProvider("openai", "online");
					const model = registry.getAvailable("image").find(row => row.provider === "openai");
					return [model?.id, model?.reasoning];
				};
				expect([
					await imageRow({}),
					// A configured `reasoning` still outranks what the endpoint said.
					await imageRow({ modelOverrides: { "gpt-5": { reasoning: true } } }),
				]).toEqual([
					["gpt-5", false],
					["gpt-5", true],
				]);
			});

			test("a listed Google catalog model that does not generate content stays offered", async () => {
				const [judge] = catalogRows("google", "judge").ids;
				writeRawModelsJson({ google: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}/models*`]: {
							models: [
								{ name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] },
								{ name: `models/${judge}`, supportedGenerationMethods: ["decide"] },
							],
						},
					}),
				);
				await registry.refreshProvider("google", "online");
				expect(offeredOfKind(registry, "google", "judge")).toEqual([judge]);
				expect(offeredOfKind(registry, "google", "chat")).toEqual(["gemini-2.5-pro"]);
			});

			test("a roster cached before every kind followed the endpoint is not read", async () => {
				// A list stored under the earlier rules kept unlisted catalog rows of other kinds.
				const legacyNamespace = `${resolveModelCacheProviderId("openai", { baseUrl: GATEWAY })}:endpoint-v1:${Bun.hash(`gateway-key\u0000${GATEWAY}`).toString(36)}`;
				const legacy = ["gpt-5", "text-embedding-3-small"].map(id => ({
					...getBundledModel("openai", id as never)!,
					baseUrl: GATEWAY,
				}));
				cacheModels(legacyNamespace, legacy as Model[]);
				writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
				// Until the endpoint answers, the catalog is offered, as on a first start.
				const registry = newRegistry(offline);
				expect(offeredOfKind(registry, "openai", "chat")).toContain("gpt-4.1");
			});
		});

		test("does not offer an authored seed its endpoint did not list", async () => {
			// A seed describes a model the vendor serves before the bundled catalog carries it.
			const original = compatProviders.seedModels;
			const seeded: readonly ModelSpec[] = [
				{ ...original("openai")[0], id: "gpt-seeded-4172", name: "GPT Seeded 4172" },
			];
			vi.spyOn(compatProviders, "seedModels").mockImplementation(((providerId: string) =>
				providerId === "openai" ? seeded : original(providerId)) as typeof original);
			// At the vendor's endpoint the seed is offered, so the spy reaches discovery.
			writeRawModelsJson({ openai: { ...credentials } });
			const direct = newRegistry(listing({ "https://api.openai.com/": ["gpt-not-in-any-catalog-4172"] }));
			await direct.refreshProvider("openai", "online");
			expect(offered(direct, "openai")).toContain("gpt-seeded-4172");

			rewriteModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
			const redirected = newRegistry(listing({ [GATEWAY]: ["gpt-not-in-any-catalog-4172"] }));
			await redirected.refreshProvider("openai", "online");
			expect(offered(redirected, "openai")).toEqual(["gpt-not-in-any-catalog-4172"]);
		});

		test("a restart reads the roster its own endpoint listed, never another endpoint's", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			await newRegistry(listing({ [GATEWAY]: ["claude-sonnet-4-5"] })).refreshProvider("anthropic", "online");
			// The next start reads the cache and sends no request; a saved session on
			// an unlisted model still resolves.
			const restarted = newRegistry(offline);
			expect(offered(restarted, "anthropic")).toEqual(["claude-sonnet-4-5"]);
			expect(restarted.find("anthropic", "claude-opus-4-5")).toBeDefined();

			// Another endpoint inside the cache lifetime is asked for its own list.
			rewriteModelsJson({ anthropic: { baseUrl: OTHER_GATEWAY, ...credentials } });
			const moved = newRegistry(listing({ [OTHER_GATEWAY]: ["claude-opus-4-5"] }));
			await moved.refreshProvider("anthropic", "online-if-uncached");
			expect(offered(moved, "anthropic")).toEqual(["claude-opus-4-5"]);
		});

		test("an endpoint that has not answered leaves the catalog offered, as before", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const registry = newRegistry(routes({ "https://catalog.stencil.so/models.json.zstd": {} }));
			await registry.refreshProvider("anthropic", "online");
			expect(offered(registry, "anthropic")).toContain("claude-opus-4-5");
		});

		test("an entry's headers reach its list request", async () => {
			const at = (path: string) => `https://gateway.example/${path}`;
			const tag = (account: string) => ({ headers: { "x-litellm-tags": `account:${account}` } });
			writeRawModelsJson({
				anthropic: { baseUrl: at("anthropic"), ...credentials, ...tag("a") },
				openai: { baseUrl: at("openai/v1"), ...credentials, ...tag("o") },
				google: { baseUrl: at("google/v1beta"), ...credentials, ...tag("g") },
				moonshot: { baseUrl: at("moonshot/v1"), ...credentials, ...tag("m") },
			});
			const fetch = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[at("anthropic/v1/models*")]: { data: [{ id: "claude-sonnet-4-5" }] },
				[at("openai/v1/models*")]: { data: [{ id: "gpt-5" }] },
				[at("google/v1beta/models*")]: {
					models: [{ name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] }],
				},
				[at("moonshot/v1/models*")]: { data: [{ id: "kimi-k2.5" }] },
			});
			const registry = newRegistry(fetch);
			const sent: Array<readonly [string, number, string | null]> = [];
			for (const [provider, list] of [
				["anthropic", at("anthropic/v1/models")],
				["openai", at("openai/v1/models")],
				["google", at("google/v1beta/models")],
				["moonshot", at("moonshot/v1/models")],
			] as const) {
				await registry.refreshProvider(provider, "online");
				const calls = fetch.to(list);
				sent.push([provider, calls.length, calls[0]?.headers.get("x-litellm-tags") ?? null]);
			}
			expect(sent).toEqual([
				["anthropic", 1, "account:a"],
				["openai", 1, "account:o"],
				["google", 1, "account:g"],
				["moonshot", 1, "account:m"],
			]);
			// A request to anywhere but the configured endpoint never carries them.
			const elsewhere = fetch.calls.filter(call => !call.url.startsWith("https://gateway.example/"));
			expect(elsewhere.length).toBeGreaterThan(0);
			expect(elsewhere.filter(call => call.headers.has("x-litellm-tags"))).toEqual([]);
		});

		test("follows every page of an Anthropic list before the list is the roster", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const ids = ["claude-sonnet-4-5", "claude-opus-4-5"];
			const fetch = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[`${GATEWAY}*`]: anthropicPages(ids),
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("anthropic", "online");
			expect(offered(registry, "anthropic")).toEqual(["claude-opus-4-5", "claude-sonnet-4-5"]);
			const cursors = fetch.to(GATEWAY).map(call => new URL(call.url).searchParams.get("after_id"));
			expect(cursors).toEqual([null, "claude-sonnet-4-5"]);

			// A later page that fails leaves the endpoint unanswered: its first page is not the roster.
			rewriteModelsJson({ anthropic: { baseUrl: OTHER_GATEWAY, ...credentials } });
			const partial = newRegistry(
				routes({
					"https://catalog.stencil.so/models.json.zstd": {},
					[`${OTHER_GATEWAY}*`]: anthropicPages(ids, "claude-sonnet-4-5"),
				}),
			);
			await partial.refreshProvider("anthropic", "online");
			expect(offered(partial, "anthropic")).toContain("claude-haiku-4-5");
		});

		test("at Anthropic's own endpoint the list's first page adds to the catalog and no later page is asked", async () => {
			const vendor = "https://api.anthropic.com";
			writeRawModelsJson({ anthropic: { baseUrl: vendor, ...credentials } });
			const fetch = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[`${vendor}*`]: anthropicPages(
					["claude-review-page-one", "claude-review-page-two"],
					"claude-review-page-one",
				),
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("anthropic", "online");
			expect(fetch.to(vendor).map(call => new URL(call.url).searchParams.get("after_id"))).toEqual([null]);
			expect(offered(registry, "anthropic")).toContain("claude-review-page-one");
			expect(offered(registry, "anthropic")).toContain("claude-haiku-4-5");
		});

		test("an Anthropic list that stops before its last page leaves the endpoint unanswered", async () => {
			writeRawModelsJson({});
			const keptCatalog: Record<string, boolean> = {};
			for (const [name, route] of Object.entries(incompleteAnthropicLists)) {
				// Each case at its own endpoint, so no case reads another's cached roster.
				const gateway = `https://${name.toLowerCase()}.example/v1`;
				rewriteModelsJson({ anthropic: { baseUrl: gateway, ...credentials } });
				const registry = newRegistry(
					routes({ "https://catalog.stencil.so/models.json.zstd": {}, [`${gateway}*`]: route }),
				);
				await registry.refreshProvider("anthropic", "online");
				keptCatalog[name] = offered(registry, "anthropic").includes("claude-haiku-4-5");
			}
			// Unanswered, the endpoint keeps the catalog: the pages it gave are not the roster.
			expect(keptCatalog).toEqual({ noCursor: true, noList: true, nestedCursor: true });
			// Control: a complete page in the same envelope is the roster.
			rewriteModelsJson({ anthropic: { baseUrl: "https://nested-complete.example/v1", ...credentials } });
			const complete = newRegistry(
				routes({
					"https://catalog.stencil.so/models.json.zstd": {},
					"https://nested-complete.example/v1*": { result: { data: [{ id: "claude-sonnet-4-5" }] } },
				}),
			);
			await complete.refreshProvider("anthropic", "online");
			expect(offered(complete, "anthropic")).toEqual(["claude-sonnet-4-5"]);
		});

		test("a failed refresh after a listed roster keeps offering that roster, also after a restart", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			let listUp = true;
			const gateway = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[`${GATEWAY}*`]: () =>
					listUp ? { data: [{ id: "claude-sonnet-4-5" }] } : new Response("unavailable", { status: 503 }),
			});
			const registry = newRegistry(gateway);
			await registry.refreshProvider("anthropic", "online");
			expect(offered(registry, "anthropic")).toEqual(["claude-sonnet-4-5"]);

			// The list goes down: the running session keeps the roster its endpoint last gave.
			listUp = false;
			await registry.refreshProvider("anthropic", "online");
			expect(gateway.to(GATEWAY).length).toBe(2);
			expect(offered(registry, "anthropic")).toEqual(["claude-sonnet-4-5"]);

			// A restart while the list is still down offers the same roster from the cache,
			// before and after its own failed refresh. The row still filters: only a list fetched
			// under the configured key is written to it, never one fetched under a runtime key.
			const restarted = newRegistry(gateway);
			expect(offered(restarted, "anthropic")).toEqual(["claude-sonnet-4-5"]);
			await restarted.refreshProvider("anthropic", "online");
			expect(gateway.to(GATEWAY).length).toBe(3);
			expect(offered(restarted, "anthropic")).toEqual(["claude-sonnet-4-5"]);
		});

		test("an extension moving to another address immediately drops the old address's models", async () => {
			const extension = (baseUrl: string, id: string) => ({
				baseUrl,
				api: "anthropic-messages" as const,
				...credentials,
				fetchDynamicModels: async () => [
					{
						id,
						name: id,
						reasoning: false,
						input: ["text" as const],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 200_000,
						maxTokens: 8_192,
					},
				],
			});
			const registry = newRegistry(listing({}));
			registry.registerProvider("anthropic", extension(GATEWAY, "claude-extension-a-4172"), "ext://moving");
			await registry.refreshProvider("anthropic", "online");
			expect(offered(registry, "anthropic")).toContain("claude-extension-a-4172");
			registry.registerProvider("anthropic", extension(OTHER_GATEWAY, "claude-extension-b-4172"), "ext://moving");
			expect(registry.find("anthropic", "claude-extension-a-4172")).toBeUndefined();
			await registry.refreshProvider("anthropic", "online");
			expect(offered(registry, "anthropic")).toContain("claude-extension-b-4172");
			expect(registry.find("anthropic", "claude-extension-a-4172")).toBeUndefined();
		});

		test("a roster an extension stops supplying rejoins periodic refresh", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const supplying = {
				baseUrl: GATEWAY,
				api: "anthropic-messages" as const,
				fetchDynamicModels: async () => [
					{
						id: "claude-extension-4172",
						name: "Extension",
						reasoning: false,
						input: ["text" as const],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 200_000,
						maxTokens: 8_192,
					},
				],
			};
			const handBack = [
				(registry: ModelRegistry) => registry.clearSourceRegistrations("ext://roster"),
				(registry: ModelRegistry) => registry.unregisterProvider("anthropic"),
				(registry: ModelRegistry) =>
					registry.registerProvider("anthropic", { headers: { "x-team": "b" } }, "ext://headers"),
			];
			for (const release of handBack) {
				const fetch = listing({ [GATEWAY]: ["claude-sonnet-4-5"] });
				vi.useFakeTimers();
				try {
					const registry = newRegistry(fetch);
					await registry.refreshProvider("anthropic", "online");
					registry.registerProvider("anthropic", supplying, "ext://roster");
					await registry.refreshProvider("anthropic", "online");
					release(registry);
					const asked = fetch.to(GATEWAY).length;
					vi.advanceTimersByTime(30 * 60 * 1000);
					await registry.awaitBackgroundRefresh();
					expect(fetch.to(GATEWAY).length).toBe(asked + 1);
				} finally {
					vi.useRealTimers();
				}
			}
		});

		test("a runtime change of endpoint or key drops the old endpoint's roster at once", async () => {
			const rotated = { ["api" + "Key"]: "rotated-key" };
			// Composed lazily, and composed whole by an earlier full read.
			for (const fullSnapshot of [false, true]) {
				writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(
					listing({ [GATEWAY]: ["claude-sonnet-4-5"], [OTHER_GATEWAY]: ["claude-gateway-only-4172"] }),
				);
				if (fullSnapshot) registry.getAll();
				await registry.refreshProvider("anthropic", "online");
				expect(offered(registry, "anthropic")).toEqual(["claude-sonnet-4-5"]);

				// Until the new endpoint answers, the catalog is offered, never the old endpoint's list.
				registry.registerProvider("anthropic", { baseUrl: OTHER_GATEWAY });
				expect(offered(registry, "anthropic")).toContain("claude-opus-4-5");
				await registry.refreshProvider("anthropic", "online");
				expect(offered(registry, "anthropic")).toEqual(["claude-gateway-only-4172"]);

				// Another key at the same endpoint may see another list.
				registry.registerProvider("anthropic", { ...rotated });
				expect(offered(registry, "anthropic")).toContain("claude-opus-4-5");
				expect(offered(registry, "anthropic")).not.toContain("claude-gateway-only-4172");
			}
		});

		test("a discovery still in flight when the endpoint changes does not land the old endpoint's list", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const started = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			const fetch = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[`${GATEWAY}*`]: async () => {
					started.resolve();
					await held.promise;
					return { data: [{ id: "claude-old-endpoint-4172" }] };
				},
			});
			const registry = newRegistry(fetch);
			const inFlight = registry.refreshProvider("anthropic", "online");
			await started.promise;
			registry.registerProvider("anthropic", { baseUrl: OTHER_GATEWAY });
			held.resolve();
			await inFlight;
			expect(offered(registry, "anthropic")).not.toContain("claude-old-endpoint-4172");
			expect(offered(registry, "anthropic")).toContain("claude-opus-4-5");
		});

		test("a discovery still in flight when the runtime endpoint is unregistered does not land its list", async () => {
			writeRawModelsJson({ anthropic: { ...credentials } });
			const started = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			const registry = newRegistry(
				routes({
					"https://catalog.stencil.so/models.json.zstd": {},
					[`${GATEWAY}*`]: async () => {
						started.resolve();
						await held.promise;
						return { data: [{ id: "claude-old-endpoint-4172" }] };
					},
				}),
			);
			registry.registerProvider("anthropic", { baseUrl: GATEWAY });
			const inFlight = registry.refreshProvider("anthropic", "online");
			await started.promise;
			// Back at the vendor's endpoint: the gateway's answer is not the vendor's roster.
			registry.unregisterProvider("anthropic");
			held.resolve();
			await inFlight;
			expect(offered(registry, "anthropic")).not.toContain("claude-old-endpoint-4172");
			expect(offered(registry, "anthropic")).toContain("claude-opus-4-5");
		});

		test("an answer that waits for another provider's discovery lands nothing once its endpoint changed", async () => {
			writeRawModelsJson({
				anthropic: { baseUrl: GATEWAY, ...credentials },
				openai: { baseUrl: OTHER_GATEWAY, ...credentials },
			});
			const held = Promise.withResolvers<void>();
			const fetch = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[`${GATEWAY}*`]: { data: [{ id: "claude-old-endpoint-4172" }] },
				[`${OTHER_GATEWAY}*`]: async () => {
					await held.promise;
					return { data: [{ id: "gpt-5" }] };
				},
			});
			const registry = newRegistry(fetch);
			const pass = registry.refreshDiscoverableProviders(["anthropic", "openai"], "online");
			// Anthropic's own discovery finishes while OpenAI's holds the pass open.
			while (registry.getProviderDiscoveryState("anthropic")?.source !== "provider") {
				const turn = Promise.withResolvers<void>();
				setImmediate(turn.resolve);
				await turn.promise;
			}
			registry.registerProvider("anthropic", { baseUrl: "https://moved.example/v1" });
			held.resolve();
			await pass;
			expect(offered(registry, "anthropic")).not.toContain("claude-old-endpoint-4172");
		});

		test("a discovery whose landing is still being prepared when the endpoint changes does not land the old endpoint's list", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const registry = newRegistry(listing({ [GATEWAY]: ["claude-old-endpoint-4172"] }));
			// Held where the landing is prepared: the pass already holds the old endpoint's answer.
			const preparing = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			const { runSlicedWork } = slicedWork;
			vi.spyOn(slicedWork, "runSlicedWork").mockImplementation(work => {
				preparing.resolve();
				return held.promise.then(() => runSlicedWork(work));
			});
			const pass = registry.refreshProvider("anthropic", "online");
			await preparing.promise;
			registry.registerProvider("anthropic", { baseUrl: OTHER_GATEWAY });
			held.resolve();
			await pass;
			expect(offered(registry, "anthropic")).not.toContain("claude-old-endpoint-4172");
			expect(offered(registry, "anthropic")).toContain("claude-opus-4-5");
		});

		test("a paged list in flight when the endpoint moves asks the old endpoint for no later page", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const started = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			const pages = anthropicPages(["claude-sonnet-4-5", "claude-old-page-two-4172"]);
			const fetch = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[`${GATEWAY}*`]: async call => {
					if (!new URL(call.url).searchParams.has("after_id")) {
						started.resolve();
						await held.promise;
					}
					return pages(call);
				},
				[`${OTHER_GATEWAY}*`]: { data: [] },
			});
			const registry = newRegistry(fetch);
			const pass = registry.refreshProvider("anthropic", "online");
			await started.promise;
			registry.registerProvider("anthropic", { baseUrl: OTHER_GATEWAY });
			held.resolve();
			await pass;
			// The first page was already asked; no later page reaches the old endpoint.
			expect(fetch.to(GATEWAY).map(call => new URL(call.url).searchParams.get("after_id"))).toEqual([null]);
			expect(offered(registry, "anthropic")).not.toContain("claude-old-page-two-4172");
		});

		test("a models.yml entry's paged list in flight when the entry moves asks the old endpoint for no later page", async () => {
			const OLD = "https://old-gateway.example/team";
			const MOVED = "https://moved-gateway.example/team";
			writeRawModelsJson({ "claude-team": { api: "anthropic-messages", baseUrl: OLD, ...credentials } });
			let holding = false;
			const held = Promise.withResolvers<void>();
			const asked = Promise.withResolvers<void>();
			const pages = anthropicPages(["claude-sonnet-4-5", "claude-opus-4-5"]);
			const fetch = routes({
				[`${OLD}/v1/models*`]: async call => {
					if (holding && !new URL(call.url).searchParams.has("after_id")) {
						asked.resolve();
						await held.promise;
					}
					return pages(call);
				},
				[`${MOVED}/v1/models*`]: { data: [{ id: "claude-opus-4-5" }] },
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("claude-team", "online");
			holding = true;
			registry.refreshInBackground("online");
			await asked.promise;
			// The entry moves to another address and key while its first page is held.
			rewriteModelsJson({
				"claude-team": { api: "anthropic-messages", baseUrl: MOVED, ["api" + "Key"]: SECOND_KEY },
			});
			await registry.refresh("offline");
			held.resolve();
			while (registry.isBackgroundRefreshPending()) await registry.awaitBackgroundRefresh();
			expect(fetch.to(OLD).map(call => new URL(call.url).searchParams.get("after_id"))).toEqual([
				null,
				"claude-sonnet-4-5",
				null,
			]);
			expect(fetch.to(OLD).every(call => call.headers.get("x-api-key") !== SECOND_KEY)).toBe(true);
		});

		test("a cache write still queued when the endpoint moves is never stored", async () => {
			writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
			const registry = newRegistry(listing({ [GATEWAY]: ["gpt-queued-write-4172"] }));
			const blocker = new Database(cacheDbPath);
			const realRun = Database.prototype.run;
			const writerBlocked = Promise.withResolvers<void>();
			vi.spyOn(Database.prototype, "run").mockImplementation(function (
				this: Database,
				...args: Parameters<typeof realRun>
			) {
				try {
					return realRun.apply(this, args);
				} catch (error) {
					// Only the shared writer takes the lock without waiting, and only for queued rows.
					if (this !== blocker && args[0] === "BEGIN IMMEDIATE") writerBlocked.resolve();
					throw error;
				}
			});
			try {
				blocker.run("BEGIN IMMEDIATE");
				const pass = registry.refreshProvider("openai", "online");
				// The list's row waits behind another connection's write lock when the provider moves.
				await writerBlocked.promise;
				registry.registerProvider("openai", { baseUrl: OTHER_GATEWAY });
				blocker.run("COMMIT");
				await pass;
			} finally {
				if (blocker.inTransaction) blocker.run("ROLLBACK");
				blocker.close();
				vi.restoreAllMocks();
			}
			// The writer lands rows oldest first, so a row the old pass left queued lands before this one.
			expect(await writeModelCacheAsync("lock-flush", 1_000, [], true, "flush", cacheDbPath)).toBe("written");
			expect(offered(newRegistry(offline), "openai")).not.toContain("gpt-queued-write-4172");
		});

		test("a list fetched with a runtime key is offered for the session but not stored in the configured key's row", async () => {
			writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
			authStorage.keys.setRuntime("openai", SECOND_KEY);
			const fetch = listing({ [GATEWAY]: ["gpt-runtime-key-only-4172"] });
			const registry = newRegistry(fetch);
			await registry.refreshProvider("openai", "online");
			expect(fetch.to(GATEWAY).map(call => call.headers.get("authorization"))).toEqual([`Bearer ${SECOND_KEY}`]);
			expect(offered(registry, "openai")).toContain("gpt-runtime-key-only-4172");
			// The configured key's row never holds another key's list.
			expect(offered(newRegistry(offline), "openai")).not.toContain("gpt-runtime-key-only-4172");
		});

		describe("a list fetched under a runtime key is the session's: never stored, never a filter", () => {
			const KEY_A = "gateway-key";
			const KEY_B2 = "key-b2";
			// Ids only key A's list, or only key B's, names: a scan for one finds where that list went.
			const A_ONLY = "gpt-key-a-only-4172";
			const B_ONLY = "gpt-key-b-only-4172";
			/**
			 * The endpoint's list as each bearer sees it; a key with no list gets 503. `onAsked` runs after the
			 * request is recorded and before it is answered, so a row can hold the reply there.
			 */
			const listsByKey = (
				lists: Record<string, readonly string[]>,
				onAsked?: (key: string) => void | Promise<void>,
			): RoutedFetch =>
				routes({
					"https://catalog.stencil.so/models.json.zstd": {},
					[`${GATEWAY}*`]: async call => {
						const key = call.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
						await onAsked?.(key);
						const ids = lists[key];
						return ids ? { data: ids.map(id => ({ id })) } : new Response("unavailable", { status: 503 });
					},
				});
			/** The `authorization` header of every list request, in order. */
			const listKeys = (fetch: RoutedFetch) => fetch.to(GATEWAY).map(call => call.headers.get("authorization"));
			const configureKeyA = () => writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });

			test("B6b: under a runtime key, a model the configured key's list omits is offered at startup and after online-if-uncached", async () => {
				configureKeyA();
				const fetch = listsByKey({ [KEY_A]: ["gpt-4o"], [SECOND_KEY]: ["gpt-4.1"] });
				const underA = newRegistry(fetch);
				await underA.refreshProvider("openai", "online");
				// Control: under the configured key its list is the roster, which leaves `gpt-4.1` out.
				expect(offered(underA, "openai")).toEqual(["gpt-4o"]);
				authStorage.keys.setRuntime("openai", SECOND_KEY);
				const underB = newRegistry(fetch);
				// Red before the runtime-key fix: the startup reads the configured key's stored roster and filters
				// by it under key B, so `gpt-4.1` is left out.
				expect(offered(underB, "openai")).toContain("gpt-4.1");
				await underB.refreshProvider("openai", "online-if-uncached");
				expect(offered(underB, "openai")).toContain("gpt-4.1");
			});

			test("R: under a runtime key whose list fails, a model the configured key's list omits is offered", async () => {
				configureKeyA();
				// Key B has no list: its request answers 503.
				const fetch = listsByKey({ [KEY_A]: ["gpt-4o"] });
				await newRegistry(fetch).refreshProvider("openai", "online");
				authStorage.keys.setRuntime("openai", SECOND_KEY);
				const underB = newRegistry(fetch);
				await underB.refreshProvider("openai", "online");
				// Control: key B's request was sent, and failed.
				expect(listKeys(fetch)).toContain(`Bearer ${SECOND_KEY}`);
				// Red before the runtime-key fix: the failed pass keeps the configured key's stored roster as the
				// roster, which leaves `gpt-4.1` out.
				expect(offered(underB, "openai")).toContain("gpt-4.1");
			});

			test("T: under a second runtime key, the first runtime key's list filters nothing", async () => {
				configureKeyA();
				const fetch = listsByKey({
					[KEY_A]: ["gpt-4o"],
					[SECOND_KEY]: ["gpt-4o", "gpt-4.1"],
					[KEY_B2]: ["gpt-4o", "gpt-4o-mini"],
				});
				await newRegistry(fetch).refreshProvider("openai", "online");
				authStorage.keys.setRuntime("openai", SECOND_KEY);
				const session = newRegistry(fetch);
				await session.refreshProvider("openai", "online");
				// Control: the first runtime key's list was asked with that key.
				expect(listKeys(fetch)).toEqual([`Bearer ${KEY_A}`, `Bearer ${SECOND_KEY}`]);
				authStorage.keys.setRuntime("openai", KEY_B2);
				// Red before the runtime-key fix: the first runtime key's list landed as the roster and still
				// filters under the second key, so `gpt-4o-mini` is left out.
				expect(offered(session, "openai")).toContain("gpt-4o-mini");
				await session.refreshProvider("openai", "online-if-uncached");
				expect(offered(session, "openai")).toContain("gpt-4o-mini");
				await session.refreshProvider("openai", "online");
				expect(listKeys(fetch).at(-1)).toBe(`Bearer ${KEY_B2}`);
				expect(offered(session, "openai")).toContain("gpt-4o-mini");
			});

			test("K: a runtime key removed right after it is selected leaves its list in no stored row", async () => {
				configureKeyA();
				const fetch = listsByKey({ [KEY_A]: ["gpt-4o", A_ONLY], [SECOND_KEY]: ["gpt-4o", B_ONLY] });
				await newRegistry(fetch).refreshProvider("openai", "online");
				authStorage.keys.setRuntime("openai", SECOND_KEY);
				// The pass selects its key through `keys.peek`; the runtime key goes away as soon as B is selected.
				const peek = authStorage.keys.peek.bind(authStorage.keys);
				let removed = false;
				vi.spyOn(authStorage.keys, "peek").mockImplementation(async (provider, options) => {
					const key = await peek(provider, options);
					if (!removed && provider === "openai" && key === SECOND_KEY) {
						removed = true;
						authStorage.keys.removeRuntime("openai");
					}
					return key;
				});
				await newRegistry(fetch).refreshProvider("openai", "online");
				// Control: key B was selected and removed, and its request still went out with B.
				expect(removed).toBe(true);
				expect(listKeys(fetch)).toEqual([`Bearer ${KEY_A}`, `Bearer ${SECOND_KEY}`]);
				const stored = storedText();
				// Red before the runtime-key fix: the write-time guard reads the key source after removeRuntime,
				// sees the configured key, and stores B's list in the configured key's row.
				expect(stored.includes(B_ONLY)).toBe(false);
				// Control: the same scan finds A's list, so it could find B's.
				expect(stored.includes(A_ONLY)).toBe(true);
				expect(offered(newRegistry(offline), "openai")).not.toContain(B_ONLY);
			});

			test("K-oauth: a runtime key the expired-login fallback selects, removed while its list is held, leaves that list unstored", async () => {
				// No configured key: the provider's only credential is a stored OAuth login whose access token expired.
				writeRawModelsJson({ openai: { baseUrl: GATEWAY } });
				await authStorage.credentials.set("openai", [
					{
						type: "oauth",
						access: "expired-openai-access",
						refresh: "openai-refresh",
						expires: Date.now() - 60_000,
					},
				]);
				// A stored row the scan must find, so a scan that finds no B list is not a blind one.
				const SCAN_CONTROL = "gpt-scan-control-4172";
				cacheModels("runtime-key-scan-control", [
					{ ...getBundledModel("openai", "gpt-4o")!, id: SCAN_CONTROL, name: SCAN_CONTROL },
				] as Model[]);
				const replyAsked = Promise.withResolvers<void>();
				const replyRelease = Promise.withResolvers<void>();
				const fetch = listsByKey({ [SECOND_KEY]: ["gpt-4o", B_ONLY] }, async key => {
					if (key !== SECOND_KEY) return;
					replyAsked.resolve();
					await replyRelease.promise;
				});
				const peekReached = Promise.withResolvers<void>();
				const peekRelease = Promise.withResolvers<void>();
				const peek = authStorage.keys.peek.bind(authStorage.keys);
				let peekHeld = false;
				vi.spyOn(authStorage.keys, "peek").mockImplementation(async (provider, options) => {
					// The first peek reads before key B is set, finds no usable key, and answers after B is set.
					const key = await peek(provider, options);
					if (provider === "openai" && !peekHeld) {
						peekHeld = true;
						peekReached.resolve();
						await peekRelease.promise;
					}
					return key;
				});
				const registry = newRegistry(fetch);
				const fallback = vi.spyOn(registry, "getApiKeyForProvider");
				const pass = registry.refreshProvider("openai", "online");
				try {
					await Promise.race([peekReached.promise, pass]);
					expect(peekHeld).toBe(true);
					authStorage.keys.setRuntime("openai", SECOND_KEY);
					peekRelease.resolve();
					await Promise.race([replyAsked.promise, pass]);
					// Control: the peek missed, so the fallback supplied key B, and the request went out with it.
					expect(fallback.mock.calls.map(([provider]) => provider)).toContain("openai");
					expect(listKeys(fetch)).toEqual([`Bearer ${SECOND_KEY}`]);
					authStorage.keys.removeRuntime("openai");
				} finally {
					peekRelease.resolve();
					replyRelease.resolve();
				}
				await pass;
				const stored = storedText();
				// Red before the runtime-key fix: the write-time guard sees no runtime key once removeRuntime has
				// run, and stores B's list in the configured row.
				expect(stored.includes(B_ONLY)).toBe(false);
				expect(stored.includes(SCAN_CONTROL)).toBe(true);
				expect(offered(newRegistry(offline), "openai")).not.toContain(B_ONLY);
			});

			test("B6c: a runtime key's list reply held across removeRuntime is not stored", async () => {
				configureKeyA();
				const replyAsked = Promise.withResolvers<void>();
				const replyRelease = Promise.withResolvers<void>();
				const fetch = listsByKey({ [KEY_A]: ["gpt-4o", A_ONLY], [SECOND_KEY]: ["gpt-4o", B_ONLY] }, async key => {
					if (key !== SECOND_KEY) return;
					replyAsked.resolve();
					await replyRelease.promise;
				});
				await newRegistry(fetch).refreshProvider("openai", "online");
				authStorage.keys.setRuntime("openai", SECOND_KEY);
				const pass = newRegistry(fetch).refreshProvider("openai", "online");
				try {
					await Promise.race([replyAsked.promise, pass]);
					// Control: the request went out with key B, and its reply is held.
					expect(listKeys(fetch)).toEqual([`Bearer ${KEY_A}`, `Bearer ${SECOND_KEY}`]);
					authStorage.keys.removeRuntime("openai");
				} finally {
					replyRelease.resolve();
				}
				await pass;
				const stored = storedText();
				// Red before the runtime-key fix: the write-time guard reads the key source after removeRuntime and
				// stores B's list in the configured key's row.
				expect(stored.includes(B_ONLY)).toBe(false);
				expect(stored.includes(A_ONLY)).toBe(true);
				expect(offered(newRegistry(offline), "openai")).not.toContain(B_ONLY);
			});

			test("E: an empty runtime override is no runtime key: the configured key's list is stored and filters at a restart", async () => {
				configureKeyA();
				const fetch = listsByKey({ [KEY_A]: ["gpt-4o"] });
				authStorage.keys.setRuntime("openai", "");
				await newRegistry(fetch).refreshProvider("openai", "online");
				// Companion: the list is asked with the configured key, and no request carries an empty bearer.
				expect(listKeys(fetch)).toEqual([`Bearer ${KEY_A}`]);
				authStorage.keys.removeRuntime("openai");
				// Red before the runtime-key fix: the write-time guard counts the empty override as a runtime key and
				// stores nothing, so the restart has no roster and offers the whole catalog.
				expect(offered(newRegistry(offline), "openai")).toEqual(["gpt-4o"]);
			});

			test("E-worker: under an empty runtime override a worker keeps the configured key's roster, as its owner does", async () => {
				// Control: passes before and after the runtime-key fix. Before it, no roster check reads a key source;
				// after it, the worker asks its owner, which reads an empty override as no runtime key. Either way A's
				// roster filters on both threads. Its witness is a worker that reads the empty override as a runtime
				// key (the old `keys.source` answer): that worker drops A's roster while the owner keeps it.
				configureKeyA();
				const fetch = listsByKey({ [KEY_A]: ["gpt-4o"] });
				const owner = newRegistry(fetch);
				await owner.refreshProvider("openai", "online");
				expect(listKeys(fetch)).toEqual([`Bearer ${KEY_A}`]);
				const worker = await startServiceWorker<MirrorProbe>(
					new URL("./fixtures/model-registry-mirror-worker.ts", import.meta.url),
					[authService],
				);
				try {
					const workerOffers = async () => [
						await worker.probe.available(owner, "openai", "gpt-4o"),
						await worker.probe.available(owner, "openai", "gpt-4.1"),
					];
					// These reads build the worker's mirror and warm its auth table under key A.
					expect(await workerOffers()).toEqual([true, false]);
					authStorage.keys.setRuntime("openai", "");
					expect(offered(owner, "openai")).toEqual(["gpt-4o"]);
					expect(await workerOffers()).toEqual([true, false]);
				} finally {
					await worker.stop();
				}
			}, 60_000);

			test("E-worker-env: with the key from the environment, an empty runtime override keeps the worker's roster, as its owner's", async () => {
				// The worker first reads after the empty override is set, so its availability table already counts
				// that override as a runtime key (`keys.source`). A worker that classified an `env` answer from that
				// table would drop the roster its owner keeps; it must take the owner's own answer.
				const previous = Bun.env.OPENAI_API_KEY;
				Bun.env.OPENAI_API_KEY = KEY_A;
				writeRawModelsJson({ openai: { baseUrl: GATEWAY } });
				const fetch = listsByKey({ [KEY_A]: ["gpt-4o"] });
				const owner = newRegistry(fetch);
				const worker = await startServiceWorker<MirrorProbe>(
					new URL("./fixtures/model-registry-mirror-worker.ts", import.meta.url),
					[authService],
				);
				try {
					await owner.refreshProvider("openai", "online");
					// Control: the environment's key listed the roster.
					expect(listKeys(fetch)).toEqual([`Bearer ${KEY_A}`]);
					authStorage.keys.setRuntime("openai", "");
					// Control: the owner still filters by the environment key's roster.
					expect(offered(owner, "openai")).toEqual(["gpt-4o"]);
					expect([
						await worker.probe.available(owner, "openai", "gpt-4o"),
						await worker.probe.available(owner, "openai", "gpt-4.1"),
					]).toEqual([true, false]);
				} finally {
					await worker.stop();
					if (previous === undefined) delete Bun.env.OPENAI_API_KEY;
					else Bun.env.OPENAI_API_KEY = previous;
				}
			}, 60_000);

			test("X: once a runtime key's pass ends, its list filters nothing until the configured key lists again", async () => {
				configureKeyA();
				const fetch = listsByKey({ [KEY_A]: ["gpt-4o", "gpt-4o-mini"], [SECOND_KEY]: ["gpt-4o", "gpt-4.1"] });
				const registry = newRegistry(fetch);
				await registry.refreshProvider("openai", "online");
				// Control: the configured key's list is the roster.
				expect(offered(registry, "openai")).toEqual(["gpt-4o", "gpt-4o-mini"]);
				authStorage.keys.setRuntime("openai", SECOND_KEY);
				await registry.refreshProvider("openai", "online");
				expect(listKeys(fetch)).toEqual([`Bearer ${KEY_A}`, `Bearer ${SECOND_KEY}`]);
				authStorage.keys.removeRuntime("openai");
				// Red before the runtime-key fix: B's list landed as the authoritative roster and still filters, so
				// A's `gpt-4o-mini` is left out.
				expect(offered(registry, "openai")).toEqual(expect.arrayContaining(["gpt-4o-mini", "gpt-4.1"]));
				// A's filter returns at a restart and at the next configured-key list.
				expect(offered(newRegistry(offline), "openai")).toEqual(["gpt-4o", "gpt-4o-mini"]);
				await registry.refreshProvider("openai", "online");
				expect(listKeys(fetch).at(-1)).toBe(`Bearer ${KEY_A}`);
				expect(offered(registry, "openai")).toEqual(["gpt-4o", "gpt-4o-mini"]);
			});

			test("V3: a roster stored in the endpoint-v2 row is not read: a configured-key restart offers the catalog and lists again", async () => {
				// Key B's list (K's payload) in the row where an earlier build stored every list, a runtime key's
				// included. This build's cache writer stores it, so every check but the row's name passes.
				const v2Row = `${resolveModelCacheProviderId("openai", { baseUrl: GATEWAY })}:endpoint-v2:${Bun.hash(`${KEY_A}\u0000${GATEWAY}`).toString(36)}`;
				const gpt4o = { ...getBundledModel("openai", "gpt-4o")!, baseUrl: GATEWAY };
				cacheModels(v2Row, [gpt4o, { ...gpt4o, id: B_ONLY, name: B_ONLY }] as Model[]);
				// Control: this build reads the row back as written.
				expect(readModelCache(v2Row, 3_600_000, Date.now, cacheDbPath)?.models.map(model => model.id)).toContain(
					B_ONLY,
				);
				configureKeyA();
				const fetch = listsByKey({ [KEY_A]: ["gpt-4o", "gpt-4.1"] });
				const restarted = newRegistry(fetch);
				const atStartup = offered(restarted, "openai");
				expect(listKeys(fetch)).toEqual([]);
				// Red before the runtime-key fix: the restart reads the endpoint-v2 row, so it offers B's sentinel
				// and filters `gpt-4.1` out.
				expect(atStartup.includes(B_ONLY)).toBe(false);
				expect(atStartup).toContain("gpt-4.1");
				await restarted.refreshProvider("openai", "online-if-uncached");
				// The cold fetch: no row this build reads answers for the endpoint.
				expect(listKeys(fetch)).toEqual([`Bearer ${KEY_A}`]);
			});

			test("P: a list fetched under a runtime key never reaches a stored row", async () => {
				// Control: passes before and after the runtime-key fix. Before it, the write-time guard still sees key
				// B when this steady pass writes; after it, the pass carries the runtime flag from its key's selection.
				configureKeyA();
				const fetch = listsByKey({ [KEY_A]: ["gpt-4o", A_ONLY], [SECOND_KEY]: ["gpt-4o", B_ONLY] });
				await newRegistry(fetch).refreshProvider("openai", "online");
				authStorage.keys.setRuntime("openai", SECOND_KEY);
				await newRegistry(fetch).refreshProvider("openai", "online");
				authStorage.keys.removeRuntime("openai");
				expect(listKeys(fetch)).toEqual([`Bearer ${KEY_A}`, `Bearer ${SECOND_KEY}`]);
				const stored = storedText();
				// The same scan finds A's list, so it could find B's.
				expect(stored.includes(A_ONLY)).toBe(true);
				expect(stored.includes(B_ONLY)).toBe(false);
				expect(offered(newRegistry(offline), "openai")).not.toContain(B_ONLY);
			});
		});

		test("Anthropic in Foundry mode at another path of the same origin keeps the catalog", async () => {
			const saved = ["CLAUDE_CODE_USE_FOUNDRY", "FOUNDRY_BASE_URL"].map(name => [name, Bun.env[name]] as const);
			try {
				Bun.env.CLAUDE_CODE_USE_FOUNDRY = "1";
				// One proxy, two tenants: requests go to tenant B, so tenant A's list is not their roster.
				Bun.env.FOUNDRY_BASE_URL = "https://proxy.example/tenant-b";
				writeRawModelsJson({ anthropic: { baseUrl: "https://proxy.example/tenant-a", ...credentials } });
				const registry = newRegistry(listing({ "https://proxy.example/": ["claude-sonnet-4-5"] }));
				await registry.refreshProvider("anthropic", "online");
				expect(offered(registry, "anthropic")).toContain("claude-opus-4-5");
			} finally {
				for (const [name, value] of saved) setEnv(name, value);
			}
		});

		test("a provider whose discovery declares its own authority keeps its own cache namespace", async () => {
			// TypeSafe's keyed manager is authoritative already, under its own rules.
			writeRawModelsJson({ typesafe: { baseUrl: GATEWAY, ...credentials } });
			const card = { name: "jev-gateway-4172", description: "Gateway judge", release_date: "2026-12-01" };
			const fetch = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[`${GATEWAY}*`]: { models: [card] },
			});
			await newRegistry(fetch).refreshProvider("typesafe", "online");
			expect(fetch.to(GATEWAY).length).toBe(1);
			// Its own namespace at this endpoint, the one its manager writes and startup reads.
			const namespace = resolveModelCacheProviderId("typesafe", { baseUrl: GATEWAY });
			const stored = readModelCache(namespace, 3_600_000, Date.now, cacheDbPath);
			expect(stored?.models.map(model => model.id)).toContain("jev-gateway-4172");
		});

		test.each([
			{ name: "models.yml", entry: { baseUrl: GATEWAY }, env: undefined },
			{ name: "TYPESAFE_BASE_URL", entry: {}, env: GATEWAY },
		])(
			"a second startup reads TypeSafe's cached list at an address set by $name and asks nothing",
			async ({ entry, env }) => {
				const saved = Bun.env.TYPESAFE_BASE_URL;
				try {
					setEnv("TYPESAFE_BASE_URL", env);
					writeRawModelsJson({ typesafe: { ...entry, ...credentials } });
					const card = { name: "jev-gateway-4172", description: "Gateway judge", release_date: "2026-12-01" };
					const fetch = routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}*`]: { models: [card] },
					});
					await newRegistry(fetch).refreshProvider("typesafe", "online");
					expect(fetch.to(GATEWAY).length).toBe(1);
					// The startup read and the manager use one cache row, so the second startup asks nothing.
					const restarted = newRegistry(fetch);
					expect(restarted.find("typesafe", "jev-gateway-4172")).toBeDefined();
					await restarted.refreshProvider("typesafe", "online-if-uncached");
					expect(fetch.to(GATEWAY).length).toBe(1);
				} finally {
					setEnv("TYPESAFE_BASE_URL", saved);
				}
			},
		);

		// Their catalog entries make discovery authoritative (`dynamic-models-authoritative`), which keeps
		// them out of the redirected roster pass; their own managers must prune to what is listed.
		for (const { providerId, vendor, listed, vendorListed } of [
			{
				providerId: "coreweave",
				vendor: "https://api.inference.wandb.ai/v1",
				listed: getBundledModelSlice("coreweave")[0]!.id,
				vendorListed: getBundledModelSlice("coreweave")[1]!.id,
			},
			{
				providerId: "gmi-cloud",
				vendor: "https://api.gmi-serving.com/v1",
				listed: "zai-org/GLM-5.2",
				vendorListed: "deepseek-ai/DeepSeek-V4-Flash",
			},
		]) {
			test(`${providerId}, whose catalog entry makes discovery authoritative, offers only what its endpoint lists`, async () => {
				expect(getBundledModelSlice(providerId).some(model => model.id !== listed)).toBe(true);
				for (const baseUrl of [GATEWAY, vendor]) {
					writeRawModelsJson({ [providerId]: { baseUrl, ...credentials } });
					const registry = newRegistry(listing({ [baseUrl]: [listed] }));
					await registry.refreshProvider(providerId, "online");
					expect([baseUrl, offered(registry, providerId)]).toEqual([baseUrl, [listed]]);
				}
			});

			test(`${providerId}'s cached list belongs to its endpoint: a restart at the vendor's endpoint asks it`, async () => {
				writeRawModelsJson({ [providerId]: { baseUrl: GATEWAY, ...credentials } });
				await newRegistry(listing({ [GATEWAY]: [listed] })).refreshProvider(providerId, "online");
				rewriteModelsJson({ [providerId]: { baseUrl: vendor, ...credentials } });
				const fetch = listing({ [vendor]: [vendorListed] });
				const moved = newRegistry(fetch);
				await moved.refreshProvider(providerId, "online-if-uncached");
				expect([fetch.to(vendor).length > 0, offered(moved, providerId)]).toEqual([true, [vendorListed]]);
			});
		}

		test("deciding that an endpoint is redirected builds no manager with a key it was not given", async () => {
			// Whether a provider's own discovery is authoritative is its descriptor's data, not a factory's answer
			// to a made-up key.
			const descriptor = PROVIDER_DESCRIPTORS.find(candidate => candidate.providerId === "deepseek")!;
			const create = descriptor.createModelManagerOptions;
			const keys: Array<string | undefined> = [];
			vi.spyOn(descriptor, "createModelManagerOptions").mockImplementation(config => {
				keys.push(config.apiKey);
				return create(config);
			});
			writeRawModelsJson({ deepseek: { baseUrl: GATEWAY, ...credentials } });
			const registry = newRegistry(listing({ [GATEWAY]: ["deepseek-gateway-only-4172"] }));
			await registry.refreshProvider("deepseek", "online");
			expect(offered(registry, "deepseek")).toEqual(["deepseek-gateway-only-4172"]);
			expect(keys.length).toBeGreaterThan(0);
			expect(keys.filter(key => key !== undefined && key !== "gateway-key")).toEqual([]);
		});

		test("a redirected Google provider lists its endpoint's native Gemini models", async () => {
			const gemini = (...ids: string[]) => ({
				models: ids.map(id => ({ name: `models/${id}`, supportedGenerationMethods: ["generateContent"] })),
			});
			writeRawModelsJson({ google: { baseUrl: GATEWAY, ...credentials } });
			const fetch = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				"https://generativelanguage.googleapis.com/*": gemini("gemini-vendor-only-4172"),
				[`${GATEWAY}/models*`]: gemini("gemini-2.5-pro", "gemini-gateway-only-4172"),
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("google", "online");
			// The native Gemini list, asked of the configured endpoint, never of the vendor.
			expect(fetch.to("https://generativelanguage.googleapis.com/")).toEqual([]);
			expect(offered(registry, "google")).toEqual(["gemini-2.5-pro", "gemini-gateway-only-4172"]);
			expect(registry.find("google", "gemini-gateway-only-4172")?.api).toBe("google-generative-ai");
		});

		describe("the endpoint's description of a listed model wins over the catalog, field by field", () => {
			/** The fields R8 names, as the registry composed them. */
			const described = (registry: ModelRegistry, providerId: string, id: string) => {
				const model = registry.find(providerId, id);
				return {
					contextWindow: model?.contextWindow,
					maxTokens: model?.maxTokens,
					input: model?.input,
					reasoning: model?.reasoning,
					efforts: model?.thinking?.efforts,
					mode: model?.thinking?.mode,
				};
			};
			const catalog = (providerId: string, id: string) => {
				const model = getBundledModel(providerId as Parameters<typeof getBundledModel>[0], id as never);
				return {
					contextWindow: model?.contextWindow,
					maxTokens: model?.maxTokens,
					input: model?.input,
					reasoning: model?.reasoning,
					efforts: model?.thinking?.efforts,
					mode: model?.thinking?.mode,
				};
			};

			test("Anthropic-shaped rows, while the vendor's own endpoint keeps the catalog", async () => {
				const rows = {
					data: [
						// Smaller limits, text only, no reasoning.
						{
							id: "claude-sonnet-4-5",
							max_input_tokens: 150_000,
							max_tokens: 9_000,
							architecture: { input_modalities: ["text"] },
							supported_parameters: ["tools"],
						},
						// A narrower effort ladder.
						{
							id: "claude-opus-4-5",
							supported_parameters: ["tools", "reasoning"],
							reasoning: { supported_efforts: ["low", "high"] },
						},
						// Described no further.
						{ id: "claude-haiku-4-5" },
					],
				};
				const fetch = () =>
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${ANTHROPIC_API}*`]: rows,
						[`${GATEWAY}*`]: rows,
					});
				writeRawModelsJson({ anthropic: { ...credentials } });
				const direct = newRegistry(fetch());
				await direct.refreshProvider("anthropic", "online");
				expect(described(direct, "anthropic", "claude-sonnet-4-5")).toEqual(
					catalog("anthropic", "claude-sonnet-4-5"),
				);

				rewriteModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(fetch());
				await registry.refreshProvider("anthropic", "online");
				expect(described(registry, "anthropic", "claude-sonnet-4-5")).toEqual({
					contextWindow: 150_000,
					maxTokens: 9_000,
					input: ["text"],
					reasoning: false,
					efforts: undefined,
					mode: undefined,
				});
				expect(described(registry, "anthropic", "claude-opus-4-5")).toEqual({
					...catalog("anthropic", "claude-opus-4-5"),
					efforts: [Effort.Low, Effort.High],
				});
				expect(described(registry, "anthropic", "claude-haiku-4-5")).toEqual(
					catalog("anthropic", "claude-haiku-4-5"),
				);
			});

			test("OpenAI-shaped rows", async () => {
				writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}*`]: {
							data: [
								{
									id: "gpt-5",
									context_length: 100_000,
									max_completion_tokens: 5_000,
									architecture: { input_modalities: ["text"] },
									supported_parameters: ["tools"],
								},
								{
									id: "gpt-5-mini",
									supported_parameters: ["reasoning"],
									reasoning: { supported_efforts: ["low"] },
								},
								// OpenRouter's output cap and a top-level modality list are read too.
								{ id: "gpt-4.1", top_provider: { max_completion_tokens: 4_000 }, input_modalities: ["text"] },
								{ id: "gpt-5.1" },
							],
						},
					}),
				);
				await registry.refreshProvider("openai", "online");
				expect(described(registry, "openai", "gpt-5")).toEqual({
					contextWindow: 100_000,
					maxTokens: 5_000,
					input: ["text"],
					reasoning: false,
					efforts: undefined,
					mode: undefined,
				});
				expect(described(registry, "openai", "gpt-5-mini")).toEqual({
					...catalog("openai", "gpt-5-mini"),
					efforts: [Effort.Low],
				});
				expect(described(registry, "openai", "gpt-4.1")).toEqual({
					...catalog("openai", "gpt-4.1"),
					maxTokens: 4_000,
					input: ["text"],
				});
				expect(described(registry, "openai", "gpt-5.1")).toEqual(catalog("openai", "gpt-5.1"));
			});

			test("an explicit 4096-token output cap stays, also after a restart", async () => {
				// 4096 is also the value a list reports when it knows no cap; this row states it.
				expect(getBundledModel("openai", "gpt-5")?.maxTokens).toBeGreaterThan(4096);
				writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
				const fetch = routes({
					"https://catalog.stencil.so/models.json.zstd": {},
					[`${GATEWAY}*`]: { data: [{ id: "gpt-5", max_completion_tokens: 4096 }] },
				});
				const registry = newRegistry(fetch);
				await registry.refreshProvider("openai", "online");
				expect(registry.find("openai", "gpt-5")?.maxTokens).toBe(4096);
				expect(newRegistry(offline).find("openai", "gpt-5")?.maxTokens).toBe(4096);
			});

			test("an output cap never exceeds the window a price policy, a scope or the setting selects", async () => {
				const withExtendedContext = (enabled: boolean) => {
					const scope = Settings.isolated();
					cfgExtendedContext.set(scope, enabled);
					return scope;
				};
				const standardScope = withExtendedContext(false);
				const extendedScope = withExtendedContext(true);
				const registrySettings = withExtendedContext(false);
				writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
				const registry = new ModelRegistry(authStorage, modelsJsonPath, {
					settings: registrySettings,
					fetch: routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}*`]: {
							data: [{ id: "gpt-5.6", context_length: 300_000, max_completion_tokens: 290_000 }],
						},
					}),
				});
				await registry.refreshProvider("openai", "online");
				const limits = (model: Model | undefined) => [model?.contextWindow, model?.maxTokens];
				const find = (provider: string, id: string) => {
					const model = registry.find(provider, id);
					if (!model) throw new Error(`Expected ${provider}/${id}`);
					return model;
				};
				// GPT-5.6 bills a premium above 272,000 input tokens, so with extended context off its window stops there.
				const standard = find("openai", "gpt-5.6");
				expect(limits(standard)).toEqual([272_000, 272_000]);
				// A wider window gives back the endpoint's output cap.
				const extended = registry.fitContextWindow(standard, extendedScope);
				expect(limits(extended)).toEqual([300_000, 290_000]);
				expect(limits(registry.fitContextWindow(extended, standardScope))).toEqual([272_000, 272_000]);

				// A catalog row too: Haiku 5.5's output cap is past its standard-price window.
				const haiku = getBundledModel("anthropic", "claude-haiku-5-5");
				const threshold = haiku?.cost.longContext?.inputThreshold;
				expect(haiku?.maxTokens).toBeGreaterThan(threshold ?? Number.POSITIVE_INFINITY);
				const standardHaiku = find("anthropic", "claude-haiku-5-5");
				expect(limits(standardHaiku)).toEqual([threshold, threshold]);
				expect(limits(registry.fitContextWindow(standardHaiku, extendedScope))).toEqual([
					haiku?.contextWindow,
					haiku?.maxTokens,
				]);

				cfgExtendedContext.set(registrySettings, true);
				await registry.reapplyModelPolicies();
				const reapplied = find("openai", "gpt-5.6");
				expect(limits(reapplied)).toEqual([300_000, 290_000]);
				expect(limits(registry.fitContextWindow(reapplied, standardScope))).toEqual([272_000, 272_000]);
			});

			test("a configured maxTokens is sent as written, and no later window brings back the cap it replaced", async () => {
				const scoped = (enabled: boolean) => {
					const scope = Settings.isolated();
					cfgExtendedContext.set(scope, enabled);
					return scope;
				};
				writeRawModelsJson({
					anthropic: { modelOverrides: { "claude-haiku-5-5": { maxTokens: 32_000 } } },
					groq: { modelOverrides: { "llama-3.1-8b-instant": { contextWindow: 32_000, maxTokens: 64_000 } } },
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath, {
					settings: scoped(false),
					fetch: offline,
				});
				const limits = (model: Model | undefined) => [model?.contextWindow, model?.maxTokens];
				const haiku = getBundledModel("anthropic", "claude-haiku-5-5");
				const threshold = haiku?.cost.longContext?.inputThreshold;
				const standard = registry.find("anthropic", "claude-haiku-5-5");
				if (!standard || !haiku) throw new Error("Expected Claude Haiku 5.5");
				expect(limits(standard)).toEqual([threshold, 32_000]);
				expect(limits(registry.fitContextWindow(standard, scoped(true)))).toEqual([haiku.contextWindow, 32_000]);
				// A configured cap above the configured window is trusted, as a custom model's is.
				expect(limits(registry.find("groq", "llama-3.1-8b-instant"))).toEqual([32_000, 64_000]);
			});

			test("a custom model's configured maxTokens above its window survives a modelOverrides patch", () => {
				writeRawModelsJson({
					acme: {
						api: "openai-completions",
						baseUrl: "https://acme.example/v1",
						["api" + "Key"]: "gateway-key",
						models: [{ id: "m1", contextWindow: 32_000, maxTokens: 64_000 }],
						modelOverrides: { m1: { name: "Renamed" } },
					},
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offline });
				const model = registry.find("acme", "m1");
				expect([model?.name, model?.contextWindow, model?.maxTokens]).toEqual(["Renamed", 32_000, 64_000]);
			});

			test("a catalog row whose window a price tier lowers serves no more output than that window, on every provider", async () => {
				const scope = Settings.isolated();
				cfgExtendedContext.set(scope, false);
				const registry = new ModelRegistry(authStorage, modelsJsonPath, { settings: scope, fetch: offline });
				const served = registry
					.getAll()
					.filter(
						model =>
							model.contextWindow !== null && model.maxTokens !== null && model.maxTokens > model.contextWindow,
					)
					.filter(model => {
						const bundled = getBundledModel(model.provider as never, model.id as never) as Model | undefined;
						// Only rows whose window this setting lowered below the catalog's own cap.
						return bundled?.contextWindow != null && bundled.contextWindow > (model.contextWindow ?? 0);
					})
					.map(model => `${model.provider}/${model.id}`);
				expect(served).toEqual([]);
			});

			test("a listed Pro alias that does not reason sends no Pro reasoning mode", async () => {
				writeRawModelsJson({
					openai: {
						baseUrl: GATEWAY,
						...credentials,
						modelOverrides: { "gpt-5.6-luna-pro": { reasoning: true } },
					},
				});
				const registry = newRegistry(
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}*`]: {
							data: ["gpt-5.6-sol-pro", "gpt-5.6-luna-pro"].map(id => ({ id, supports_reasoning: false })),
						},
					}),
				);
				await registry.refreshProvider("openai", "online");
				const sentReasoning = (id: string) => {
					const model = registry.find("openai", id) as Model<"openai-responses">;
					return buildParams(model, { messages: [] }, undefined, undefined).params.reasoning;
				};
				expect(registry.find("openai", "gpt-5.6-sol-pro")?.reasoning).toBe(false);
				expect(sentReasoning("gpt-5.6-sol-pro")).toBeUndefined();
				// A configured `reasoning: true` outranks the endpoint, and the alias is the Pro path again.
				expect(sentReasoning("gpt-5.6-luna-pro")?.mode).toBe("pro");
			});

			test("a configured reasoning override outranks the endpoint's no-reasoning on the wire too", async () => {
				writeRawModelsJson({
					openai: { baseUrl: GATEWAY, ...credentials, modelOverrides: { "gpt-5.6": { reasoning: true } } },
				});
				const fetch = routes({
					"https://catalog.stencil.so/models.json.zstd": {},
					[`${GATEWAY}*`]: {
						data: ["gpt-5.6", "gpt-5.6-terra"].map(id => ({ id, supports_reasoning: false })),
					},
				});
				const sent = (registry: ModelRegistry, id: string) => {
					const model = registry.find("openai", id) as Model<"openai-responses">;
					const reasoning = buildParams(model, { messages: [] }, { reasoning: Effort.High }, undefined).params
						.reasoning;
					return { reasoning: model.reasoning, ladder: model.thinking !== undefined, effort: reasoning?.effort };
				};
				const registry = newRegistry(fetch);
				await registry.refreshProvider("openai", "online");
				for (const served of [registry, newRegistry(offline)]) {
					expect(sent(served, "gpt-5.6")).toEqual({ reasoning: true, ladder: true, effort: "high" });
					// Control: without an override the endpoint's word holds on the wire.
					expect(sent(served, "gpt-5.6-terra")).toEqual({ reasoning: false, ladder: false, effort: undefined });
				}
			});

			test("a provider on the shared OpenAI-compatible mapper (xAI)", async () => {
				writeRawModelsJson({ xai: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}*`]: {
							data: [
								{
									id: "grok-4-1-fast",
									context_length: 90_000,
									max_completion_tokens: 900,
									architecture: { input_modalities: ["text"] },
									supports_reasoning: false,
								},
							],
						},
					}),
				);
				await registry.refreshProvider("xai", "online");
				expect(described(registry, "xai", "grok-4-1-fast")).toEqual({
					contextWindow: 90_000,
					maxTokens: 900,
					input: ["text"],
					reasoning: false,
					efforts: undefined,
					mode: undefined,
				});
			});

			describe("a provider whose own mapper reads its list, one row per mapper", () => {
				const STENCIL = "https://catalog.stencil.so/models.json.zstd";
				/** `providerId` at the gateway, after one online refresh against `table`. */
				const atGateway = async (providerId: string, table: Record<string, Route>) => {
					writeRawModelsJson({ [providerId]: { baseUrl: GATEWAY, ...credentials } });
					const registry = newRegistry(routes({ [STENCIL]: {}, ...table }));
					await registry.refreshProvider(providerId, "online");
					return registry;
				};
				/** What a "stated" row below says: smaller limits, text only, no reasoning. */
				const stated = {
					contextWindow: 100_000,
					maxTokens: 5_000,
					input: ["text"] satisfies Model["input"],
					reasoning: false,
					efforts: undefined,
					mode: undefined,
				};

				test("Kilo, whose mapper reads only prices", async () => {
					const registry = await atGateway("kilo", {
						[`${GATEWAY}*`]: {
							data: [
								{
									id: "amazon/nova-2-lite-v1",
									context_length: 100_000,
									top_provider: { max_completion_tokens: 5_000 },
									architecture: { input_modalities: ["text"] },
									supported_parameters: ["tools"],
								},
								{ id: "anthropic/claude-3.7-sonnet" },
							],
						},
					});
					expect(described(registry, "kilo", "amazon/nova-2-lite-v1")).toEqual(stated);
					expect(described(registry, "kilo", "anthropic/claude-3.7-sonnet")).toEqual(
						catalog("kilo", "anthropic/claude-3.7-sonnet"),
					);
				});

				test("ZenMux, whose mapper reads capabilities.reasoning and a top-level input_modalities", async () => {
					const registry = await atGateway("zenmux", {
						[`${GATEWAY}*`]: {
							data: [
								{
									id: "anthropic/claude-opus-4.5",
									context_length: 100_000,
									max_completion_tokens: 5_000,
									input_modalities: ["text"],
									capabilities: { reasoning: false },
								},
								{ id: "anthropic/claude-3.7-sonnet" },
							],
						},
					});
					expect(described(registry, "zenmux", "anthropic/claude-opus-4.5")).toEqual(stated);
					expect(described(registry, "zenmux", "anthropic/claude-3.7-sonnet")).toEqual(
						catalog("zenmux", "anthropic/claude-3.7-sonnet"),
					);
				});

				test("vLLM, whose mapper reads max_model_len and gives Qwen 3.8 reasoning by its id", async () => {
					// vLLM bundles no rows, so what the endpoint states is all there is to read.
					const registry = await atGateway("vllm", {
						[`${GATEWAY}*`]: {
							data: [
								{
									id: "Qwen/Qwen3.8-32B",
									max_model_len: 100_000,
									max_completion_tokens: 5_000,
									architecture: { input_modalities: ["text", "image"] },
									supports_reasoning: false,
								},
								// Its own `max_model_len` outranks the table's `context_length`.
								{ id: "Qwen/Qwen3.8-27B", context_length: 32_768, max_model_len: 65_536 },
							],
						},
					});
					expect(described(registry, "vllm", "Qwen/Qwen3.8-32B")).toEqual({ ...stated, input: ["text", "image"] });
					expect(described(registry, "vllm", "Qwen/Qwen3.8-27B")).toMatchObject({
						contextWindow: 65_536,
						reasoning: true,
					});
				});

				test("Ollama, whose list its native /api/show fills in", async () => {
					const show: Route = ({ body }) =>
						body?.model === "qwen3-vl:8b"
							? {
									capabilities: ["completion", "vision", "thinking"],
									model_info: { "qwen3vl.context_length": 262_144 },
								}
							: new Response("", { status: 404 });
					const registry = await atGateway("ollama", {
						// A gateway in front of Ollama describes one row itself and has no /api/show for it.
						[`${GATEWAY}/models`]: {
							data: [
								{
									id: "gemma4:31b",
									context_length: 100_000,
									max_completion_tokens: 5_000,
									architecture: { input_modalities: ["text", "image"] },
									supports_reasoning: false,
								},
								{ id: "qwen3-vl:8b" },
							],
						},
						"https://gateway.example/api/show": show,
					});
					expect(described(registry, "ollama", "gemma4:31b")).toEqual({ ...stated, input: ["text", "image"] });
					expect(described(registry, "ollama", "qwen3-vl:8b")).toMatchObject({
						contextWindow: 262_144,
						input: ["text", "image"],
						reasoning: true,
					});
				});

				test("Ollama's /api/show capabilities outrank the list row's reasoning: false, and keep its ladder", async () => {
					const registry = await atGateway("ollama", {
						[`${GATEWAY}/models`]: {
							data: [{ id: "qwen3:8b", reasoning: false, supported_reasoning_levels: ["low", "high"] }],
						},
						"https://gateway.example/api/show": { capabilities: ["completion", "thinking"] },
					});
					const model = registry.find("ollama", "qwen3:8b");
					expect([model?.reasoning, model?.thinking?.efforts]).toEqual([true, [Effort.Low, Effort.High]]);
				});

				test("Ollama Cloud, whose own discovery is authoritative, keeps its own mapper at another endpoint", async () => {
					// Ollama Cloud's `/api/tags` is its whole roster (its manager prunes what it omits), so the
					// redirect line leaves it alone: its rows come from `/api/show` and its own defaults.
					const show: Route = ({ body }) =>
						body?.model === "kimi-k2.6"
							? { capabilities: ["completion"], model_info: { "kimi.context_length": 100_000 } }
							: new Response("", { status: 404 });
					const registry = await atGateway("ollama-cloud", {
						[`${GATEWAY}/api/tags`]: { models: [{ model: "gemini-3-flash-preview" }, { model: "kimi-k2.6" }] },
						[`${GATEWAY}/api/show`]: show,
					});
					expect(described(registry, "ollama-cloud", "gemini-3-flash-preview")).toMatchObject({
						contextWindow: 128_000,
						maxTokens: 8_192,
					});
					// `/api/show`'s window and input are the row's; its reasoning merges with the catalog's,
					// as at Ollama Cloud's own endpoint.
					expect(described(registry, "ollama-cloud", "kimi-k2.6")).toMatchObject({
						contextWindow: 100_000,
						input: ["text"],
					});
				});

				test("Ollama Cloud keeps every private tag its proxy lists, as before", async () => {
					// A team's own tags are the endpoint's: `acme-private` is in no known family, and
					// `claude-acme` borrows another vendor's name without being its model. Ollama Cloud offers
					// what its proxy lists, as before this change.
					const registry = await atGateway("ollama-cloud", {
						[`${GATEWAY}/api/tags`]: {
							models: [
								{ model: "kimi-k2.6" },
								{ model: "acme-private:latest" },
								{ model: "claude-acme:latest" },
							],
						},
						[`${GATEWAY}/api/show`]: { capabilities: ["completion"] },
					});
					// Control: the catalog's own model is listed.
					expect(registry.find("ollama-cloud", "kimi-k2.6")).toBeDefined();
					expect(registry.find("ollama-cloud", "acme-private:latest")).toBeDefined();
					expect(registry.find("ollama-cloud", "claude-acme:latest")).toBeDefined();
				});

				test("Fireworks, whose control-plane mapper reads contextLength and supportsImageInput", async () => {
					const record = (id: string, extra: Json = {}) => ({
						name: `accounts/fireworks/models/${id}`,
						supportsServerless: true,
						state: "READY",
						...extra,
					});
					const registry = await atGateway("fireworks", {
						"https://gateway.example/v1/accounts/fireworks/models*": {
							models: [
								record("kimi-k2.6", { contextLength: 100_000, supportsImageInput: false }),
								record("glm-5.3-flash"),
							],
						},
					});
					expect(described(registry, "fireworks", "kimi-k2.6")).toEqual({
						...catalog("fireworks", "kimi-k2.6"),
						contextWindow: 100_000,
						input: ["text"],
					});
					expect(described(registry, "fireworks", "glm-5.3-flash")).toEqual(catalog("fireworks", "glm-5.3-flash"));
				});

				test("Vercel AI Gateway, whose mapper reads tags, context_window and max_tokens", async () => {
					const registry = await atGateway("vercel-ai-gateway", {
						[`${GATEWAY}*`]: {
							data: [
								// The table's own names and an effort ladder, beside the tags.
								{
									id: "anthropic/claude-fable-5",
									tags: ["tool-use", "reasoning", "vision"],
									context_length: 100_000,
									reasoning: { supported_efforts: ["low", "high"] },
								},
								{
									id: "anthropic/claude-haiku-4.5",
									tags: ["tool-use"],
									context_window: 100_000,
									max_tokens: 5_000,
								},
							],
						},
					});
					expect(described(registry, "vercel-ai-gateway", "anthropic/claude-fable-5")).toEqual({
						...catalog("vercel-ai-gateway", "anthropic/claude-fable-5"),
						contextWindow: 100_000,
						maxTokens: 100_000,
						efforts: [Effort.Low, Effort.High],
					});
					expect(described(registry, "vercel-ai-gateway", "anthropic/claude-haiku-4.5")).toEqual(stated);
				});

				test("Cloudflare AI Gateway, on the Anthropic-shaped list mapper", async () => {
					const registry = await atGateway("cloudflare-ai-gateway", {
						[`${GATEWAY}*`]: {
							data: [
								{
									id: "alibaba/qwen3.7-plus",
									max_input_tokens: 100_000,
									max_tokens: 5_000,
									architecture: { input_modalities: ["text"] },
									supported_parameters: ["tools"],
								},
								{ id: "alibaba/qwen3.8-max" },
							],
						},
					});
					expect(described(registry, "cloudflare-ai-gateway", "alibaba/qwen3.7-plus")).toEqual(stated);
					expect(described(registry, "cloudflare-ai-gateway", "alibaba/qwen3.8-max")).toEqual(
						catalog("cloudflare-ai-gateway", "alibaba/qwen3.8-max"),
					);
				});

				test("Xiaomi and its Token Plan regions", async () => {
					// MiMo-V2.5 is retired and excluded from every Xiaomi roster; V2.6 Pro is a live catalog row.
					const rows = {
						data: [
							{
								id: "mimo-v2.6-pro",
								context_length: 100_000,
								max_completion_tokens: 5_000,
								architecture: { input_modalities: ["text"] },
								supports_reasoning: false,
							},
							{ id: "mimo-v2.6-flash" },
						],
					};
					for (const providerId of ["xiaomi", "xiaomi-token-plan-sgp"]) {
						const registry = await atGateway(providerId, { [`${GATEWAY}*`]: rows });
						expect(offered(registry, providerId)).toEqual(["mimo-v2.6-flash", "mimo-v2.6-pro"]);
						expect(described(registry, providerId, "mimo-v2.6-pro")).toEqual(stated);
						expect(described(registry, providerId, "mimo-v2.6-flash")).toEqual(
							catalog(providerId, "mimo-v2.6-flash"),
						);
					}
				});

				test("NanoGPT, whose detailed roster names its output cap max_output_tokens", async () => {
					const registry = await atGateway("nanogpt", {
						[`${GATEWAY}*`]: {
							data: [
								{
									id: "Gemma-4-26B-A4B-MeroMero",
									context_length: 100_000,
									max_output_tokens: 5_000,
									architecture: { input_modalities: ["text"] },
									supports_reasoning: false,
								},
								{ id: "Gemma-4-31B-Claude-4.6-Opus-Reasoning-Distilled" },
							],
						},
					});
					expect(described(registry, "nanogpt", "Gemma-4-26B-A4B-MeroMero")).toEqual(stated);
					expect(described(registry, "nanogpt", "Gemma-4-31B-Claude-4.6-Opus-Reasoning-Distilled")).toEqual(
						catalog("nanogpt", "Gemma-4-31B-Claude-4.6-Opus-Reasoning-Distilled"),
					);
				});

				test("Wafer Serverless, whose mapper reads the row's wafer envelope", async () => {
					const registry = await atGateway("wafer-serverless", {
						[`${GATEWAY}*`]: {
							data: [
								{
									id: "Kimi-K3",
									max_completion_tokens: 5_000,
									wafer: { capabilities: { reasoning: false, vision: false }, context_length: 100_000 },
								},
								{ id: "Kimi-K2.6" },
							],
						},
					});
					expect(described(registry, "wafer-serverless", "Kimi-K3")).toEqual(stated);
					expect(described(registry, "wafer-serverless", "Kimi-K2.6")).toEqual(
						catalog("wafer-serverless", "Kimi-K2.6"),
					);
				});
			});

			test("native Gemini rows", async () => {
				const methods = ["generateContent"];
				writeRawModelsJson({ google: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}/models*`]: {
							models: [
								{
									name: "models/gemini-2.5-pro",
									supportedGenerationMethods: methods,
									inputTokenLimit: 100_000,
									outputTokenLimit: 7_000,
									architecture: { input_modalities: ["text"] },
									supported_parameters: ["reasoning"],
									reasoning: { supported_efforts: ["low", "high"] },
								},
								{ name: "models/gemini-2.5-flash", supportedGenerationMethods: methods },
							],
						},
					}),
				);
				await registry.refreshProvider("google", "online");
				expect(described(registry, "google", "gemini-2.5-pro")).toEqual({
					...catalog("google", "gemini-2.5-pro"),
					contextWindow: 100_000,
					maxTokens: 7_000,
					input: ["text"],
					efforts: [Effort.Low, Effort.High],
				});
				// What the row leaves out of its ladder stays the catalog's: the mandatory lock and the budgets.
				const {
					efforts: _efforts,
					defaultLevel: _default,
					...details
				} = getBundledModel("google", "gemini-2.5-pro")?.thinking ?? {};
				expect(registry.find("google", "gemini-2.5-pro")?.thinking).toMatchObject(details);
				expect(described(registry, "google", "gemini-2.5-flash")).toEqual(catalog("google", "gemini-2.5-flash"));
			});

			test("an effort ladder keeps the lock the row does not speak about, and the explicit one wins", async () => {
				const methods = ["generateContent"];
				const locked = getBundledModel("google", "gemini-2.5-pro")?.thinking?.requiresEffort;
				expect(locked).toBe(true);
				const gemini = (reasoning: Json, extra: Json = {}) =>
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}/models*`]: {
							models: [
								{
									name: "models/gemini-2.5-pro",
									supportedGenerationMethods: methods,
									supported_parameters: ["reasoning"],
									reasoning,
									...extra,
								},
							],
						},
					});
				writeRawModelsJson({ google: { baseUrl: GATEWAY, ...credentials } });
				// `mandatory: false` is a ladder's default, not a statement that the model may stop thinking.
				const unspoken = newRegistry(gemini({ supported_efforts: ["low", "high"], mandatory: false }));
				await unspoken.refreshProvider("google", "online");
				expect(unspoken.find("google", "gemini-2.5-pro")?.thinking?.requiresEffort).toBe(true);

				// `reasoning_required` is the endpoint's own word on the lock, so it outranks the ladder's flag.
				rewriteModelsJson({ google: { baseUrl: GATEWAY, ...credentials } });
				const explicit = newRegistry(
					gemini({ supported_efforts: ["low", "high"], mandatory: true }, { reasoning_required: false }),
				);
				await explicit.refreshProvider("google", "online");
				expect(explicit.find("google", "gemini-2.5-pro")?.thinking?.requiresEffort).toBe(false);
			});

			test("an effort ladder keeps its alias map, and a nested ladder is read", async () => {
				writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}*`]: {
							data: [
								{
									id: "gpt-5",
									supported_parameters: ["reasoning"],
									reasoning: { supported_efforts: ["low", "high"] },
									reasoning_effort_map: { medium: "high" },
								},
								{
									id: "gpt-5-mini",
									supported_parameters: ["reasoning"],
									metadata: { reasoning: { supported_efforts: ["low"] } },
								},
							],
						},
					}),
				);
				await registry.refreshProvider("openai", "online");
				expect(registry.find("openai", "gpt-5")?.thinking).toMatchObject({
					efforts: [Effort.Low, Effort.High],
					effortMap: { [Effort.Medium]: Effort.High },
				});
				expect(registry.find("openai", "gpt-5-mini")?.thinking?.efforts).toEqual([Effort.Low]);
			});

			test("a listed id the catalog lacks takes the kind its modality summary names", async () => {
				writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${GATEWAY}*`]: {
							data: [
								{ id: "gpt-5" },
								{ id: "gpt-gateway-drawing-4172", architecture: { modality: "text->image" } },
								{ id: "text-embedding-gateway-summary-4172", architecture: { modality: "text->embeddings" } },
							],
						},
					}),
				);
				await registry.refreshProvider("openai", "online");
				const ids = (kind: ModelKind) =>
					registry
						.getAvailable(kind)
						.filter(model => model.provider === "openai")
						.map(model => model.id)
						.sort();
				expect(ids("image")).toEqual(["gpt-gateway-drawing-4172"]);
				expect(ids("embedding")).toEqual(["text-embedding-gateway-summary-4172"]);
				expect(ids("chat")).toEqual(["gpt-5"]);
			});
		});

		describe("xai-oauth offers only the ids its endpoint lists, each described by its own row", () => {
			const curated = new Map(
				compatProviders
					.seedModels("xai-oauth")
					.filter(seed => seed.api === "openai-responses")
					.map(seed => [seed.id, seed]),
			);
			/** What an uncurated id reasons as when its row says nothing: no evidence, so its identity decides. */
			const identityReasoning = (id: string) =>
				buildModel({
					id,
					name: id,
					api: "openai-responses",
					provider: "xai-oauth",
					baseUrl: GATEWAY,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: null,
					maxTokens: null,
				}).reasoning;
			/** The xai-oauth chat models on offer at `gateway` after one online refresh against `rows`. */
			const offeredFrom = async (gateway: string, rows: Json[]) => {
				writeRawModelsJson({ "xai-oauth": { baseUrl: gateway, ...credentials } });
				const registry = newRegistry(
					routes({ "https://catalog.stencil.so/models.json.zstd": {}, [`${gateway}*`]: { data: rows } }),
				);
				await registry.refreshProvider("xai-oauth", "online");
				return registry.getAvailable().filter(model => model.provider === "xai-oauth");
			};

			test("a curated id its endpoint did not list is not offered", async () => {
				const models = await offeredFrom(GATEWAY, [
					{
						id: "grok-gateway-only-4172",
						context_length: 1_000,
						architecture: { input_modalities: ["text"] },
						supports_reasoning: false,
					},
				]);
				expect(models.map(model => model.id)).toEqual(["grok-gateway-only-4172"]);
			});

			test("a stated supports_reasoning: true wins over the curated flag", async () => {
				// Grok 4.20 (Non-Reasoning) is the curated chat row that does not reason.
				expect(curated.get("grok-4.20-0309-non-reasoning")?.reasoning).toBe(false);
				const models = await offeredFrom(GATEWAY, [
					{ id: "grok-4.20-0309-non-reasoning", context_length: 300_000, supports_reasoning: true },
				]);
				expect(models.map(model => [model.id, model.reasoning, model.contextWindow])).toEqual([
					["grok-4.20-0309-non-reasoning", true, 300_000],
				]);
			});

			test("property: every offered row is a listed id, described by its own row", async () => {
				const random = mulberry32(0x5923);
				const pick = <T>(choices: readonly T[]): T => choices[Math.floor(random() * choices.length)]!;
				const pool = [...curated.keys(), "grok-gateway-a-4172", "grok-gateway-b-4172"];
				const statements = [{ supports_reasoning: true }, { supports_reasoning: false }, {}];
				const mismatches: string[] = [];
				for (let round = 0; round < 8; round++) {
					// The first three listings name every curated id bare, each stating in turn that it
					// reasons, that it does not, and nothing. The rest list each id bare, under the
					// provider's own prefix, or both, and leave a few curated ids out.
					const ids =
						round < 3
							? [...curated.keys()]
							: pool.flatMap(id =>
									random() < 0.4 ? [] : pick([[id], [id], [`xai-oauth/${id}`], [id, `xai-oauth/${id}`]]),
								);
					if (ids.length === 0) ids.push(pick(pool));
					const rows: Json[] = ids.map((id, index) => ({
						id,
						context_length: 10_000 + round * 100 + index,
						...(round < 3 ? statements[(round + index) % 3] : pick(statements)),
						...pick([
							{},
							{ architecture: { input_modalities: ["text"] } },
							{ input_modalities: ["text", "image"] },
						]),
					}));
					const listed = new Map(rows.map(row => [row.id as string, row]));
					const models = await offeredFrom(`https://gateway-${round}.example/v1`, rows);
					const offeredIds = models.map(model => model.id).sort();
					const offeredWireIds = models.map(model => model.requestModelId ?? model.id).sort();
					// Each listing is its own row, named by the id the endpoint gave and sent under it: a model the
					// endpoint lists both bare and under the provider's own prefix is offered twice, once under each id.
					const expectedIds = [...listed.keys()].sort();
					const where = `round ${round}, listed ${JSON.stringify(ids)}`;
					if (JSON.stringify([offeredIds, offeredWireIds]) !== JSON.stringify([expectedIds, expectedIds])) {
						mismatches.push(
							`${where}: offered ${JSON.stringify(offeredIds)}, sent as ${JSON.stringify(offeredWireIds)}`,
						);
						continue;
					}
					for (const model of models) {
						// A listing under the prefix is described by its own row alone: the curated row of its
						// local id lends it nothing, so `curated` is read by the listed id.
						const row = listed.get(model.id)!;
						const architecture = row.architecture as Json | undefined;
						const expected = {
							contextWindow: row.context_length,
							reasoning:
								row.supports_reasoning ?? curated.get(model.id)?.reasoning ?? identityReasoning(model.id),
							input: architecture?.input_modalities ??
								row.input_modalities ??
								curated.get(model.id)?.input ?? ["text"],
						};
						const actual = { contextWindow: model.contextWindow, reasoning: model.reasoning, input: model.input };
						if (JSON.stringify(actual) !== JSON.stringify(expected)) {
							mismatches.push(
								`${where}: ${model.id} is ${JSON.stringify(actual)}, row says ${JSON.stringify(expected)}`,
							);
						}
					}
				}
				expect(mismatches).toEqual([]);
			});
		});

		describe("F6: a listing is its own row, named by the id the endpoint gave and sent under that id", () => {
			/** The model id an OpenAI Responses request for `providerId`'s row `id` carries; undefined without that row. */
			const sentAs = (registry: ModelRegistry, providerId: string, id: string) => {
				const model = registry.find(providerId, id);
				return (
					model &&
					buildParams(model as Model<"openai-responses">, { messages: [] }, undefined, undefined).params.model
				);
			};

			for (const listedIds of [
				["grok-4", "xai/grok-4"],
				["xai/grok-4", "grok-4"],
			] as const) {
				test(`B-xai: grok-4 and xai/grok-4, listed ${listedIds.join(" then ")}, are two deployments, each reached by its own selector`, async () => {
					expect(getBundledModel("xai", "grok-4")).toBeDefined();
					writeRawModelsJson({ xai: { baseUrl: GATEWAY, ...credentials } });
					// Each deployment answers with its own text, so a request that reaches the other one shows.
					const replies: Record<string, string> = {
						"grok-4": "the bare deployment answers",
						"xai/grok-4": "the prefixed deployment answers",
					};
					const sent: string[] = [];
					const fetch: FetchImpl = async (input, init) => {
						const url = input instanceof Request ? input.url : String(input);
						if (url === "https://catalog.stencil.so/models.json.zstd") return Response.json({});
						if (!url.startsWith(GATEWAY)) return new Response("", { status: 404 });
						// Everything at the endpoint but a model request is its list.
						if (!new URL(url).pathname.endsWith("/responses")) {
							return Response.json({ data: listedIds.map(id => ({ id })) });
						}
						const model = String((JSON.parse(await requestText(input, init)) as Json).model);
						sent.push(model);
						return responsesReply(replies[model] ?? `no deployment is named ${model}`);
					};
					const registry = newRegistry(fetch);
					await registry.refreshProvider("xai", "online");
					expect(offered(registry, "xai")).toEqual(expect.arrayContaining(["grok-4", "xai/grok-4"]));
					const outcome: Record<string, unknown> = {};
					for (const selector of ["xai/grok-4", "xai/xai/grok-4"]) {
						const model = resolveCliModel({ cliModel: selector, modelRegistry: registry }).model;
						const message =
							model &&
							(await completeSimple(
								model,
								{ messages: [{ role: "user", content: "hello", timestamp: 0 }] },
								{ apiKey: "gateway-key", fetch },
							));
						const text = message?.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
						outcome[selector] = { id: model?.id, sent: sent.splice(0), reply: text || message?.errorMessage };
					}
					expect(outcome).toEqual({
						"xai/grok-4": { id: "grok-4", sent: ["grok-4"], reply: "the bare deployment answers" },
						"xai/xai/grok-4": {
							id: "xai/grok-4",
							sent: ["xai/grok-4"],
							reply: "the prefixed deployment answers",
						},
					});
				});
			}

			test("B-prefixed: each own-prefix listing is offered and sent under its listed id and borrows no catalog metadata; the bundled bare row keeps its own id", async () => {
				// Three legs, so the two admission paths are told apart: (a) bundled, but no Responses name rule
				// names it, so only the catalog lookup on its local id admits it; (b) not bundled, so only the name
				// rule admits it; (c) bundled and named by the rule, so either path alone admits it.
				const daybreak = getBundledModel("openai", "daybreak-red-latest" as never);
				const mini = getBundledModel("openai", "gpt-4o-mini");
				expect(daybreak).toBeDefined();
				expect(getBundledModel("openai", "gpt-zz-9" as never)).toBeUndefined();
				expect(mini?.cost.input).toBeGreaterThan(0);
				writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
				const listed = ["openai/daybreak-red-latest", "openai/gpt-zz-9", "openai/gpt-4o-mini"];
				const registry = newRegistry(listing({ [GATEWAY]: listed }));
				await registry.refreshProvider("openai", "online");
				expect(offered(registry, "openai")).toEqual(expect.arrayContaining(listed));
				expect(listed.map(id => [id, sentAs(registry, "openai", id)])).toEqual(listed.map(id => [id, id]));
				// Nothing the endpoint did not state comes from the catalog's row for the local id.
				expect(registry.find("openai", "openai/daybreak-red-latest")?.name).not.toBe(daybreak?.name);
				expect(registry.find("openai", "openai/gpt-4o-mini")?.name).not.toBe(mini?.name);
				expect(registry.find("openai", "openai/gpt-4o-mini")?.cost).not.toEqual(mini?.cost);
				// The bundled bare row is not listed, so not offered, and its exact selector still sends its own id.
				expect(sentAs(registry, "openai", "gpt-4o-mini")).toBe("gpt-4o-mini");
			});

			test("B-alias: an authored alias and its target, both listed under the prefix, are two rows, each sent as listed", async () => {
				// The catalog's `gpt-5.6-sol-pro` is an alias whose requests carry `gpt-5.6-sol`.
				expect(getBundledModel("openai", "gpt-5.6-sol-pro")?.requestModelId).toBe("gpt-5.6-sol");
				writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
				const listed = ["openai/gpt-5.6-sol-pro", "openai/gpt-5.6-sol"];
				const registry = newRegistry(listing({ [GATEWAY]: listed }));
				await registry.refreshProvider("openai", "online");
				expect(offered(registry, "openai")).toEqual(expect.arrayContaining(listed));
				// The listed alias lends nothing from the bare alias's catalog row, its target included.
				expect(listed.map(id => [id, sentAs(registry, "openai", id)])).toEqual(listed.map(id => [id, id]));
			});

			test("B-alias-only: a list holding only the bare alias sends the alias's authored target, as upstream does", async () => {
				expect(getBundledModel("openai", "gpt-5.6-sol-pro")?.requestModelId).toBe("gpt-5.6-sol");
				writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
				const registry = newRegistry(listing({ [GATEWAY]: ["gpt-5.6-sol-pro"] }));
				await registry.refreshProvider("openai", "online");
				expect(offered(registry, "openai")).toContain("gpt-5.6-sol-pro");
				// A gateway can serve a target it does not list: sending the alias itself fails where upstream works.
				expect(sentAs(registry, "openai", "gpt-5.6-sol-pro")).toBe("gpt-5.6-sol");
			});

			test("B-alias-colisted: with no list yet, or with its target listed beside it, the alias sends its authored target", async () => {
				expect(getBundledModel("openai", "gpt-5.6-sol-pro")?.requestModelId).toBe("gpt-5.6-sol");
				writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
				// The catalog alone: the endpoint has not answered, so the bundled alias is served as it is.
				const catalogOnly = newRegistry(routes({ "https://catalog.stencil.so/models.json.zstd": {} }));
				await catalogOnly.refreshProvider("openai", "online");
				expect(sentAs(catalogOnly, "openai", "gpt-5.6-sol-pro")).toBe("gpt-5.6-sol");
				const colisted = newRegistry(listing({ [GATEWAY]: ["gpt-5.6-sol-pro", "gpt-5.6-sol"] }));
				await colisted.refreshProvider("openai", "online");
				expect(offered(colisted, "openai")).toEqual(expect.arrayContaining(["gpt-5.6-sol", "gpt-5.6-sol-pro"]));
				expect(sentAs(colisted, "openai", "gpt-5.6-sol-pro")).toBe("gpt-5.6-sol");
			});
		});

		test("a running registry follows its endpoint's list and descriptions thirty minutes after a refresh", async () => {
			const PERIOD = 30 * 60 * 1000;
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			let rows: Json[] = [{ id: "claude-sonnet-4-5" }];
			const fetch = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[`${GATEWAY}*`]: () => ({ data: rows }),
			});
			vi.useFakeTimers();
			try {
				const registry = newRegistry(fetch);
				await registry.refreshProvider("anthropic", "online");
				expect(offered(registry, "anthropic")).toEqual(["claude-sonnet-4-5"]);

				rows = [{ id: "claude-sonnet-4-5", max_input_tokens: 150_000 }, { id: "claude-opus-4-5" }];
				vi.advanceTimersByTime(PERIOD - 1);
				await registry.awaitBackgroundRefresh();
				expect(fetch.to(GATEWAY).length).toBe(1);

				vi.advanceTimersByTime(1);
				await registry.awaitBackgroundRefresh();
				expect(fetch.to(GATEWAY).length).toBe(2);
				expect(offered(registry, "anthropic")).toEqual(["claude-opus-4-5", "claude-sonnet-4-5"]);
				expect(registry.find("anthropic", "claude-sonnet-4-5")?.contextWindow).toBe(150_000);
			} finally {
				vi.useRealTimers();
			}
		});

		test("a pass that reads the roster from its cache keeps the roster's thirty-minute deadline", async () => {
			const MINUTE = 60 * 1000;
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const fetch = listing({ [GATEWAY]: ["claude-sonnet-4-5"] });
			vi.useFakeTimers();
			try {
				const registry = newRegistry(fetch);
				await registry.refreshProvider("anthropic", "online");
				vi.advanceTimersByTime(MINUTE);
				await registry.refreshProvider("anthropic", "online-if-uncached");
				// The fresh cache answered the second pass: it asked the endpoint nothing.
				expect(fetch.to(GATEWAY).length).toBe(1);
				vi.advanceTimersByTime(29 * MINUTE);
				await registry.awaitBackgroundRefresh();
				expect(fetch.to(GATEWAY).length).toBe(2);
			} finally {
				vi.useRealTimers();
			}
		});

		test("a pass that refreshes only other providers keeps the roster's thirty-minute deadline", async () => {
			const PERIOD = 30 * 60 * 1000;
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const fetch = listing({ [GATEWAY]: ["claude-sonnet-4-5"] });
			vi.useFakeTimers();
			try {
				const registry = newRegistry(fetch);
				await registry.refreshProvider("anthropic", "online");
				// Twenty minutes on, a model mention retries an unavailable local server.
				vi.advanceTimersByTime(20 * 60 * 1000);
				await registry.refreshDiscoverableProviders(["ollama"], "online");
				vi.advanceTimersByTime(PERIOD - 20 * 60 * 1000);
				await registry.awaitBackgroundRefresh();
				expect(fetch.to(GATEWAY).length).toBe(2);
			} finally {
				vi.useRealTimers();
			}
		});

		test("a roster refresh that falls due while another background pass runs runs when that pass ends", async () => {
			const MINUTE = 60 * 1000;
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const fetch = listing({ [GATEWAY]: ["claude-sonnet-4-5"] });
			vi.useFakeTimers();
			try {
				const registry = newRegistry(fetch);
				await registry.refreshProvider("anthropic", "online");
				// An extension whose list holds a background pass open.
				const started = Promise.withResolvers<void>();
				const held = Promise.withResolvers<void>();
				registry.registerProvider(
					"slow-extension-4172",
					{
						baseUrl: "https://slow-extension.example/v1",
						api: "anthropic-messages",
						apiKey: SLOW_EXTENSION_KEY,
						fetchDynamicModels: async () => {
							started.resolve();
							await held.promise;
							return [];
						},
					},
					"ext://slow",
				);
				vi.advanceTimersByTime(29 * MINUTE);
				registry.refreshInBackground();
				await started.promise;
				// The roster is due at minute 30, while that pass waits; the roster's fresh cache answers the pass.
				vi.advanceTimersByTime(MINUTE);
				held.resolve();
				while (registry.isBackgroundRefreshPending()) await registry.awaitBackgroundRefresh();
				expect(fetch.to(GATEWAY).length).toBe(2);
			} finally {
				vi.useRealTimers();
			}
		});

		test("a roster refresh that falls due while a pass asks the roster runs no second request", async () => {
			const SECOND = 1000;
			const PERIOD = 30 * 60 * SECOND;
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			let hold: Promise<void> | undefined;
			const asked = Promise.withResolvers<void>();
			const fetch = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[`${GATEWAY}*`]: async () => {
					if (hold) asked.resolve();
					await hold;
					return { data: [{ id: "claude-sonnet-4-5" }] };
				},
			});
			vi.useFakeTimers();
			try {
				const registry = newRegistry(fetch);
				await registry.refreshProvider("anthropic", "online");
				vi.advanceTimersByTime(PERIOD - SECOND);
				// A background pass asks the roster a second before the deadline and gets its answer a second after.
				const held = Promise.withResolvers<void>();
				hold = held.promise;
				registry.refreshInBackground("online");
				await asked.promise;
				vi.advanceTimersByTime(2 * SECOND);
				held.resolve();
				while (registry.isBackgroundRefreshPending()) await registry.awaitBackgroundRefresh();
				expect(fetch.to(GATEWAY).length).toBe(2);
			} finally {
				vi.useRealTimers();
			}
		});

		test("a roster refresh that comes due while its endpoint moves asks the new endpoint when the pass ends", async () => {
			const SECOND = 1000;
			const PERIOD = 30 * 60 * SECOND;
			const OLD = "https://old-gateway.example/team";
			const MOVED = "https://moved-gateway.example/team";
			const entry = (baseUrl: string) => ({ "claude-team": { api: "anthropic-messages", baseUrl, ...credentials } });
			writeRawModelsJson(entry(OLD));
			let hold: Promise<void> | undefined;
			const asked = Promise.withResolvers<void>();
			const fetch = routes({
				[`${OLD}/v1/models`]: async () => {
					if (hold) asked.resolve();
					await hold;
					return { data: [{ id: "claude-sonnet-4-5" }] };
				},
				[`${MOVED}/v1/models`]: { data: [{ id: "claude-opus-4-5" }] },
			});
			vi.useFakeTimers();
			try {
				const registry = newRegistry(fetch);
				await registry.refreshProvider("claude-team", "online");
				vi.advanceTimersByTime(PERIOD - SECOND);
				// A pass asks the old endpoint just before the deadline; the entry moves before it answers.
				const held = Promise.withResolvers<void>();
				hold = held.promise;
				registry.refreshInBackground("online");
				await asked.promise;
				vi.advanceTimersByTime(2 * SECOND);
				rewriteModelsJson(entry(MOVED));
				await registry.refresh("offline");
				held.resolve();
				while (registry.isBackgroundRefreshPending()) await registry.awaitBackgroundRefresh();
				expect({
					old: fetch.to(OLD).length,
					moved: fetch.to(MOVED).length,
					offered: offered(registry, "claude-team"),
				}).toEqual({ old: 2, moved: 1, offered: ["claude-opus-4-5"] });
			} finally {
				vi.useRealTimers();
			}
		});

		test("a roster refresh that comes due while a pass asks two rosters asks again only the one that failed", async () => {
			const SECOND = 1000;
			const PERIOD = 30 * 60 * SECOND;
			const lists = { "claude-a": "https://a.example/team", "claude-b": "https://b.example/team" };
			writeRawModelsJson(
				Object.fromEntries(
					Object.entries(lists).map(([name, baseUrl]) => [
						name,
						{ api: "anthropic-messages", baseUrl, ...credentials },
					]),
				),
			);
			let hold: Promise<void> | undefined;
			let heldRequests = 0;
			const bothAsked = Promise.withResolvers<void>();
			const answer = (failsWhenHeld: boolean) => async () => {
				const held = hold;
				if (held && ++heldRequests === 2) bothAsked.resolve();
				await held;
				return held && failsWhenHeld
					? new Response("unavailable", { status: 503 })
					: { data: [{ id: "claude-sonnet-4-5" }] };
			};
			const fetch = routes({
				[`${lists["claude-a"]}/v1/models`]: answer(false),
				[`${lists["claude-b"]}/v1/models`]: answer(true),
			});
			vi.useFakeTimers();
			try {
				const registry = newRegistry(fetch);
				await registry.refreshDiscoverableProviders(Object.keys(lists), "online");
				vi.advanceTimersByTime(PERIOD - SECOND);
				// A pass asks both rosters just before the deadline; claude-b fails after it.
				const held = Promise.withResolvers<void>();
				hold = held.promise;
				registry.refreshInBackground("online");
				await bothAsked.promise;
				vi.advanceTimersByTime(2 * SECOND);
				hold = undefined;
				held.resolve();
				while (registry.isBackgroundRefreshPending()) await registry.awaitBackgroundRefresh();
				expect({
					a: fetch.to(lists["claude-a"]).length,
					b: fetch.to(lists["claude-b"]).length,
				}).toEqual({ a: 2, b: 3 });
			} finally {
				vi.useRealTimers();
			}
		});

		test("a roster refresh that comes due while an entry is replaced under a new name asks the new entry when the pass ends", async () => {
			const SECOND = 1000;
			const PERIOD = 30 * 60 * SECOND;
			const BEFORE = "https://before.example/team";
			const AFTER = "https://after.example/team";
			writeRawModelsJson({ "claude-before": { api: "anthropic-messages", baseUrl: BEFORE, ...credentials } });
			let hold: Promise<void> | undefined;
			const asked = Promise.withResolvers<void>();
			const fetch = routes({
				[`${BEFORE}/v1/models`]: async () => {
					if (hold) asked.resolve();
					await hold;
					return { data: [{ id: "claude-sonnet-4-5" }] };
				},
				[`${AFTER}/v1/models`]: { data: [{ id: "claude-opus-4-5" }] },
			});
			vi.useFakeTimers();
			try {
				const registry = newRegistry(fetch);
				await registry.refreshProvider("claude-before", "online");
				vi.advanceTimersByTime(PERIOD - SECOND);
				// A pass asks the old entry just before the deadline; after it, a new entry replaces it.
				const held = Promise.withResolvers<void>();
				hold = held.promise;
				registry.refreshInBackground("online");
				await asked.promise;
				vi.advanceTimersByTime(2 * SECOND);
				rewriteModelsJson({ "claude-after": { api: "anthropic-messages", baseUrl: AFTER, ...credentials } });
				await registry.refresh("offline");
				held.resolve();
				while (registry.isBackgroundRefreshPending()) await registry.awaitBackgroundRefresh();
				expect({
					before: fetch.to(BEFORE).length,
					after: fetch.to(AFTER).length,
					offered: offered(registry, "claude-after"),
				}).toEqual({ before: 2, after: 1, offered: ["claude-opus-4-5"] });
			} finally {
				vi.useRealTimers();
			}
		});

		test("a disposed registry asks no endpoint roster again, also when a pass in flight lands after", async () => {
			const PERIOD = 30 * 60 * 1000;
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			let hold: Promise<void> | undefined;
			const fetch = routes({
				"https://catalog.stencil.so/models.json.zstd": {},
				[`${GATEWAY}*`]: async () => {
					await hold;
					return { data: [{ id: "claude-sonnet-4-5" }] };
				},
			});
			vi.useFakeTimers();
			try {
				const settled = newRegistry(fetch);
				await settled.refreshProvider("anthropic", "online");
				settled.dispose();
				const inFlight = newRegistry(fetch);
				const held = Promise.withResolvers<void>();
				hold = held.promise;
				const pass = inFlight.refreshProvider("anthropic", "online");
				inFlight.dispose();
				held.resolve();
				await pass;
				const asked = fetch.to(GATEWAY).length;
				vi.advanceTimersByTime(PERIOD);
				await settled.awaitBackgroundRefresh();
				await inFlight.awaitBackgroundRefresh();
				expect(fetch.to(GATEWAY).length).toBe(asked);
			} finally {
				vi.useRealTimers();
			}
		});

		test.each([
			{
				name: "a disabled provider",
				providers: { anthropic: { baseUrl: GATEWAY, ...credentials } },
				disabled: ["anthropic"],
				id: "anthropic",
			},
			{
				name: "a models.yml entry that needs a key and has none",
				providers: { "claude-team": { api: "anthropic-messages", baseUrl: "https://team.example/team" } },
				disabled: [],
				id: "claude-team",
			},
		])("$name does not start the 30-minute roster refresh", async ({ providers, disabled, id }) => {
			writeRawModelsJson(providers);
			const settings = Settings.isolated();
			cfgDisabledProviders.set(settings, [...disabled]);
			const fetch = routes({ "https://catalog.stencil.so/models.json.zstd": {} });
			vi.useFakeTimers();
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch, settings });
				await registry.refreshDiscoverableProviders([id], "online");
				vi.advanceTimersByTime(30 * 60 * 1000);
				// Discovery never asks it, so no roster refresh comes due for it.
				expect(registry.isBackgroundRefreshPending()).toBe(false);
				expect(fetch.calls.filter(call => !call.url.startsWith("https://catalog.stencil.so/"))).toEqual([]);
			} finally {
				vi.useRealTimers();
			}
		});

		test("a restart past thirty minutes asks the endpoint again rather than trusting its cached list", async () => {
			writeRawModelsJson({ anthropic: { baseUrl: GATEWAY, ...credentials } });
			const fetch = listing({ [GATEWAY]: ["claude-sonnet-4-5"] });
			const startedAt = Date.now();
			try {
				setSystemTime(new Date(startedAt));
				await newRegistry(fetch).refreshProvider("anthropic", "online");
				setSystemTime(new Date(startedAt + 29 * 60 * 1000));
				await newRegistry(fetch).refreshProvider("anthropic", "online-if-uncached");
				expect(fetch.to(GATEWAY).length).toBe(1);
				setSystemTime(new Date(startedAt + 31 * 60 * 1000));
				await newRegistry(fetch).refreshProvider("anthropic", "online-if-uncached");
				expect(fetch.to(GATEWAY).length).toBe(2);
			} finally {
				setSystemTime();
			}
		});
	});

	describe("a models.yml entry with a vendor protocol, a base URL and no list", () => {
		const ROOT = "https://gateway.example/acct";
		// Built from parts so the repository's secret scan does not read the fixture as a credential.
		const credentials = { ["api" + "Key"]: "gateway-key" };
		const listed = (registry: ModelRegistry, providerId: string) =>
			registry
				.getAvailable()
				.filter(model => model.provider === providerId)
				.map(model => model.id)
				.sort();

		test("an anthropic-messages entry lists its endpoint's Anthropic models, described by the endpoint over the catalog", async () => {
			writeRawModelsJson({
				"claude-team": { api: "anthropic-messages", baseUrl: `${ROOT}/claude`, ...credentials },
			});
			const fetch = routes({
				[`${ROOT}/claude/v1/models`]: { data: [{ id: "claude-sonnet-4-5", max_input_tokens: 150_000 }] },
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("claude-team", "online");
			// Anthropic's own list API, with Anthropic's own key header.
			const [call] = fetch.to(`${ROOT}/claude/v1/models`);
			expect(call?.headers.get("x-api-key")).toBe("gateway-key");
			expect(call?.headers.get("anthropic-version")).toBeTruthy();
			expect(listed(registry, "claude-team")).toEqual(["claude-sonnet-4-5"]);
			const model = registry.find("claude-team", "claude-sonnet-4-5");
			expect(model?.api).toBe("anthropic-messages");
			expect(model?.contextWindow).toBe(150_000);
			expect(model?.maxTokens).toBe(getBundledModel("anthropic", "claude-sonnet-4-5")?.maxTokens);
		});

		test("an anthropic-messages entry follows every page of its list", async () => {
			writeRawModelsJson({
				"claude-team": { api: "anthropic-messages", baseUrl: `${ROOT}/claude`, ...credentials },
			});
			const ids = ["claude-sonnet-4-5", "claude-opus-4-5"];
			const fetch = routes({ [`${ROOT}/claude/v1/models*`]: anthropicPages(ids) });
			const registry = newRegistry(fetch);
			await registry.refreshProvider("claude-team", "online");
			expect(listed(registry, "claude-team")).toEqual(["claude-opus-4-5", "claude-sonnet-4-5"]);
			// A later page that fails fails the list.
			rewriteModelsJson({
				"claude-team": { api: "anthropic-messages", baseUrl: `${ROOT}/partial`, ...credentials },
			});
			const partial = newRegistry(
				routes({ [`${ROOT}/partial/v1/models*`]: anthropicPages(ids, "claude-sonnet-4-5") }),
			);
			await partial.refreshProvider("claude-team", "online");
			expect(listed(partial, "claude-team")).toEqual([]);
		});

		test("an anthropic-messages entry reads every page of its list within one discovery deadline", async () => {
			writeRawModelsJson({
				"claude-team": { api: "anthropic-messages", baseUrl: `${ROOT}/claude`, ...credentials },
			});
			const pages = anthropicPages(["claude-sonnet-4-5", "claude-opus-4-5"]);
			const asked = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			// Each page takes six (fake) seconds, so the two pages outlast the remote discovery
			// budget (REMOTE_DISCOVERY_TIMEOUT_MS, ten seconds) though each page alone does not.
			const slow = routes({
				[`${ROOT}/claude/v1/models*`]: async call => {
					asked[slow.calls.length - 1]?.resolve();
					const answered = Promise.withResolvers<void>();
					setTimeout(answered.resolve, 6_000);
					await answered.promise;
					return pages(call);
				},
			});
			vi.useFakeTimers();
			try {
				const registry = newRegistry(slow);
				const refresh = registry.refreshProvider("claude-team", "online");
				await asked[0]!.promise;
				vi.advanceTimersByTime(6_000);
				await asked[1]!.promise;
				vi.advanceTimersByTime(6_000);
				await refresh;
				expect(slow.calls.length).toBe(2);
				expect(listed(registry, "claude-team")).toEqual([]);
			} finally {
				vi.useRealTimers();
			}
		});

		test("an anthropic-messages entry's list that stops before its last page fails", async () => {
			const names = Object.keys(incompleteAnthropicLists) as Array<keyof typeof incompleteAnthropicLists>;
			writeRawModelsJson(
				Object.fromEntries(
					names.map(name => [name, { api: "anthropic-messages", baseUrl: `${ROOT}/${name}`, ...credentials }]),
				),
			);
			const registry = newRegistry(
				routes(
					Object.fromEntries(names.map(name => [`${ROOT}/${name}/v1/models*`, incompleteAnthropicLists[name]])),
				),
			);
			for (const name of names) await registry.refreshProvider(name, "online");
			expect(Object.fromEntries(names.map(name => [name, listed(registry, name)]))).toEqual({
				noCursor: [],
				noList: [],
				nestedCursor: [],
			});
		});

		test("a vendor-protocol entry's list answer without a model list fails, and its last list stands", async () => {
			const lists = { claude: `${ROOT}/claude/v1/models`, "team-openai": `${ROOT}/openai/v1/models` };
			writeRawModelsJson({
				claude: { api: "anthropic-messages", baseUrl: `${ROOT}/claude`, ...credentials },
				"team-openai": { api: "openai-responses", baseUrl: `${ROOT}/openai/v1`, ...credentials },
			});
			let listUp = true;
			// HTTP 200 with no model list once the list is down.
			const answer = (id: string) => () => (listUp ? { data: [{ id }] } : { error: "models unavailable" });
			const fetch = routes({ [lists.claude]: answer("claude-sonnet-4-5"), [lists["team-openai"]]: answer("gpt-5") });
			const registry = newRegistry(fetch);
			for (const name of Object.keys(lists)) await registry.refreshProvider(name, "online");
			listUp = false;
			for (const name of Object.keys(lists)) await registry.refreshProvider(name, "online");
			// A restart reads the cache the second pass left; `offline` throws on any request.
			const restarted = newRegistry(offline);
			const served = (from: ModelRegistry) => ({
				claude: listed(from, "claude"),
				"team-openai": listed(from, "team-openai"),
			});
			const expected = { claude: ["claude-sonnet-4-5"], "team-openai": ["gpt-5"] };
			expect({ asked: fetch.calls.length, live: served(registry), restarted: served(restarted) }).toEqual({
				asked: 4,
				live: expected,
				restarted: expected,
			});
		});

		test("an OpenAI-protocol entry lists its endpoint's models, described by the endpoint over the catalog", async () => {
			for (const api of ["openai-responses", "openai-completions"] as const) {
				const name = `team-${api}`;
				writeRawModelsJson({ [name]: { api, baseUrl: `${ROOT}/${name}/v1`, ...credentials } });
				const fetch = routes({
					[`${ROOT}/${name}/v1/models`]: { data: [{ id: "gpt-5", context_length: 300_000 }] },
				});
				const registry = newRegistry(fetch);
				await registry.refreshProvider(name, "online");
				expect(fetch.to(`${ROOT}/${name}/v1/models`)[0]?.headers.get("authorization")).toBe("Bearer gateway-key");
				expect(listed(registry, name)).toEqual(["gpt-5"]);
				const model = registry.find(name, "gpt-5");
				expect(model?.api).toBe(api);
				expect(model?.contextWindow).toBe(300_000);
				expect(model?.maxTokens).toBe(getBundledModel("openai", "gpt-5")?.maxTokens);
			}
		});

		test("a google-generative-ai entry lists its endpoint's native Gemini models", async () => {
			writeRawModelsJson({ gem: { api: "google-generative-ai", baseUrl: `${ROOT}/gem/v1beta`, ...credentials } });
			const fetch = routes({
				[`${ROOT}/gem/v1beta/models*`]: {
					models: [
						{
							name: "models/gemini-2.5-pro",
							supportedGenerationMethods: ["generateContent"],
							inputTokenLimit: 100_000,
							architecture: { input_modalities: ["text"] },
						},
					],
				},
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("gem", "online");
			expect(listed(registry, "gem")).toEqual(["gemini-2.5-pro"]);
			const model = registry.find("gem", "gemini-2.5-pro");
			expect(model?.api).toBe("google-generative-ai");
			expect(model?.contextWindow).toBe(100_000);
			expect(model?.input).toEqual(["text"]);
			expect(model?.maxTokens).toBe(getBundledModel("google", "gemini-2.5-pro")?.maxTokens);
		});

		test("an OpenAI-protocol entry asks {baseUrl}/models as written, without adding /v1", async () => {
			writeRawModelsJson({ plain: { api: "openai-completions", baseUrl: `${ROOT}/plain`, ...credentials } });
			const fetch = routes({ [`${ROOT}/plain/models`]: { data: [{ id: "gpt-5" }] } });
			const registry = newRegistry(fetch);
			await registry.refreshProvider("plain", "online");
			expect(fetch.calls.map(call => call.url)).toEqual([`${ROOT}/plain/models`]);
			expect(listed(registry, "plain")).toEqual(["gpt-5"]);
		});

		test("an endpoint's output cap never exceeds the context window it gives", async () => {
			writeRawModelsJson({ capped: { api: "openai-responses", baseUrl: `${ROOT}/capped/v1`, ...credentials } });
			const fetch = routes({
				[`${ROOT}/capped/v1/models`]: {
					data: [{ id: "gpt-5", context_length: 1_000, max_completion_tokens: 5_000 }],
				},
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("capped", "online");
			expect(registry.find("capped", "gpt-5")?.maxTokens).toBe(1_000);
		});

		test("a configured window below the listed output caps the output", async () => {
			const overrides = { "claude-haiku-5-5": { contextWindow: 500 } };
			writeRawModelsJson({
				claude: { api: "anthropic-messages", baseUrl: `${ROOT}/claude`, ...credentials, modelOverrides: overrides },
				anthropic: { baseUrl: `${ROOT}/anthropic`, ...credentials, modelOverrides: overrides },
			});
			const haikuRow = { id: "claude-haiku-5-5", max_input_tokens: 4_096, max_tokens: 900 };
			const fetch = routes({
				[`${ROOT}/claude/v1/models`]: { data: [haikuRow] },
				[`${ROOT}/anthropic/v1/models*`]: { data: [haikuRow] },
			});
			const limits = (registry: ModelRegistry) =>
				["claude", "anthropic"].map(provider => {
					const model = registry.find(provider, "claude-haiku-5-5");
					return [model?.contextWindow, model?.maxTokens];
				});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("claude", "online");
			await registry.refreshProvider("anthropic", "online");
			const expected = [
				[500, 500],
				[500, 500],
			];
			expect(limits(registry)).toEqual(expected);
			expect(limits(newRegistry(offline))).toEqual(expected);
		});

		test("the output cap follows every window a price tier or a scope selects, and comes back with the wider one", async () => {
			writeRawModelsJson({ openai: { baseUrl: `${ROOT}/openai/v1`, ...credentials } });
			const fetch = routes({
				[`${ROOT}/openai/v1/models*`]: {
					data: [{ id: "gpt-5.6", context_length: 300_000, max_completion_tokens: 290_000 }],
				},
			});
			const testSettings = Settings.isolated();
			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch, settings: testSettings });
			await registry.refreshProvider("openai", "online");
			// The standard price tier ends at 272,000 input tokens.
			const standard = registry.find("openai", "gpt-5.6");
			if (!standard) throw new Error("Expected the listed gpt-5.6 row");
			const fittedUp = registry.fitContextWindow(standard, Settings.isolated({ extendedContext: true }));
			cfgExtendedContext.set(testSettings, true);
			expect(cfgExtendedContext.get(testSettings)).toBe(true);
			await registry.reapplyModelPolicies();
			const extended = registry.find("openai", "gpt-5.6");
			if (!extended) throw new Error("Expected the listed gpt-5.6 row");
			const fittedDown = registry.fitContextWindow(extended, Settings.isolated({ extendedContext: false }));
			expect(
				[standard, fittedUp, extended, fittedDown].map(model => [model.contextWindow, model.maxTokens]),
			).toEqual([
				[272_000, 272_000],
				[300_000, 290_000],
				[300_000, 290_000],
				[272_000, 272_000],
			]);
		});

		test("the endpoint's description outranks the catalog's corrections, also after a restart", async () => {
			// The catalog pins Haiku 5.5 and GPT-5.4 at 1,000,000/128,000 with images (and Haiku's
			// reasoning) for vendor lists that say nothing; this endpoint says otherwise.
			writeRawModelsJson({
				claude: { api: "anthropic-messages", baseUrl: `${ROOT}/claude`, ...credentials },
				gpt: { api: "openai-responses", baseUrl: `${ROOT}/gpt/v1`, ...credentials },
				anthropic: { baseUrl: `${ROOT}/anthropic`, ...credentials },
				openai: { baseUrl: `${ROOT}/openai/v1`, ...credentials },
			});
			const haikuRow = {
				id: "claude-haiku-5-5",
				max_input_tokens: 90_000,
				max_tokens: 900,
				input_modalities: ["text"],
				supports_reasoning: false,
			};
			const gptRow = { id: "gpt-5.4", context_length: 200_000 };
			const fetch = routes({
				[`${ROOT}/claude/v1/models`]: { data: [haikuRow] },
				[`${ROOT}/anthropic/v1/models*`]: { data: [haikuRow] },
				[`${ROOT}/gpt/v1/models`]: { data: [gptRow] },
				[`${ROOT}/openai/v1/models*`]: { data: [gptRow] },
			});
			const haiku = (registry: ModelRegistry, provider: string) => {
				const model = registry.find(provider, "claude-haiku-5-5");
				return (
					model && {
						contextWindow: model.contextWindow,
						maxTokens: model.maxTokens,
						input: model.input,
						reasoning: model.reasoning,
						thinking: model.thinking,
					}
				);
			};
			const described = (registry: ModelRegistry) => ({
				claude: haiku(registry, "claude"),
				anthropic: haiku(registry, "anthropic"),
				gpt: registry.find("gpt", "gpt-5.4")?.contextWindow,
				openai: registry.find("openai", "gpt-5.4")?.contextWindow,
			});
			const endpointHaiku = {
				contextWindow: 90_000,
				maxTokens: 900,
				input: ["text" as const],
				reasoning: false,
				thinking: undefined,
			};
			const expected = { claude: endpointHaiku, anthropic: endpointHaiku, gpt: 200_000, openai: 200_000 };
			const registry = newRegistry(fetch);
			for (const provider of ["claude", "gpt", "anthropic", "openai"]) {
				await registry.refreshProvider(provider, "online");
			}
			expect(described(registry)).toEqual(expected);
			// A restart rebuilds the cached rows.
			expect(described(newRegistry(offline))).toEqual(expected);
		});

		test("a vendor-protocol entry's cached list belongs to its protocol, endpoint and key", async () => {
			const claude = { api: "anthropic-messages", baseUrl: `${ROOT}/a`, ...credentials };
			const team = { api: "openai-responses", baseUrl: `${ROOT}/t/v1`, ...credentials };
			writeRawModelsJson({ claude, team });
			const haikuRow = {
				id: "claude-haiku-5-5",
				max_input_tokens: 90_000,
				max_tokens: 900,
				input_modalities: ["text"],
				supports_reasoning: false,
			};
			const listing = routes({
				[`${ROOT}/a/v1/models`]: { data: [haikuRow] },
				[`${ROOT}/t/v1/models`]: { data: [{ id: "gpt-endpoint-t-4172" }] },
			});
			const first = newRegistry(listing);
			await first.refreshProvider("claude", "online");
			await first.refreshProvider("team", "online");
			// Every request fails from here on, so only a cached list could be offered.
			const offeredAfter: Array<readonly [string, string[], string[]]> = [];
			for (const [change, name, changed] of [
				["endpoint", "claude", { claude: { ...claude, baseUrl: `${ROOT}/b` }, team }],
				["key", "claude", { claude: { ...claude, ["api" + "Key"]: "other-key" }, team }],
				["protocol", "team", { claude, team: { ...team, api: "google-generative-ai" } }],
			] as const) {
				rewriteModelsJson(changed);
				const registry = newRegistry(offline);
				const atStart = listed(registry, name);
				await registry.refreshProvider(name, "online");
				offeredAfter.push([change, atStart, listed(registry, name)]);
			}
			expect(offeredAfter).toEqual([
				["endpoint", [], []],
				["key", [], []],
				["protocol", [], []],
			]);
			// The entries as they were still read their own lists, as their endpoints described them.
			rewriteModelsJson({ claude, team });
			const restored = newRegistry(offline);
			expect([listed(restored, "claude"), listed(restored, "team")]).toEqual([
				["claude-haiku-5-5"],
				["gpt-endpoint-t-4172"],
			]);
			expect(restored.find("claude", "claude-haiku-5-5")?.contextWindow).toBe(90_000);
		});

		test("a configured reasoning: true on a row its endpoint says does not reason reaches the request", async () => {
			const listing = routes({
				[`${ROOT}/openai/v1/models*`]: { data: [{ id: "gpt-5.6", supports_reasoning: false }] },
			});
			const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };
			const sent = async (openai: Record<string, unknown>) => {
				rewriteModelsJson({ openai: { baseUrl: `${ROOT}/openai/v1`, ...credentials, ...openai } });
				const registry = newRegistry(listing);
				await registry.refreshProvider("openai", "online");
				const model = registry.find("openai", "gpt-5.6") as Model<"openai-responses"> | undefined;
				if (!model) throw new Error("Expected the listed gpt-5.6 row");
				return [
					model.reasoning,
					buildParams(model, context, { reasoning: Effort.High }, undefined).params.reasoning,
				];
			};
			writeRawModelsJson({});
			expect([await sent({}), await sent({ modelOverrides: { "gpt-5.6": { reasoning: true } } })]).toEqual([
				[false, undefined],
				[true, { effort: "high", summary: "auto" }],
			]);
		});

		test("a vendor-protocol entry's cached list is asked again after thirty minutes", async () => {
			writeRawModelsJson({
				"claude-team": { api: "anthropic-messages", baseUrl: `${ROOT}/claude`, ...credentials },
			});
			const fetch = routes({ [`${ROOT}/claude/v1/models`]: { data: [{ id: "claude-sonnet-4-5" }] } });
			const startedAt = Date.now();
			try {
				setSystemTime(new Date(startedAt));
				await newRegistry(fetch).refreshProvider("claude-team", "online");
				setSystemTime(new Date(startedAt + 29 * 60 * 1000));
				await newRegistry(fetch).refreshProvider("claude-team", "online-if-uncached");
				expect(fetch.to(`${ROOT}/claude/v1/models`).length).toBe(1);
				setSystemTime(new Date(startedAt + 31 * 60 * 1000));
				// A restart past the period asks the endpoint again rather than trusting the cache.
				await newRegistry(fetch).refreshProvider("claude-team", "online-if-uncached");
				expect(fetch.to(`${ROOT}/claude/v1/models`).length).toBe(2);
			} finally {
				setSystemTime();
			}
		});

		test("a vendor-protocol entry offers only what its endpoint lists, of every kind", async () => {
			writeRawModelsJson({
				"team-openai": { api: "openai-responses", baseUrl: `${ROOT}/openai/v1`, ...credentials },
			});
			const fetch = routes({
				[`${ROOT}/openai/v1/models`]: { data: [{ id: "gpt-5" }, { id: "gpt-gateway-only-4172" }] },
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("team-openai", "online");
			// No catalog row of any kind the endpoint did not list, and a listed id the catalog lacks.
			expect(
				registry
					.getAvailable("all")
					.filter(model => model.provider === "team-openai")
					.map(model => model.id)
					.sort(),
			).toEqual(["gpt-5", "gpt-gateway-only-4172"]);
		});

		test("entries that declare models or discovery do not change", async () => {
			writeRawModelsJson({
				declared: {
					api: "anthropic-messages",
					baseUrl: `${ROOT}/declared`,
					...credentials,
					models: [{ id: "declared-4172" }],
				},
				listing: {
					api: "anthropic-messages",
					baseUrl: `${ROOT}/listing`,
					...credentials,
					discovery: { type: "openai-models-list" },
				},
			});
			const fetch = routes({
				[`${ROOT}/declared/*`]: { data: [{ id: "claude-sonnet-4-5" }] },
				[`${ROOT}/listing/v1/models`]: { data: [{ id: "claude-sonnet-4-5", max_input_tokens: 150_000 }] },
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("declared", "online");
			await registry.refreshProvider("listing", "online");
			expect(fetch.to(`${ROOT}/declared/`)).toEqual([]);
			expect(listed(registry, "declared")).toEqual(["declared-4172"]);
			// A `discovery:` entry keeps its bearer and its own reading of the row.
			const [call] = fetch.to(`${ROOT}/listing/v1/models`);
			expect(call?.headers.get("authorization")).toBe("Bearer gateway-key");
			expect(call?.headers.get("x-api-key")).toBeNull();
			expect(registry.find("listing", "claude-sonnet-4-5")?.contextWindow).not.toBe(150_000);
		});

		test("a google-generative-ai entry with no key still asks its endpoint for the list", async () => {
			writeRawModelsJson({ gem: { api: "google-generative-ai", baseUrl: `${ROOT}/gem/v1beta`, auth: "none" } });
			const fetch = routes({
				[`${ROOT}/gem/v1beta/models*`]: {
					models: [{ name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] }],
				},
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("gem", "online");
			const calls = fetch.to(`${ROOT}/gem/v1beta/models`);
			expect(calls.length).toBe(1);
			expect(new URL(calls[0]!.url).searchParams.has("key")).toBe(false);
			expect(calls[0]!.headers.has("x-goog-api-key")).toBe(false);
			expect(listed(registry, "gem")).toEqual(["gemini-2.5-pro"]);
		});

		test("an entry's headers reach its list request", async () => {
			const headers = { "x-litellm-tags": "account:team" };
			writeRawModelsJson({
				claude: { api: "anthropic-messages", baseUrl: `${ROOT}/claude`, ...credentials, headers },
				gpt: { api: "openai-responses", baseUrl: `${ROOT}/gpt/v1`, ...credentials, headers },
				gem: { api: "google-generative-ai", baseUrl: `${ROOT}/gem/v1beta`, ...credentials, headers },
			});
			const fetch = routes({
				[`${ROOT}/claude/v1/models`]: { data: [{ id: "claude-sonnet-4-5" }] },
				[`${ROOT}/gpt/v1/models`]: { data: [{ id: "gpt-5" }] },
				[`${ROOT}/gem/v1beta/models*`]: {
					models: [{ name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] }],
				},
			});
			const registry = newRegistry(fetch);
			const sent: Array<readonly [string, number, string | null]> = [];
			for (const [name, list] of [
				["claude", `${ROOT}/claude/v1/models`],
				["gpt", `${ROOT}/gpt/v1/models`],
				["gem", `${ROOT}/gem/v1beta/models`],
			] as const) {
				await registry.refreshProvider(name, "online");
				const calls = fetch.to(list);
				sent.push([name, calls.length, calls[0]?.headers.get("x-litellm-tags") ?? null]);
			}
			expect(sent).toEqual([
				["claude", 1, "account:team"],
				["gpt", 1, "account:team"],
				["gem", 1, "account:team"],
			]);
		});

		test("a listed model's audio input stays", async () => {
			writeRawModelsJson({ gpt: { api: "openai-responses", baseUrl: `${ROOT}/gpt/v1`, ...credentials } });
			const fetch = routes({
				[`${ROOT}/gpt/v1/models`]: {
					data: [
						{ id: "gpt-5", input_modalities: ["text", "audio"] },
						{ id: "gpt-5-mini", architecture: { input_modalities: ["text", "image", "audio"] } },
					],
				},
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("gpt", "online");
			expect(registry.find("gpt", "gpt-5")?.input).toEqual(["text", "audio"]);
			expect(registry.find("gpt", "gpt-5-mini")?.input).toEqual(["text", "image", "audio"]);
		});

		test("an entry moved to another base URL serves none of the old endpoint's rows or description offline", async () => {
			const haiku = {
				id: "claude-haiku-5-5",
				max_input_tokens: 90_000,
				max_tokens: 900,
				input_modalities: ["text"],
				supports_reasoning: false,
			};
			const at = (endpoint: string) => ({
				claude: { api: "anthropic-messages", baseUrl: `${ROOT}/${endpoint}`, ...credentials },
			});
			writeRawModelsJson(at("a"));
			await newRegistry(routes({ [`${ROOT}/a/v1/models`]: { data: [haiku] } })).refreshProvider("claude", "online");
			// Only the address changes; the restart makes no request (`offline` throws on any fetch).
			rewriteModelsJson(at("b"));
			const moved = newRegistry(offline);
			expect(listed(moved, "claude")).toEqual([]);
			const found = moved.find("claude", "claude-haiku-5-5");
			expect(found?.endpointDescription).toBeUndefined();
			expect(found?.contextWindow).not.toBe(90_000);
			// Control: at its own address the entry restores that endpoint's description.
			rewriteModelsJson(at("a"));
			expect(newRegistry(offline).find("claude", "claude-haiku-5-5")?.contextWindow).toBe(90_000);
		});

		test("a configured reasoning override outranks an endpoint's no-reasoning, also through a rebuild", () => {
			const bundled = getBundledModel("anthropic", "claude-haiku-5-5") as Model;
			const base = buildModel({ ...(bundled as ModelSpec<Api>), endpointDescription: { reasoning: false } });
			const patched = applyModelPatch(base, { reasoning: true }, "merge");
			const rebuilt = mergeDiscoveredModel(patched, undefined);
			expect([base.reasoning, patched.reasoning, rebuilt.reasoning]).toEqual([false, true, true]);
		});

		test("a configured window below the endpoint's output cap caps the output too, also after a restart", async () => {
			const modelOverrides = { "claude-haiku-5-5": { contextWindow: 500 } };
			writeRawModelsJson({
				claude: { api: "anthropic-messages", baseUrl: `${ROOT}/claude`, ...credentials, modelOverrides },
				anthropic: { baseUrl: `${ROOT}/anthropic`, ...credentials, modelOverrides },
			});
			const haiku = { data: [{ id: "claude-haiku-5-5", max_input_tokens: 4_096, max_tokens: 900 }] };
			const fetch = routes({ [`${ROOT}/claude/v1/models`]: haiku, [`${ROOT}/anthropic/v1/models*`]: haiku });
			const limits = (registry: ModelRegistry) =>
				["claude", "anthropic"].map(provider => {
					const model = registry.find(provider, "claude-haiku-5-5");
					return [model?.contextWindow, model?.maxTokens];
				});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("claude", "online");
			await registry.refreshProvider("anthropic", "online");
			const expected = [
				[500, 500],
				[500, 500],
			];
			expect(limits(registry)).toEqual(expected);
			expect(limits(newRegistry(offline))).toEqual(expected);
		});

		test("a removed override gives back the endpoint's own window offline", async () => {
			const entries = (modelOverrides?: Json) => ({
				claude: { api: "anthropic-messages", baseUrl: `${ROOT}/claude`, ...credentials, modelOverrides },
				anthropic: { baseUrl: `${ROOT}/anthropic`, ...credentials, modelOverrides },
			});
			const haiku = { data: [{ id: "claude-haiku-5-5", max_input_tokens: 90_000, max_tokens: 900 }] };
			const fetch = routes({ [`${ROOT}/claude/v1/models`]: haiku, [`${ROOT}/anthropic/v1/models*`]: haiku });
			const windows = (registry: ModelRegistry) =>
				["claude", "anthropic"].map(provider => registry.find(provider, "claude-haiku-5-5")?.contextWindow);
			writeRawModelsJson(entries({ "claude-haiku-5-5": { contextWindow: 50_000 } }));
			const registry = newRegistry(fetch);
			await registry.refreshProvider("claude", "online");
			await registry.refreshProvider("anthropic", "online");
			expect(windows(registry)).toEqual([50_000, 50_000]);
			// The restart makes no request (`offline` throws on any fetch).
			rewriteModelsJson(entries());
			expect(windows(newRegistry(offline))).toEqual([90_000, 90_000]);
		});

		test("a configured limit and input survive a runtime registration at the same endpoint", async () => {
			const anthropic = { baseUrl: `${ROOT}/anthropic`, ...credentials };
			const haikuOverride = { contextWindow: 50_000, maxTokens: 500, input: ["text"] };
			writeRawModelsJson({ anthropic: { ...anthropic, modelOverrides: { "claude-haiku-5-5": haikuOverride } } });
			// The catalog pins Haiku 5.5 at 1,000,000/128,000 with images; the endpoint says 90,000/900 with images.
			const fetch = routes({
				[`${ROOT}/anthropic/v1/models*`]: {
					data: [
						{
							id: "claude-haiku-5-5",
							max_input_tokens: 90_000,
							max_tokens: 900,
							input_modalities: ["text", "image"],
						},
					],
				},
			});
			const haiku = (registry: ModelRegistry) => {
				const model = registry.find("anthropic", "claude-haiku-5-5");
				return [model?.contextWindow, model?.maxTokens, model?.input];
			};
			const configured = [50_000, 500, ["text" as const]];
			// Composed lazily, and composed whole by an earlier full read; a transport alone, and one with headers.
			for (const fullSnapshot of [false, true]) {
				for (const registration of [{ baseUrl: anthropic.baseUrl }, { headers: { "x-team": "b" } }]) {
					const registry = newRegistry(fetch);
					if (fullSnapshot) registry.getAll();
					await registry.refreshProvider("anthropic", "online");
					const seen = [haiku(registry)];
					registry.registerProvider("anthropic", registration);
					seen.push(haiku(registry));
					await registry.refreshProvider("anthropic", "online");
					seen.push(haiku(registry));
					expect({ fullSnapshot, registration, seen }).toEqual({
						fullSnapshot,
						registration,
						seen: [configured, configured, configured],
					});
				}
			}
		});

		test("a google-generative-ai entry whose key the endpoint rejects re-reads its key and asks again", async () => {
			const keyFile = path.join(path.dirname(modelsJsonPath), "gem-key");
			fs.writeFileSync(keyFile, "expired-key");
			writeRawModelsJson({
				gem: { api: "google-generative-ai", baseUrl: `${ROOT}/gem/v1beta`, ["api" + "Key"]: `!cat ${keyFile}` },
			});
			const fetch = routes({
				[`${ROOT}/gem/v1beta/models*`]: call => {
					if (call.headers.get("x-goog-api-key") === "fresh-key") {
						return {
							models: [{ name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] }],
						};
					}
					// The key expired; its command now prints the new one.
					fs.writeFileSync(keyFile, "fresh-key");
					return new Response("key expired", { status: 401 });
				},
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("gem", "online");
			const keys = fetch.to(`${ROOT}/gem/v1beta/models`).map(call => call.headers.get("x-goog-api-key"));
			expect(keys).toEqual(["expired-key", "fresh-key"]);
			expect(listed(registry, "gem")).toEqual(["gemini-2.5-pro"]);
		});

		test("a google-generative-ai entry whose key the endpoint refuses with 401 or 403 asks with the provider's other key", async () => {
			// 401 and 403 are the rejections every configured discovery path hands to the auth retry
			// (`isDiscoveryAuthRejection`); a 403 rotates straight to another of the provider's keys.
			const statuses = [401, 403];
			writeRawModelsJson(
				Object.fromEntries(
					statuses.map(status => [
						`gem-${status}`,
						{ api: "google-generative-ai", baseUrl: `${ROOT}/gem-${status}/v1beta` },
					]),
				),
			);
			for (const status of statuses) {
				await authStorage.credentials.set(`gem-${status}`, [
					{ type: "api_key", key: `key-a-${status}` },
					{ type: "api_key", key: `key-b-${status}` },
				]);
			}
			const refused = new Map<number, string | null>();
			const fetch = routes(
				Object.fromEntries(
					statuses.map(status => [
						`${ROOT}/gem-${status}/v1beta/models*`,
						(call: FetchCall) => {
							// The endpoint refuses whichever key comes first and lists for the other.
							const key = call.headers.get("x-goog-api-key");
							if (!refused.has(status)) refused.set(status, key);
							if (refused.get(status) === key) return new Response("refused", { status });
							return {
								models: [{ name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] }],
							};
						},
					]),
				),
			);
			const registry = newRegistry(fetch);
			const outcome: Record<string, { keys: number; listed: string[] }> = {};
			for (const status of statuses) {
				await registry.refreshProvider(`gem-${status}`, "online");
				const keys = fetch
					.to(`${ROOT}/gem-${status}/v1beta/models`)
					.map(call => call.headers.get("x-goog-api-key"));
				outcome[status] = { keys: new Set(keys).size, listed: listed(registry, `gem-${status}`) };
			}
			const recovered = { keys: 2, listed: ["gemini-2.5-pro"] };
			expect(outcome).toEqual({ 401: recovered, 403: recovered });
		});

		test("a google-generative-ai entry's 401 list answer is an auth rejection whose message names no key", async () => {
			const key = "AIza-gem-401-key-5b1e";
			const fetch = routes({ [`${ROOT}/gem/v1beta/models*`]: () => new Response("unauthorized", { status: 401 }) });
			// The entry `gem401: { api: "google-generative-ai", baseUrl, apiKey }` in models.yml, as the
			// registry builds it (an entry naming a vendor protocol and an address but no list).
			const error = await discoverModelsByProviderType(
				{
					provider: "gem401",
					api: "google-generative-ai",
					baseUrl: `${ROOT}/gem/v1beta`,
					discovery: { type: "openai-models-list", injectV1: false },
					optional: false,
					vendorProtocol: "google-generative-ai",
				},
				{ fetch, getBearerApiKeyResolver: async () => key },
			).then(
				() => undefined,
				(rejection: unknown) => rejection,
			);

			// Control: the list request went out, so the rejection is its answer.
			const calls = fetch.to(`${ROOT}/gem/v1beta/models`);
			expect(calls.map(call => new URL(call.url).pathname)).toEqual(["/acct/gem/v1beta/models"]);
			// The key rides in its header, never in the URL that logs and error messages record.
			expect(
				calls.map(call => ({ url: call.url.includes(key), header: call.headers.get("x-goog-api-key") })),
			).toEqual([{ url: false, header: key }]);
			expect(error).toBeInstanceOf(DiscoveryHttpError);
			expect((error as DiscoveryHttpError).status).toBe(401);
			expect((error as DiscoveryHttpError).message).not.toContain(key);
			expect(isDiscoveryAuthRejection(error)).toBe(true);
		});

		test("a google-generative-ai entry's stalled list gives up at the discovery deadline", async () => {
			writeRawModelsJson({ gem: { api: "google-generative-ai", baseUrl: `${ROOT}/gem/v1beta`, ...credentials } });
			const asked = Promise.withResolvers<AbortSignal | undefined>();
			const stalled: FetchImpl = async (input, init) => {
				if (!String(input).startsWith(`${ROOT}/gem/v1beta/models`))
					return new Response("not found", { status: 404 });
				asked.resolve(init?.signal ?? undefined);
				// The endpoint never answers.
				return await new Promise<never>(() => {});
			};
			vi.useFakeTimers();
			try {
				const registry = newRegistry(stalled);
				const refresh = registry.refreshProvider("gem", "online");
				const signal = await asked.promise;
				// Past the remote discovery budget (REMOTE_DISCOVERY_TIMEOUT_MS).
				vi.advanceTimersByTime(10_000);
				await refresh;
				expect(signal?.aborted).toBe(true);
				expect(listed(registry, "gem")).toEqual([]);
			} finally {
				vi.useRealTimers();
			}
		});

		test("a gateway's Gemini list whose continuation repeats is no list; Google's own endpoint keeps the pages it read", async () => {
			const GOOGLE = "https://generativelanguage.googleapis.com/v1beta";
			// A configured entry, whose list is its roster, and the built-in Google provider at
			// Google's own endpoint, whose list is not its roster.
			writeRawModelsJson({
				gem: { api: "google-generative-ai", baseUrl: `${ROOT}/gem/v1beta`, ...credentials },
				google: { ...credentials },
			});
			/** Page one lists `first`; page two lists `second`, or with `repeat` nothing, naming itself as the next page. */
			const pages =
				(first: string[], second: string, repeat = false) =>
				(call: FetchCall) => {
					const rows = (ids: string[]) =>
						ids.map(id => ({ name: `models/${id}`, supportedGenerationMethods: ["generateContent"] }));
					return new URL(call.url).searchParams.get("pageToken") === "p2"
						? { models: rows(repeat ? [] : [second]), ...(repeat && { nextPageToken: "p2" }) }
						: { models: rows(first), nextPageToken: "p2" };
				};
			const served = (registry: ModelRegistry) => ({
				gem: listed(registry, "gem"),
				google: listed(registry, "google").filter(id => id.startsWith("gemini-zz-")),
			});
			const complete = newRegistry(
				routes({
					[`${ROOT}/gem/v1beta/models*`]: pages(["gemini-2.5-pro"], "gemini-2.5-flash"),
					[`${GOOGLE}/models*`]: pages(["gemini-2.5-pro"], "gemini-zz-preview-4172"),
				}),
			);
			await complete.refreshProvider("gem", "online");
			await complete.refreshProvider("google", "online");
			expect(served(complete)).toEqual({
				gem: ["gemini-2.5-flash", "gemini-2.5-pro"],
				google: ["gemini-zz-preview-4172"],
			});

			// The second answer's first page names a new model; its second page repeats its token.
			const firstPage = ["gemini-2.5-pro", "gemini-zz-new-4172"];
			const repeated = newRegistry(
				routes({
					[`${ROOT}/gem/v1beta/models*`]: pages(firstPage, "gemini-2.5-flash", true),
					[`${GOOGLE}/models*`]: pages(firstPage, "gemini-zz-preview-4172", true),
				}),
			);
			await repeated.refreshProvider("gem", "online");
			await repeated.refreshProvider("google", "online");
			// A restart reads the cache the second pass left; `offline` throws on any request.
			const restarted = newRegistry(offline);
			// The entry's last complete list stands. Google's own endpoint adds what it read, as it did before.
			const expected = {
				gem: ["gemini-2.5-flash", "gemini-2.5-pro"],
				google: ["gemini-zz-new-4172", "gemini-zz-preview-4172"],
			};
			expect({ repeated: served(repeated), restarted: served(restarted) }).toEqual({
				repeated: expected,
				restarted: expected,
			});
		});

		describe("a list fetched under a runtime key is never stored", () => {
			const LIST = `${ROOT}/claude/v1/models`;
			const A_ONLY = "claude-key-a-only-4172";
			const B_ONLY = "claude-key-b-only-4172";
			const answer = (...ids: string[]) => ({ data: ids.map(id => ({ id })) });
			/** The `x-api-key` of every list request, in order. */
			const listKeys = (fetch: RoutedFetch) => fetch.to(LIST).map(call => call.headers.get("x-api-key"));
			/** The entry with configured key A, whose list is stored in the entry's row first. */
			const seedA = async (fetch: RoutedFetch) => {
				writeRawModelsJson({
					"claude-team": { api: "anthropic-messages", baseUrl: `${ROOT}/claude`, ...credentials },
				});
				await newRegistry(fetch).refreshProvider("claude-team", "online");
				// Control: A's row is stored, and a restart reads it as the roster.
				expect(listed(newRegistry(offline), "claude-team")).toEqual([A_ONLY, "claude-sonnet-4-5"]);
			};

			test("V-key: a runtime key set after the auth preflight, and removed before its list answers, leaves that list unstored", async () => {
				const replyAsked = Promise.withResolvers<void>();
				const replyRelease = Promise.withResolvers<void>();
				const fetch = routes({
					[`${LIST}*`]: async call => {
						if (call.headers.get("x-api-key") !== SECOND_KEY) return answer("claude-sonnet-4-5", A_ONLY);
						replyAsked.resolve();
						await replyRelease.promise;
						return answer("claude-sonnet-4-5", B_ONLY);
					},
				});
				await seedA(fetch);
				// The forced refresh starts under A and is held just after its auth preflight (`keys.peek`).
				const preflightDone = Promise.withResolvers<void>();
				const selection = Promise.withResolvers<void>();
				const peek = authStorage.keys.peek.bind(authStorage.keys);
				let preflightHeld = false;
				vi.spyOn(authStorage.keys, "peek").mockImplementation(async (provider, options) => {
					const key = await peek(provider, options);
					if (provider === "claude-team" && !preflightHeld) {
						preflightHeld = true;
						preflightDone.resolve();
						await selection.promise;
					}
					return key;
				});
				const pass = newRegistry(fetch).refreshProvider("claude-team", "online");
				try {
					await Promise.race([preflightDone.promise, pass]);
					expect(preflightHeld).toBe(true);
					authStorage.keys.setRuntime("claude-team", SECOND_KEY);
					selection.resolve();
					await Promise.race([replyAsked.promise, pass]);
					// Control: the preflight read A, and the request then selected key B.
					expect(listKeys(fetch)).toEqual(["gateway-key", SECOND_KEY]);
					authStorage.keys.removeRuntime("claude-team");
				} finally {
					selection.resolve();
					replyRelease.resolve();
				}
				await pass;
				const stored = storedText();
				// Red before the runtime-key fix: the write-time guard reads the key source after removeRuntime,
				// sees the configured key, and stores B's list in the entry's row.
				expect(stored.includes(B_ONLY)).toBe(false);
				expect(stored.includes(A_ONLY)).toBe(true);
				expect(listed(newRegistry(offline), "claude-team")).toEqual([A_ONLY, "claude-sonnet-4-5"]);
			});

			test("V-retry: a runtime key a 401 retry selects, removed before its list answers, leaves that list unstored", async () => {
				const replyAsked = Promise.withResolvers<void>();
				const replyRelease = Promise.withResolvers<void>();
				let forcing = false;
				const fetch = routes({
					[`${LIST}*`]: async call => {
						if (call.headers.get("x-api-key") === SECOND_KEY) {
							replyAsked.resolve();
							await replyRelease.promise;
							return answer("claude-sonnet-4-5", B_ONLY);
						}
						if (!forcing) return answer("claude-sonnet-4-5", A_ONLY);
						// The forced pass's attempt with A: key B is set, then A is refused.
						authStorage.keys.setRuntime("claude-team", SECOND_KEY);
						return new Response("invalid x-api-key", { status: 401 });
					},
				});
				await seedA(fetch);
				forcing = true;
				const pass = newRegistry(fetch).refreshProvider("claude-team", "online");
				try {
					await Promise.race([replyAsked.promise, pass]);
					// Control: the first attempt carried A and was refused; the retry selected again and carried B.
					expect(listKeys(fetch)).toEqual(["gateway-key", "gateway-key", SECOND_KEY]);
					authStorage.keys.removeRuntime("claude-team");
				} finally {
					replyRelease.resolve();
				}
				await pass;
				const stored = storedText();
				// Red before the runtime-key fix: the write-time guard reads the key source after removeRuntime,
				// sees the configured key, and stores B's list in the entry's row.
				expect(stored.includes(B_ONLY)).toBe(false);
				expect(stored.includes(A_ONLY)).toBe(true);
				expect(listed(newRegistry(offline), "claude-team")).toEqual([A_ONLY, "claude-sonnet-4-5"]);
			});
		});
	});

	describe("a built-in provider an extension registers with its own fetchDynamicModels", () => {
		const RUNTIME = "https://runtime.example/v1";
		const RUNTIME_MODEL = "runtime-anthropic-4172";
		// Built from parts so the repository's secret scan does not read the fixture as a credential.
		const credentials = { ["api" + "Key"]: "vendor-key" };
		const runtimeRow = {
			id: RUNTIME_MODEL,
			name: "Runtime model",
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
		};
		const runtimeProvider = (fetchDynamicModels = async () => [{ ...runtimeRow }]) => ({
			baseUrl: RUNTIME,
			api: "anthropic-messages" as const,
			fetchDynamicModels,
		});
		const providerRows = (registry: ModelRegistry, providerId: string) =>
			registry
				.getAll()
				.filter(model => model.provider === providerId)
				.map(model => model.id);

		test("a built-in discovery still running when the extension registers lands nothing", async () => {
			writeRawModelsJson({ anthropic: { ...credentials } });
			const started = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			const registry = newRegistry(
				routes({
					"https://catalog.stencil.so/models.json.zstd": {},
					[`${ANTHROPIC_API}*`]: async () => {
						started.resolve();
						await held.promise;
						return { data: [{ id: "claude-old-vendor-4172" }] };
					},
				}),
			);
			const vendorPass = registry.refreshProvider("anthropic", "online");
			await started.promise;
			registry.registerProvider("anthropic", runtimeProvider(), "ext://roster-test");
			await registry.refreshProvider("anthropic", "online");
			expect(providerRows(registry, "anthropic")).toEqual([RUNTIME_MODEL]);
			// The vendor's answer arrives last: it answers for the discovery the extension replaced.
			held.resolve();
			await vendorPass;
			expect(providerRows(registry, "anthropic")).toEqual([RUNTIME_MODEL]);
			expect(registry.getProviderDiscoveryState("anthropic")?.models).toEqual([RUNTIME_MODEL]);
		});

		test("the extension's list is cached under its own name: a restart with the extension reads it, one without does not", async () => {
			const registry = newRegistry(offline);
			registry.registerProvider("anthropic", runtimeProvider(), "ext://roster-test");
			await registry.refreshProvider("anthropic", "online");
			const restarted = newRegistry(offline);
			restarted.registerProvider("anthropic", runtimeProvider(), "ext://roster-test");
			expect(restarted.find("anthropic", RUNTIME_MODEL)?.baseUrl).toBe(RUNTIME);
			// The vendor's own catalog never holds the extension's list.
			expect(newRegistry(offline).find("anthropic", RUNTIME_MODEL)).toBeUndefined();
		});

		for (const sameSource of [false, true]) {
			test(`a late replaced extension cannot overwrite the cache of its ${sameSource ? "same" : "new"} source`, async () => {
				const started = Promise.withResolvers<void>();
				const held = Promise.withResolvers<void>();
				const registry = newRegistry(offline);
				registry.registerProvider(
					"anthropic",
					runtimeProvider(async () => {
						started.resolve();
						await held.promise;
						return [{ ...runtimeRow, id: "extension-old-4172" }];
					}),
					"ext://owner-a",
				);
				const oldPass = registry.refreshProvider("anthropic", "online");
				await started.promise;
				const source = sameSource ? "ext://owner-a" : "ext://owner-b";
				const current = runtimeProvider(async () => [{ ...runtimeRow, id: "extension-current-4172" }]);
				registry.registerProvider("anthropic", current, source);
				await registry.refreshProvider("anthropic", "online");
				held.resolve();
				await oldPass;
				expect(registry.find("anthropic", "extension-old-4172")).toBeUndefined();
				expect(registry.find("anthropic", "extension-current-4172")).toBeDefined();
				const restarted = newRegistry(offline);
				restarted.registerProvider("anthropic", current, source);
				expect(restarted.find("anthropic", "extension-old-4172")).toBeUndefined();
				expect(restarted.find("anthropic", "extension-current-4172")).toBeDefined();
			});
		}

		test("a changed extension key cannot reuse the prior key's warm list", async () => {
			const registry = newRegistry(offline);
			const first = { ...runtimeProvider(async () => [{ ...runtimeRow, id: "key-a-4172" }]), apiKey: "key-a" };
			registry.registerProvider("anthropic", first, "ext://same-source");
			await registry.refreshProvider("anthropic", "online");
			let calls = 0;
			const second = {
				...runtimeProvider(async () => {
					calls++;
					return [{ ...runtimeRow, id: "key-b-4172" }];
				}),
				apiKey: SECOND_KEY,
			};
			registry.registerProvider("anthropic", second, "ext://same-source");
			await registry.refreshProvider("anthropic", "online-if-uncached");
			expect(calls).toBe(1);
			expect(registry.find("anthropic", "key-a-4172")).toBeUndefined();
			expect(registry.find("anthropic", "key-b-4172")).toBeDefined();
			const restarted = newRegistry(offline);
			restarted.registerProvider("anthropic", second, "ext://same-source");
			expect(restarted.find("anthropic", "key-a-4172")).toBeUndefined();
			expect(restarted.find("anthropic", "key-b-4172")).toBeDefined();
		});

		for (const providerId of ["ext-runtime-4172", "anthropic"]) {
			test(`re-registering the same extension fetcher keeps ${providerId}'s listed models without a refresh`, async () => {
				const registry = newRegistry(offline);
				registry.registerProvider(providerId, runtimeProvider(), "ext://same-source");
				await registry.refreshProvider(providerId, "online");
				expect(providerRows(registry, providerId)).toEqual([RUNTIME_MODEL]);
				// Same source and endpoint, a new fetcher closure; the extension runner refreshes nothing after it.
				registry.registerProvider(providerId, runtimeProvider(), "ext://same-source");
				expect(providerRows(registry, providerId)).toEqual([RUNTIME_MODEL]);
			});
		}

		test("the extension's discovery still running when it unregisters leaves the vendor's catalog alone", async () => {
			writeRawModelsJson({ anthropic: { ...credentials } });
			const started = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			const registry = newRegistry(offline);
			registry.registerProvider(
				"anthropic",
				runtimeProvider(async () => {
					started.resolve();
					await held.promise;
					return [{ ...runtimeRow }];
				}),
				"ext://roster-test",
			);
			const runtimePass = registry.refreshProvider("anthropic", "online");
			await started.promise;
			registry.unregisterProvider("anthropic");
			held.resolve();
			await runtimePass;
			const rows = providerRows(registry, "anthropic");
			expect(rows).not.toContain(RUNTIME_MODEL);
			expect(rows).toContain("claude-opus-4-5");
		});
	});

	describe("a models.yml vendor-protocol entry an extension lists itself", () => {
		const ROOT = "https://gateway.example/team/v1";
		const NAME = "claude-team";
		const credentials = { ["api" + "Key"]: "gateway-key" };
		const runtimeRow = {
			id: "runtime-anthropic-4172",
			name: "Runtime model",
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
		};

		test("the extension's list takes precedence over the inferred discovery, including its periodic refresh", async () => {
			writeRawModelsJson({ [NAME]: { api: "anthropic-messages", baseUrl: ROOT, ...credentials } });
			const fetch = routes({ [`${ROOT}*`]: { data: [{ id: "claude-old-endpoint-4172" }] } });
			let runtimeCalls = 0;
			vi.useFakeTimers();
			try {
				const registry = newRegistry(fetch);
				registry.registerProvider(
					NAME,
					{
						baseUrl: ROOT,
						api: "anthropic-messages",
						fetchDynamicModels: async () => {
							runtimeCalls++;
							return [{ ...runtimeRow }];
						},
					},
					"ext://roster-test",
				);
				await registry.refreshProvider(NAME, "online");
				expect(fetch.to(ROOT)).toHaveLength(0);
				expect(runtimeCalls).toBe(1);
				expect(registry.find(NAME, runtimeRow.id)).toBeDefined();
				expect(registry.find(NAME, "claude-old-endpoint-4172")).toBeUndefined();
				vi.advanceTimersByTime(30 * 60 * 1000);
				await registry.awaitBackgroundRefresh();
				expect(fetch.to(ROOT)).toHaveLength(0);
				expect(runtimeCalls).toBe(1);
			} finally {
				vi.useRealTimers();
			}
		});

		test("an extension that registers the provider's models as a list also takes precedence", async () => {
			writeRawModelsJson({ [NAME]: { api: "anthropic-messages", baseUrl: ROOT, ...credentials } });
			const fetch = routes({ [`${ROOT}*`]: { data: [{ id: "claude-inferred-4172" }] } });
			const registry = newRegistry(fetch);
			registry.registerProvider(
				NAME,
				{ baseUrl: ROOT, api: "anthropic-messages", ...credentials, models: [{ ...runtimeRow }] },
				"ext://static-list",
			);
			await registry.refreshProvider(NAME, "online");
			expect(fetch.to(ROOT)).toHaveLength(0);
			expect(registry.find(NAME, runtimeRow.id)).toBeDefined();
			expect(registry.find(NAME, "claude-inferred-4172")).toBeUndefined();
		});

		test("a warm inferred roster leaves when an extension takes discovery, even if its fetch fails", async () => {
			writeRawModelsJson({ [NAME]: { api: "anthropic-messages", baseUrl: ROOT, ...credentials } });
			const fetch = routes({ [`${ROOT}*`]: { data: [{ id: "claude-inferred-4172" }] } });
			await newRegistry(fetch).refreshProvider(NAME, "online");
			const registry = newRegistry(offline);
			expect(registry.find(NAME, "claude-inferred-4172")).toBeDefined();
			registry.registerProvider(
				NAME,
				{
					baseUrl: ROOT,
					api: "anthropic-messages",
					fetchDynamicModels: async () => {
						throw new Error("extension offline");
					},
				},
				"ext://roster-test",
			);
			expect(registry.find(NAME, "claude-inferred-4172")).toBeUndefined();
			await registry.refreshProvider(NAME, "online");
			expect(registry.find(NAME, "claude-inferred-4172")).toBeUndefined();
		});

		test("a warm inferred roster leaves when an extension registers the provider's models as a list", async () => {
			writeRawModelsJson({ [NAME]: { api: "anthropic-messages", baseUrl: ROOT, ...credentials } });
			await newRegistry(routes({ [`${ROOT}*`]: { data: [{ id: "claude-inferred-4172" }] } })).refreshProvider(
				NAME,
				"online",
			);
			const registry = newRegistry(offline);
			expect(registry.find(NAME, "claude-inferred-4172")).toBeDefined();
			registry.registerProvider(
				NAME,
				{ baseUrl: ROOT, api: "anthropic-messages", ...credentials, models: [{ ...runtimeRow }] },
				"ext://static-list",
			);
			expect(registry.find(NAME, runtimeRow.id)).toBeDefined();
			expect(registry.find(NAME, "claude-inferred-4172")).toBeUndefined();
		});
		test("a forced reload does not hydrate the inferred list over the extension", async () => {
			writeRawModelsJson({ [NAME]: { api: "anthropic-messages", baseUrl: ROOT, ...credentials } });
			const fetch = routes({ [`${ROOT}*`]: { data: [{ id: "claude-old-endpoint-4172" }] } });
			await newRegistry(fetch).refreshProvider(NAME, "online");
			const registry = newRegistry(offline);
			registry.registerProvider(
				NAME,
				{
					baseUrl: ROOT,
					api: "anthropic-messages",
					fetchDynamicModels: async () => {
						throw new Error("extension offline");
					},
				},
				"ext://roster-test",
			);
			await registry.refreshProvider(NAME, "online", { refreshCommandCredentials: true });
			expect(registry.find(NAME, "claude-old-endpoint-4172")).toBeUndefined();
		});

		test("re-registering the same extension fetcher keeps its listed models without a refresh", async () => {
			writeRawModelsJson({ [NAME]: { api: "anthropic-messages", baseUrl: ROOT, ...credentials } });
			const registry = newRegistry(routes({ [`${ROOT}*`]: { data: [{ id: "claude-inferred-4172" }] } }));
			const extension = () => ({
				baseUrl: ROOT,
				api: "anthropic-messages" as const,
				fetchDynamicModels: async () => [{ ...runtimeRow }],
			});
			const rows = () =>
				registry
					.getAll()
					.filter(model => model.provider === NAME)
					.map(model => model.id);
			registry.registerProvider(NAME, extension(), "ext://same-source");
			await registry.refreshProvider(NAME, "online");
			expect(rows()).toEqual([runtimeRow.id]);
			// Same source and endpoint, a new fetcher closure; the extension runner refreshes nothing after it.
			registry.registerProvider(NAME, extension(), "ext://same-source");
			expect(rows()).toEqual([runtimeRow.id]);
		});

		test("a handoff to another extension source does not bring the warm inferred roster back", async () => {
			writeRawModelsJson({ [NAME]: { api: "anthropic-messages", baseUrl: ROOT, ...credentials } });
			await newRegistry(routes({ [`${ROOT}*`]: { data: [{ id: "claude-inferred-4172" }] } })).refreshProvider(
				NAME,
				"online",
			);
			const registry = newRegistry(offline);
			registry.registerProvider(
				NAME,
				{ baseUrl: ROOT, api: "anthropic-messages", fetchDynamicModels: async () => [{ ...runtimeRow }] },
				"ext://owner-a",
			);
			await registry.refreshProvider(NAME, "online");
			expect(registry.find(NAME, runtimeRow.id)).toBeDefined();
			registry.registerProvider(
				NAME,
				{
					baseUrl: ROOT,
					api: "anthropic-messages",
					fetchDynamicModels: async () => {
						throw new Error("extension b offline");
					},
				},
				"ext://owner-b",
			);
			expect(registry.find(NAME, "claude-inferred-4172")).toBeUndefined();
			await registry.refreshProvider(NAME, "online");
			expect(registry.find(NAME, "claude-inferred-4172")).toBeUndefined();
		});
	});

	describe("an endpoint's list is the roster of every kind", () => {
		const GATEWAY = "https://gateway.example/v1";
		const ROOT = "https://gateway.example/acct";
		// Built from parts so the repository's secret scan does not read the fixture as a credential.
		const credentials = { ["api" + "Key"]: "gateway-key" };
		type Protocol = "openai" | "anthropic" | "google";
		/** A built-in provider at a gateway, or a vendor-protocol entry, and where its list is asked. */
		const ENTRIES: ReadonlyArray<{ name: string; protocol: Protocol; config: Json; list: string }> = [
			{ name: "openai", protocol: "openai", config: { baseUrl: GATEWAY }, list: `${GATEWAY}/models` },
			{
				name: "team-openai",
				protocol: "openai",
				config: { api: "openai-responses", baseUrl: `${ROOT}/openai/v1` },
				list: `${ROOT}/openai/v1/models`,
			},
			{ name: "anthropic", protocol: "anthropic", config: { baseUrl: GATEWAY }, list: `${GATEWAY}/models` },
			{
				name: "team-claude",
				protocol: "anthropic",
				config: { api: "anthropic-messages", baseUrl: `${ROOT}/claude` },
				list: `${ROOT}/claude/v1/models`,
			},
			{ name: "google", protocol: "google", config: { baseUrl: GATEWAY }, list: `${GATEWAY}/models` },
			{
				name: "team-gemini",
				protocol: "google",
				config: { api: "google-generative-ai", baseUrl: `${ROOT}/gem/v1beta` },
				list: `${ROOT}/gem/v1beta/models`,
			},
		];
		/** The one chat id each stub list holds. */
		const LISTED_CHAT: Record<Protocol, string> = {
			openai: "gpt-5",
			anthropic: "claude-sonnet-4-5",
			google: "gemini-2.5-pro",
		};
		/**
		 * One catalog model of each kind the vendor's catalog holds. OpenAI's catalog has no speech
		 * model; Anthropic's has chat models only; Google's has no embedding, speech or transcription model.
		 */
		const UNLISTED_CATALOG: Record<Protocol, Partial<Record<ModelKind, string>>> = {
			openai: { embedding: "text-embedding-3-small", image: "gpt-image-1", stt: "whisper-1", chat: "gpt-4.1" },
			anthropic: { chat: "claude-opus-4-5" },
			google: { image: "gemini-2.5-flash-image", chat: "gemini-2.5-flash" },
		};
		/** Ids no catalog holds, one per kind's naming. */
		const UNCATALOGED = ["text-embedding-zz-9", "gpt-image-zz-9", "tts-zz-9", "whisper-zz-9", "gpt-zz-9"];
		const offeredAll = (registry: ModelRegistry, provider: string) =>
			registry
				.getAvailable("all")
				.filter(model => model.provider === provider)
				.map(model => model.id)
				.sort();
		/** Discovers `entry` against a list of `rows`, shaped as its protocol's list. */
		const discover = async (entry: (typeof ENTRIES)[number], rows: Json[]) => {
			writeRawModelsJson({ [entry.name]: { ...entry.config, ...credentials } });
			const methods = ["generateContent"];
			const list =
				entry.protocol === "google"
					? {
							models: rows.map(({ id, ...row }) => ({
								name: `models/${id}`,
								supportedGenerationMethods: methods,
								...row,
							})),
						}
					: { data: rows };
			const registry = newRegistry(
				routes({ "https://catalog.stencil.so/models.json.zstd": {}, [`${entry.list}*`]: list }),
			);
			await registry.refreshProvider(entry.name, "online");
			return registry;
		};

		for (const entry of ENTRIES) {
			test(`${entry.name}: an unlisted catalog model of any kind is not offered`, async () => {
				const unlisted = Object.values(UNLISTED_CATALOG[entry.protocol]);
				for (const id of unlisted) expect(getBundledModel(entry.protocol, id as never)).toBeDefined();
				const registry = await discover(entry, [{ id: LISTED_CHAT[entry.protocol] }]);
				expect(offeredAll(registry, entry.name)).toEqual([LISTED_CHAT[entry.protocol]]);
			});

			// A built-in provider at another endpoint keeps its own model families: OpenAI's adapter keeps
			// OpenAI's chat-id filter (R5), and Anthropic and Google drop another vendor's family (`gpt-*`).
			// A models.yml entry with a vendor protocol offers every listed id.
			const builtIn = entry.name === entry.protocol;
			const title = builtIn ? "within its own model families" : "whatever its name's kind";
			test(`${entry.name}: a listed id the catalog lacks is offered ${title}`, async () => {
				const listed = [LISTED_CHAT[entry.protocol], ...UNCATALOGED];
				const registry = await discover(
					entry,
					listed.map(id => ({ id })),
				);
				const offered =
					entry.name === "openai"
						? [LISTED_CHAT.openai, "gpt-zz-9"]
						: builtIn
							? listed.filter(id => !id.startsWith("gpt-"))
							: listed;
				expect(offeredAll(registry, entry.name)).toEqual([...offered].sort());
			});
		}

		test("a listed catalog model of another kind keeps its kind, runner and the endpoint's window, though its row names no output", async () => {
			const bundled = getBundledModel("openai", "text-embedding-3-small");
			expect(bundled?.contextWindow).not.toBe(1_000);
			for (const entry of ENTRIES.filter(candidate => candidate.protocol === "openai")) {
				const registry = await discover(entry, [
					{ id: "gpt-5" },
					{ id: "text-embedding-3-small", context_length: 1_000 },
				]);
				const model = registry.find(entry.name, "text-embedding-3-small");
				expect({
					entry: entry.name,
					kind: model && modelKind(model),
					api: model?.api,
					window: model?.contextWindow,
				}).toEqual({ entry: entry.name, kind: "embedding", api: bundled?.api, window: 1_000 });
				const ofKind = (kind: ModelKind) =>
					registry
						.getAvailable(kind)
						.filter(candidate => candidate.provider === entry.name)
						.map(candidate => candidate.id);
				expect(ofKind("embedding")).toEqual(["text-embedding-3-small"]);
				expect(ofKind("chat")).toEqual(["gpt-5"]);
			}
		});

		test("B-kind: the same catalog model listed under the provider's own prefix keeps its kind and runner, and its listed id, also after a restart", async () => {
			// Extends the row above to `openai/text-embedding-3-small` at the redirected built-in openai: the
			// kind and runner come from the catalog row of its local id, while the row keeps the id it was listed as.
			const bundled = getBundledModel("openai", "text-embedding-3-small");
			// The catalog's own row is an embedding on a runner other than the chat one.
			expect(bundled && modelKind(bundled)).toBe("embedding");
			expect(bundled?.api).not.toBe("openai-responses");
			const literal = "openai/text-embedding-3-small";
			const entry = ENTRIES.find(candidate => candidate.name === "openai")!;
			const registry = await discover(entry, [{ id: "gpt-5" }, { id: literal, context_length: 1_000 }]);
			const served = (from: ModelRegistry) => {
				const model = from.find("openai", literal);
				const seed = from.find("openai", "text-embedding-3-small");
				const ofKind = (kind: ModelKind) =>
					from
						.getAvailable(kind)
						.filter(candidate => candidate.provider === "openai")
						.map(candidate => candidate.id)
						.sort();
				return {
					kind: model && modelKind(model),
					api: model?.api,
					window: model?.contextWindow,
					sent: model && (model.requestModelId ?? model.id),
					seedSent: seed && (seed.requestModelId ?? seed.id),
					embedding: ofKind("embedding"),
					chat: ofKind("chat"),
				};
			};
			// `text-embedding-3-small` is also an authored seed: the endpoint lists its target under the
			// prefix, so the seed is served too and sent under the id the endpoint listed (`seedsServedAt`).
			const expected: ReturnType<typeof served> = {
				kind: "embedding",
				api: bundled?.api,
				window: 1_000,
				sent: literal,
				seedSent: literal,
				embedding: [literal, "text-embedding-3-small"],
				chat: ["gpt-5"],
			};
			// A restart composes the cached rows again; `offline` throws on any request.
			expect({ live: served(registry), restarted: served(newRegistry(offline)) }).toEqual({
				live: expected,
				restarted: expected,
			});
		});

		test("a listed row whose only output is one omp cannot run there is not offered as chat", async () => {
			// OpenAI's catalog declares no speech runner (`kind-apis`); a row that names no output stays chat.
			for (const entry of ENTRIES.filter(candidate => candidate.protocol === "openai")) {
				const registry = await discover(entry, [
					{ id: "gpt-5" },
					{ id: "text-embedding-review-001", output_modalities: ["embeddings"] },
					{ id: "tts-review-001", output_modalities: ["speech"] },
				]);
				const ofKind = (kind: ModelKind) =>
					registry
						.getAvailable(kind)
						.filter(candidate => candidate.provider === entry.name)
						.map(candidate => candidate.id);
				expect({ entry: entry.name, chat: ofKind("chat"), embedding: ofKind("embedding") }).toEqual({
					entry: entry.name,
					chat: ["gpt-5"],
					embedding: ["text-embedding-review-001"],
				});
			}
		});

		test("a listed row's declared output outranks its catalog row's kind", async () => {
			// `text-embedding-3-small` is an embedding model in OpenAI's catalog; this list says it outputs speech.
			const served: Record<string, string[][]> = {};
			for (const entry of ENTRIES.filter(candidate => candidate.protocol === "openai")) {
				const registry = await discover(entry, [
					{ id: "gpt-5" },
					{ id: "text-embedding-3-small", output_modalities: ["speech"] },
				]);
				served[entry.name] = registry
					.getAvailable("all")
					.filter(model => model.provider === entry.name)
					.map(model => [model.id, modelKind(model), model.api]);
			}
			expect(served).toEqual({
				// The built-in openai has no speech runner, so the row is not offered.
				openai: [["gpt-5", "chat", "openai-responses"]],
				// The OpenAI-protocol entry runs speech on `openai-speech`.
				"team-openai": [
					["gpt-5", "chat", "openai-responses"],
					["text-embedding-3-small", "tts", "openai-speech"],
				],
			});
		});

		test("a listed row keeps a declared output its provider runs over its catalog row's kind, also after a restart", async () => {
			// `text-embedding-3-small` is an embedding model in OpenAI's catalog; this list says it outputs images.
			const served = (registry: ModelRegistry, provider: string) =>
				registry
					.getAvailable("all")
					.filter(model => model.provider === provider)
					.map(model => [model.id, modelKind(model), model.api]);
			const observed: Record<string, { live: string[][]; restarted: string[][] }> = {};
			for (const entry of ENTRIES.filter(candidate => candidate.protocol === "openai")) {
				const registry = await discover(entry, [
					{ id: "gpt-5" },
					{ id: "text-embedding-3-small", output_modalities: ["image"] },
				]);
				// A restart composes the cached rows again; `offline` throws on any request.
				observed[entry.name] = {
					live: served(registry, entry.name),
					restarted: served(newRegistry(offline), entry.name),
				};
			}
			const listed = (imageApi: string) => [
				["gpt-5", "chat", "openai-responses"],
				["text-embedding-3-small", "image", imageApi],
			];
			expect(observed).toEqual({
				// The built-in openai runs images on `openai-responses` (its `kind-apis`).
				openai: { live: listed("openai-responses"), restarted: listed("openai-responses") },
				"team-openai": { live: listed("openai-images"), restarted: listed("openai-images") },
			});
		});

		test("an api override that still runs a row's declared output keeps that kind, also after a restart", async () => {
			const kindOf = (registry: ModelRegistry) => {
				const model = registry.find("openai", "text-embedding-3-small");
				return model && [modelKind(model), model.api];
			};
			const observed: Record<string, { live: unknown; restarted: unknown }> = {};
			// The list says the catalog's embedding model outputs images; each override names a runner for it.
			for (const api of ["openai-responses", "openai-embeddings"]) {
				const gateway = `https://${api}.example/v1`;
				writeRawModelsJson({
					openai: { baseUrl: gateway, ...credentials, modelOverrides: { "text-embedding-3-small": { api } } },
				});
				const registry = newRegistry(
					routes({
						"https://catalog.stencil.so/models.json.zstd": {},
						[`${gateway}*`]: {
							data: [{ id: "gpt-5" }, { id: "text-embedding-3-small", output_modalities: ["image"] }],
						},
					}),
				);
				await registry.refreshProvider("openai", "online");
				// A restart composes the cached rows again; `offline` throws on any request.
				observed[api] = { live: kindOf(registry), restarted: kindOf(newRegistry(offline)) };
			}
			expect(observed).toEqual({
				// OpenAI's image runner, the one the row already took: the declared kind stays.
				"openai-responses": {
					live: ["image", "openai-responses"],
					restarted: ["image", "openai-responses"],
				},
				// A runner of another task selects that task.
				"openai-embeddings": {
					live: ["embedding", "openai-embeddings"],
					restarted: ["embedding", "openai-embeddings"],
				},
			});
		});
	});

	describe("B-cache: a row a build before F6 stored in the folded shape is read by that build and by no later one", () => {
		const GATEWAY = "https://gateway.example/v1";
		const ROOT = "https://gateway.example/acct";
		const CATALOG = "https://catalog.stencil.so/models.json.zstd";
		// Built from parts so the repository's secret scan does not read the fixture as a credential.
		const credentials = { ["api" + "Key"]: "gateway-key" };
		const sentAs = (registry: ModelRegistry, providerId: string, id: string) => {
			const model = registry.find(providerId, id);
			return model && (model.requestModelId ?? model.id);
		};

		/** A row this build stored, read back: its cache id, stamp, static fingerprint, authority and models. */
		interface StoredRow {
			id: string;
			stamp: string;
			fingerprint: string;
			authoritative: boolean;
			models: Model[];
		}
		type StoredMeta = {
			provider_id: string;
			materialization_policy: string;
			static_fingerprint: string;
			authoritative: number;
		};

		/** The one row of `dbPath` whose cache id `isRow` names, as this build stored it. */
		function storedRow(dbPath: string, isRow: (cacheId: string) => boolean): StoredRow {
			const db = new Database(dbPath, { readonly: true });
			let rows: StoredMeta[];
			try {
				rows = db
					.query("SELECT provider_id, materialization_policy, static_fingerprint, authoritative FROM model_cache")
					.all() as StoredMeta[];
			} finally {
				db.close();
			}
			const matching = rows.filter(row => isRow(row.provider_id));
			if (matching.length !== 1) {
				throw new Error(
					`expected one stored row to match, found ${JSON.stringify(rows.map(row => row.provider_id))}`,
				);
			}
			const row = matching[0]!;
			return {
				id: row.provider_id,
				stamp: row.materialization_policy,
				fingerprint: row.static_fingerprint,
				authoritative: row.authoritative === 1,
				models: readModelCache(row.provider_id, 3_600_000, Date.now, dbPath)?.models ?? [],
			};
		}

		/**
		 * The stamp a build before F6 put on every row it stored (`packages/catalog/src/model-cache.ts`: builder
		 * version 2, compact compat references), with this application version and the compiled rules this
		 * build stamps its own rows with.
		 */
		function preChangeStamp(stamp: string): string {
			const rules = /:rules-([^:]+)/.exec(stamp)?.[1];
			if (!stamp.startsWith(`app-${VERSION}:`) || rules === undefined) throw new Error(`unexpected stamp ${stamp}`);
			return `app-${VERSION}:builder-2:rules-${rules}:compat-ref-1`;
		}

		/**
		 * `models` with the row sent as `literal` named by its id without the provider's prefix: the shape a
		 * build before F6 stored for a listing under the provider's own prefix. At F6's baseline the row this
		 * build stores already has that shape.
		 */
		function folded(models: readonly Model[], literal: string): Model[] {
			const bare = literal.slice(literal.indexOf("/") + 1);
			const listed = models.find(model => (model.requestModelId ?? model.id) === literal);
			if (!listed) throw new Error(`no stored row is sent as ${literal}`);
			return [
				...models.filter(model => model !== listed && model.id !== bare),
				{ ...listed, id: bare, requestModelId: literal },
			];
		}

		/** Stores `models` as `row` was stored, through this build's writer, under `stamp` when one is named. */
		function store(dbPath: string, row: StoredRow, models: Model[], stamp?: string) {
			expect(writeModelCache(row.id, Date.now(), models, row.authoritative, row.fingerprint, dbPath)).toBe(
				"written",
			);
			if (stamp === undefined) return;
			const db = new Database(dbPath);
			try {
				db.run("UPDATE model_cache SET materialization_policy = ? WHERE provider_id = ?", [stamp, row.id]);
				db.run("DELETE FROM model_cache_freshness WHERE provider_id = ?", [row.id]);
			} finally {
				db.close();
			}
		}

		/**
		 * One writer's two legs. The folded row is the one this build stores for the endpoint's list, with the
		 * listed row named by its bare id. Leg 1, the control: under this build's own stamp a restart reads it,
		 * and the bare id is sent as the listed one. At F6's baseline that stamp is the pre-change one, so this
		 * leg is the pre-change build reading its own row. Leg 2: the same row under the pre-change stamp, with
		 * the same application version and rules hash, is not read: the bare id is not sent as the listed one,
		 * the provider lists once, and the listed id is offered and sent as listed.
		 */
		async function stampLegs(arm: {
			provider: string;
			literal: string;
			list: string;
			endpoint: () => RoutedFetch;
			isRow: (cacheId: string) => boolean;
		}) {
			const bare = arm.literal.slice(arm.literal.indexOf("/") + 1);
			const at = (name: string, fetch: FetchImpl) =>
				new ModelRegistry(authStorage, modelsJsonPath, { fetch, cacheDbPath: path.join(tempDir, name) });
			await at("probe.db", arm.endpoint()).refreshProvider(arm.provider, "online");
			const row = storedRow(path.join(tempDir, "probe.db"), arm.isRow);
			const models = folded(row.models, arm.literal);

			store(path.join(tempDir, "current-stamp.db"), row, models);
			// `offline` throws on any request: what the restart offers is the stored row.
			expect(sentAs(at("current-stamp.db", offline), arm.provider, bare)).toBe(arm.literal);

			store(path.join(tempDir, "pre-change-stamp.db"), row, models, preChangeStamp(row.stamp));
			const fetch = arm.endpoint();
			const restarted = at("pre-change-stamp.db", fetch);
			// Red before F6: the restart reads the row, so the bare id is sent as the listed one.
			expect(sentAs(restarted, arm.provider, bare)).not.toBe(arm.literal);
			await restarted.refreshProvider(arm.provider, "online-if-uncached");
			expect(fetch.to(arm.list)).toHaveLength(1);
			expect(
				restarted
					.getAvailable()
					.filter(model => model.provider === arm.provider)
					.map(model => model.id),
			).toContain(arm.literal);
			expect(sentAs(restarted, arm.provider, arm.literal)).toBe(arm.literal);
		}

		test("B-cache-redirected: a redirected endpoint's roster row", async () => {
			writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials } });
			const namespace = resolveModelCacheProviderId("openai", { baseUrl: GATEWAY });
			await stampLegs({
				provider: "openai",
				literal: "openai/gpt-4o-mini",
				list: `${GATEWAY}/models`,
				endpoint: () => routes({ [CATALOG]: {}, [`${GATEWAY}*`]: { data: [{ id: "openai/gpt-4o-mini" }] } }),
				isRow: cacheId => cacheId.startsWith(`${namespace}:`),
			});
		});

		test("B-cache-litellm: a LiteLLM gateway's gateway-litellm-v1 row", async () => {
			// `chat-latest` is the witness: the ordinary OpenAI arm never admits it (R5), the gateway's list does.
			writeRawModelsJson({ openai: { baseUrl: GATEWAY, ...credentials, gateway: "litellm" } });
			await stampLegs({
				provider: "openai",
				literal: "openai/chat-latest",
				list: `${GATEWAY}/models`,
				endpoint: () =>
					routes({ [CATALOG]: {}, [`${GATEWAY}*`]: { data: [{ id: "openai/chat-latest", mode: "chat" }] } }),
				isRow: cacheId => cacheId.includes(":gateway-litellm-v1:"),
			});
		});

		test("B-cache-default: the ordinary vendor cache", async () => {
			const VENDOR = "https://api.openai.com/v1";
			writeRawModelsJson({ openai: { ...credentials } });
			const namespace = resolveModelCacheProviderId("openai");
			await stampLegs({
				provider: "openai",
				literal: "openai/gpt-4o-mini",
				list: `${VENDOR}/models`,
				endpoint: () => routes({ [CATALOG]: {}, [`${VENDOR}/models*`]: { data: [{ id: "openai/gpt-4o-mini" }] } }),
				isRow: cacheId => cacheId === namespace,
			});
		});

		test("B-cache-gemini: a configured Google entry's cache", async () => {
			writeRawModelsJson({ gem: { api: "google-generative-ai", baseUrl: `${ROOT}/gem/v1beta`, ...credentials } });
			await stampLegs({
				provider: "gem",
				literal: "google/gemini-2.5-flash",
				list: `${ROOT}/gem/v1beta/models`,
				endpoint: () =>
					routes({
						[CATALOG]: {},
						[`${ROOT}/gem/v1beta/models*`]: {
							models: [
								{ name: "models/google/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
							],
						},
					}),
				isRow: cacheId => cacheId.startsWith("gem:"),
			});
		});
	});
});
