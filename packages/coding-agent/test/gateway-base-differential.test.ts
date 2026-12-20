import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { Snowflake } from "@oh-my-pi/pi-utils";

const GW = "https://gateway.example/v1";
const CATALOG = "https://catalog.stencil.so/models.json.zstd";
const KEY = "api" + "Key";
const ENV = [
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_OAUTH_TOKEN",
	"ANTHROPIC_FOUNDRY_API_KEY",
	"OPENAI_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"ANTHROPIC_BASE_URL",
	"OPENAI_BASE_URL",
	"CLAUDE_CODE_USE_FOUNDRY",
	"FOUNDRY_BASE_URL",
	"CLAUDE_CODE_CLIENT_CERT",
	"CLAUDE_CODE_CLIENT_KEY",
	"NODE_EXTRA_CA_CERTS",
	"TOGETHER_API_KEY",
];

interface DiffCase {
	name: string;
	provider: string;
	entry: Record<string, unknown>;
	body: unknown;
	/**
	 * A listed id that must be offered once a list request reached the fixture, and kept across
	 * a restart while the list is down. Absent only for an entry that must send nothing (below).
	 */
	positive?: string;
}

const CASES: readonly DiffCase[] = [
	// Built-in openai, anthropic and google at another endpoint list it (`redirected-endpoint-roster.test.ts`).
	// Anthropic's list URL keeps a trailing `/v1` (`openai-compat.ts` `toAnthropicDiscoveryBaseUrl`), so it is
	// `${GW}/models`; Gemini's native list is `${GW}/models` too. Both end in `/models` under the fixture's matcher.
	{
		name: "built-in Anthropic versioned",
		provider: "anthropic",
		entry: { baseUrl: GW, [KEY]: "fixture-key" },
		body: { data: [{ type: "model", id: "claude-review-diff", display_name: "Review" }], has_more: false },
		positive: "claude-review-diff",
	},
	{
		name: "built-in OpenAI compatible",
		provider: "openai",
		entry: { baseUrl: GW, [KEY]: "fixture-key" },
		body: { data: [{ id: "gpt-review-diff" }] },
		positive: "gpt-review-diff",
	},
	{
		name: "built-in Gemini native",
		provider: "google",
		entry: { baseUrl: GW, [KEY]: "fixture-key" },
		body: { models: [{ name: "models/gemini-review-diff", supportedGenerationMethods: ["generateContent"] }] },
		positive: "gemini-review-diff",
	},
	{
		name: "configured OpenAI protocol",
		provider: "team-openai",
		entry: { api: "openai-completions", baseUrl: GW, [KEY]: "fixture-key" },
		body: { data: [{ id: "gpt-review-diff" }] },
		positive: "gpt-review-diff",
	},
	{
		name: "aggregator",
		provider: "together",
		entry: { baseUrl: GW, [KEY]: "fixture-key" },
		body: { data: [{ id: "meta-llama/Llama-9-70B-Instruct-Turbo" }] },
		positive: "meta-llama/Llama-9-70B-Instruct-Turbo",
	},
	{
		name: "local server",
		provider: "vllm",
		entry: { baseUrl: GW, [KEY]: "fixture-key" },
		body: { data: [{ id: "review-local-diff" }] },
		positive: "review-local-diff",
	},
	// A conflicting `gateway` key is inert: omp drops it with a report. Each entry is otherwise valid, so it
	// lists as it does without the key.
	{
		name: "conflicting OpenAI API",
		provider: "openai",
		entry: { api: "openai-completions", baseUrl: GW, [KEY]: "fixture-key", gateway: "litellm" },
		body: { data: [{ id: "gpt-review-diff" }] },
		positive: "gpt-review-diff",
	},
	{
		name: "conflicting Google native API",
		provider: "google",
		entry: { api: "google-generative-ai", baseUrl: GW, [KEY]: "fixture-key", gateway: "litellm" },
		body: { models: [{ name: "models/gemini-review-diff", supportedGenerationMethods: ["generateContent"] }] },
		positive: "gemini-review-diff",
	},
	{
		name: "conflicting provider",
		provider: "team-openai",
		entry: { api: "openai-completions", baseUrl: GW, [KEY]: "fixture-key", gateway: "litellm" },
		body: { data: [{ id: "gpt-review-diff" }] },
		positive: "gpt-review-diff",
	},
	// A provider-level `discovery:` needs an `api` (models-config.ts `validateDiscoveryApi`), so
	// this entry names anthropic's own. Its list goes to `${GW}/models` or `${GW}/v1/models`;
	// both start with GW and end in `/models`.
	{
		name: "conflicting discovery",
		provider: "anthropic",
		entry: {
			api: "anthropic-messages",
			baseUrl: GW,
			[KEY]: "fixture-key",
			gateway: "litellm",
			discovery: { type: "openai-models-list" },
		},
		body: { data: [{ id: "claude-review-diff" }] },
		positive: "claude-review-diff",
	},
	// Without an `api`, a provider-level `discovery:` fails validation and omp skips the whole provider entry
	// (models-config.ts `validateDiscoveryApi`, `dropInvalidModelsConfigEntries`), so anthropic keeps its vendor
	// address and sends nothing to the fixture, with or without the `gateway` key.
	{
		name: "invalid discovery entry without api",
		provider: "anthropic",
		entry: { baseUrl: GW, [KEY]: "fixture-key", gateway: "litellm", discovery: { type: "openai-models-list" } },
		body: { data: [{ id: "claude-review-diff" }] },
	},
];

