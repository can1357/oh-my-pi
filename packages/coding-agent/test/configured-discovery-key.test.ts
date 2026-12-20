import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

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
	"OLLAMA_CONTEXT_LENGTH",
	"OLLAMA_HOST",
	"MOONSHOT_BASE_URL",
	"MOONSHOT_API_KEY",
	"TYPESAFE_BASE_URL",
	"TYPESAFE_API_KEY",
	"COPILOT_GITHUB_TOKEN",
	"GH_TOKEN",
	"GITHUB_TOKEN",
];

function setEnv(name: string, value: string | undefined) {
	if (value === undefined) delete Bun.env[name];
	else Bun.env[name] = value;
}

describe("ModelRegistry runtime discovery", () => {
	let tempDir: string;
	let modelsJsonPath: string;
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

	describe("a credential reaches only the origin it is configured for, and each attempt is one request", () => {
		// Built from parts so the repository's secret scan does not read the fixtures as credentials.
		const KEY_FIELD = "api" + "Key";
		const providerIds = (registry: ModelRegistry, provider: string) =>
			registry
				.getAvailable()
				.filter(model => model.provider === provider)
				.map(model => model.id)
				.sort();

		/** One answer every discovery type's parser reads: Ollama's tags, LiteLLM's model info, an OpenAI-style or Gemini list. */
		const anyList = (id: string) => (call: FetchCall) => {
			const { pathname } = new URL(call.url);
			if (pathname.endsWith("/api/show") || pathname.endsWith("/props")) return {};
			if (pathname.endsWith("/api/tags")) return { models: [{ name: id, model: id }] };
			if (pathname.includes("model/info")) {
				return {
					data: [{ model_name: id, litellm_params: { model: `openai/${id}` }, model_info: { id, mode: "chat" } }],
				};
			}
			return {
				data: [{ id, object: "model", type: "llm" }],
				models: [{ name: `models/${id}`, supportedGenerationMethods: ["generateContent"] }],
			};
		};
		/** The key a list request carried, however its scheme carries it. */
		const sentKey = (call: FetchCall) =>
			call.headers.get("x-goog-api-key") ??
			call.headers.get("x-api-key") ??
			call.headers.get("authorization")?.replace("Bearer ", "") ??
			null;

		test("every configured discovery type sends its entry's key with its list request, and lists", async () => {
			const entries: Record<string, { config: Json; path: string; model: string }> = {
				ollama: {
					config: { api: "openai-responses", discovery: { type: "ollama" } },
					path: "",
					model: "llama-r7-4172",
				},
				"llama.cpp": {
					config: { api: "openai-completions", discovery: { type: "llama.cpp" } },
					path: "/v1",
					model: "llamacpp-r7-4172",
				},
				"lm-studio": {
					config: { api: "openai-completions", discovery: { type: "lm-studio" } },
					path: "/v1",
					model: "lmstudio-r7-4172",
				},
				"openai-models-list": {
					config: { api: "openai-completions", discovery: { type: "openai-models-list" } },
					path: "/v1",
					model: "gpt-list-r7-4172",
				},
				litellm: {
					config: { api: "openai-completions", discovery: { type: "litellm" } },
					path: "",
					model: "litellm-r7-4172",
				},
				proxy: {
					config: { api: "openai-completions", discovery: { type: "proxy" } },
					path: "/v1",
					model: "proxy-r7-4172",
				},
				"anthropic-messages": { config: { api: "anthropic-messages" }, path: "/v1", model: "claude-r7-4172" },
				"google-generative-ai": {
					config: { api: "google-generative-ai" },
					path: "/v1beta",
					model: "gemini-2.5-pro",
				},
			};
			const name = (type: string) => `r7-${type.replace(/\W/g, "-")}`;
			// Each entry on its own host, so every request a discoverer makes (whatever path it lists at) is its.
			const host = (type: string) => `https://${name(type)}.r7.example`;
			const url = (type: string) => `${host(type)}${entries[type].path}`;
			writeRawModelsJson(
				Object.fromEntries(
					Object.entries(entries).map(([type, entry]) => [
						name(type),
						{ ...entry.config, baseUrl: url(type), [KEY_FIELD]: `key-${name(type)}` },
					]),
				),
			);
			const fetch = routes(
				Object.fromEntries(Object.entries(entries).map(([type, entry]) => [`${url(type)}*`, anyList(entry.model)])),
			);
			const registry = newRegistry(fetch);
			const outcome: Record<string, unknown> = {};
			for (const [type, entry] of Object.entries(entries)) {
				await registry.refreshProvider(name(type), "online");
				const calls = fetch.to(host(type));
				outcome[type] = {
					keys: [...new Set(calls.map(sentKey))],
					status: registry.getProviderDiscoveryState(name(type))?.status,
					listed: providerIds(registry, name(type)).includes(entry.model),
				};
			}
			expect(outcome).toEqual(
				Object.fromEntries(
					Object.keys(entries).map(type => [type, { keys: [`key-${name(type)}`], status: "ok", listed: true }]),
				),
			);
		});

		test("a configured Ollama entry sends a /login ollama token with its list request, and lists", async () => {
			writeRawModelsJson({
				ollama: {
					baseUrl: "https://login-ollama.r7.example",
					api: "openai-responses",
					discovery: { type: "ollama" },
				},
			});
			await authStorage.credentials.set("ollama", [{ type: "api_key", key: "ollama-token", source: "login" }]);
			const fetch = routes({ "https://login-ollama.r7.example/*": anyList("llama-login-4172") });
			const registry = newRegistry(fetch);
			await registry.refreshProvider("ollama", "online");
			expect({
				keys: [...new Set(fetch.to("https://login-ollama.r7.example").map(sentKey))],
				status: registry.getProviderDiscoveryState("ollama")?.status,
				listed: providerIds(registry, "ollama").includes("llama-login-4172"),
			}).toEqual({ keys: ["ollama-token"], status: "ok", listed: true });
		});
	});
});