/**
 * Providers and entries the `gateway: litellm` opt-in does not apply to: each lists as it does
 * without the key, survives a restart while its list is down, and an invalid entry sends nothing.
 */
describe("providers outside the gateway opt-in", () => {
	let dir: string;
	let env: Array<[string, string | undefined]>;
	beforeEach(() => {
		resetSettingsForTest();
		env = ENV.map(name => [name, Bun.env[name]]);
		for (const name of ENV) delete Bun.env[name];
		dir = path.join(os.tmpdir(), `gateway-differential-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
	});
	afterEach(() => {
		resetSettingsForTest();
		for (const [name, value] of env) {
			if (value === undefined) delete Bun.env[name];
			else Bun.env[name] = value;
		}
	});

	/** One case's observations, each case in its own config, cache and credential store. */
	async function observe(item: DiffCase) {
		const caseDir = path.join(dir, item.name.replace(/[^a-z0-9]+/gi, "-"));
		fs.mkdirSync(caseDir, { recursive: true });
		const modelsPath = path.join(caseDir, "models.json");
		fs.writeFileSync(modelsPath, JSON.stringify({ providers: { [item.provider]: item.entry } }));
		const auth = await AuthStorage.create(path.join(caseDir, "agent.db"), {
			configValueResolver: resolveConfigValue,
		});
		try {
			// Every request but the catalog's, by origin and path (no query, no headers), so a
			// request that left the fixture is recorded too.
			const requests: string[] = [];
			const fixtureRequests: string[] = [];
			const fetch: FetchImpl = async input => {
				const url = String(input);
				if (url === CATALOG) return new Response("", { status: 503 });
				const parsed = new URL(url);
				requests.push(`${parsed.origin}${parsed.pathname}`);
				if (!url.startsWith(GW) || !parsed.pathname.endsWith("/models")) return new Response("", { status: 404 });
				fixtureRequests.push(parsed.pathname);
				return Response.json(item.body);
			};
			const view = (current: ModelRegistry) =>
				current
					.getAvailableForProviders(new Set([item.provider]), "all")
					.map(model => ({
						id: model.id,
						wire: model.requestModelId ?? model.id,
						api: model.api,
						kind: model.kind ?? "chat",
					}))
					.sort((left, right) => left.id.localeCompare(right.id) || left.api.localeCompare(right.api));
			const registry = new ModelRegistry(auth, modelsPath, { fetch });
			await registry.refreshProvider(item.provider, "online");
			const live = view(registry);
			const offline: FetchImpl = async () => new Response("", { status: 503 });
			const restart = new ModelRegistry(auth, modelsPath, { fetch: offline });
			const beforeRefresh = view(restart);
			await restart.refreshProvider(item.provider, "online");
			const afterRefresh = view(restart);
			return { requests, fixtureRequests, live, beforeRefresh, afterRefresh };
		} finally {
			auth.close();
		}
	}

	test("each entry lists its endpoint, keeps its list across a restart, and ignores a gateway key it cannot use", async () => {
		const failures: string[] = [];
		// Every case runs before any assertion, so one failing case cannot hide another.
		for (const item of CASES) {
			try {
				const result = await observe(item);
				if (item.positive === undefined) {
					if (result.fixtureRequests.length > 0) {
						failures.push(`${item.name}: an invalid entry sent ${JSON.stringify(result.fixtureRequests)}`);
					}
				} else {
					if (result.fixtureRequests.length === 0) {
						failures.push(
							`${item.name}: no list request reached the fixture (requests: ${JSON.stringify(result.requests)})`,
						);
					}
					if (!result.live.some(model => model.id === item.positive)) {
						failures.push(`${item.name}: listed ${item.positive} is not offered`);
					}
					if (!result.beforeRefresh.some(model => model.id === item.positive)) {
						failures.push(`${item.name}: listed ${item.positive} is not offered after a restart`);
					}
					if (!Bun.deepEquals(result.afterRefresh, result.beforeRefresh)) {
						failures.push(`${item.name}: a failed refresh after the restart changed the offered rows`);
					}
				}
				if ("gateway" in item.entry) {
					const { gateway: _inert, ...withoutKey } = item.entry;
					const without = await observe({ ...item, name: `${item.name} without the key`, entry: withoutKey });
					if (!Bun.deepEquals(result, without))
						failures.push(`${item.name}: the gateway key changed what it offers`);
				}
			} catch (error) {
				failures.push(`${item.name}: threw ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		expect(failures).toEqual([]);
	});
});
