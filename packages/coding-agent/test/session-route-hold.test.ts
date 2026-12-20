// A later model-list landing does not change a running session's next request. The session keeps the
// address, API, transport and headers it started with until a restart or a new model pick; a refreshed
// list applies at the next pick. Startup refinement (#10488) is a separate path and is not covered here.
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Snowflake } from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";

const ADDRESS_A = "https://route-a.example/v1";
const ADDRESS_B = "https://route-b.example/v1";
const KEY_FIELD = "api" + "Key";
const KEY_A = "key-route-a";
const KEY_B = "key-route-b";

interface Sent {
	op: string;
	url: string;
	tenant: string | null;
	key: string | null;
	model: string | null;
	maxTokens: number | null;
	input: string;
}

/**
 * The fields of an outgoing model request a later landing must not change: its address, headers, wire id
 * and output ceiling. The key is left out on purpose. It is resolved per request by provider name
 * (`sdk.ts` wires every session through `config/api-key-resolver.ts:61-77`), so a key change applies to
 * the next request here exactly as it does on upstream main; that behaviour is U1's, not this change's.
 */
function requestShape(sent: Sent): Omit<Sent, "op" | "key"> {
	const { op: _op, key: _key, ...shape } = sent;
	return shape;
}

let dir: string;
let auth: AuthStorage;
const sessions: AgentSession[] = [];

beforeAll(() => {
	initTheme();
});
beforeEach(async () => {
	dir = path.join(os.tmpdir(), `session-route-hold-${Snowflake.next()}`);
	fs.mkdirSync(dir, { recursive: true });
	auth = await AuthStorage.create(":memory:");
});
afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	auth.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

interface Entry {
	baseUrl: string;
	key: string;
	tenant: string;
	transport?: "pi-native";
}

function writeModels(entry: Entry): string {
	const modelsPath = path.join(dir, "models.yml");
	fs.writeFileSync(
		modelsPath,
		JSON.stringify({
			providers: {
				openai: {
					baseUrl: entry.baseUrl,
					[KEY_FIELD]: entry.key,
					headers: { "X-Tenant": entry.tenant },
					...(entry.transport ? { transport: entry.transport } : {}),
				},
			},
		}),
	);
	return modelsPath;
}

interface Listing {
	id: string;
	contextWindow?: number;
	maxOutputTokens?: number;
	inputModalities?: string[];
}

/** A list per address and tenant, and a chat reply for every model request. */
function harness(listsFor: (address: string, tenant: string | null) => Listing[]) {
	const sent: Sent[] = [];
	let op = "setup";
	const fetch: FetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const request = input instanceof Request ? input : new Request(String(input), init);
		const headers = new Headers(init?.headers ?? request.headers);
		const url = new URL(request.url);
		const address = `${url.origin}${url.pathname.replace(/\/(models|chat\/completions|responses)$/, "")}`;
		const tenant = headers.get("x-tenant");
		if (url.pathname.endsWith("/models")) {
			const rows = listsFor(address, tenant).map(listing => ({
				id: listing.id,
				...(listing.contextWindow ? { max_input_tokens: listing.contextWindow } : {}),
				...(listing.maxOutputTokens ? { max_completion_tokens: listing.maxOutputTokens } : {}),
				...(listing.inputModalities ? { input_modalities: listing.inputModalities } : {}),
			}));
			return Response.json({ object: "list", data: rows });
		}
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
		const authorization = headers.get("authorization");
		sent.push({
			op,
			url: url.toString(),
			tenant,
			key: authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : authorization,
			model: typeof body.model === "string" ? body.model : null,
			maxTokens:
				typeof body.max_tokens === "number"
					? body.max_tokens
					: typeof body.max_output_tokens === "number"
						? body.max_output_tokens
						: null,
			input: JSON.stringify(body.input ?? body.messages ?? null).slice(0, 40),
		});
		const sse = (events: unknown[]) =>
			new Response(
				`${events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}`).join("\n\n")}\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			);
		if (url.pathname.endsWith("/responses")) {
			const message = (status: string, content: unknown[]) => ({
				type: "message",
				id: "msg_1",
				role: "assistant",
				status,
				content,
			});
			const part = { item_id: "msg_1", output_index: 0, content_index: 0 };
			return sse([
				{ type: "response.output_item.added", output_index: 0, item: message("in_progress", []) },
				{ type: "response.content_part.added", ...part, part: { type: "output_text", text: "" } },
				{ type: "response.output_text.delta", ...part, delta: "ok" },
				{ type: "response.output_text.done", ...part, text: "ok" },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: message("completed", [{ type: "output_text", text: "ok" }]),
				},
				{
					type: "response.completed",
					response: {
						id: "resp_1",
						status: "completed",
						usage: {
							input_tokens: 1,
							output_tokens: 1,
							total_tokens: 2,
							input_tokens_details: { cached_tokens: 0 },
						},
					},
				},
			]);
		}
		const chunk = (delta: unknown, finish?: string) => ({
			id: "chatcmpl-hold",
			object: "chat.completion.chunk",
			created: 0,
			model: String(body.model ?? "unknown"),
			choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }],
		});
		return sse([chunk({ content: "ok" }), chunk({}, "stop"), "[DONE]"]);
	}) as FetchImpl;
	return {
		fetch,
		sent,
		setOp(name: string) {
			op = name;
		},
		of(name: string) {
			return sent.filter(entry => entry.op === name);
		},
	};
}

function startSession(registry: ModelRegistry, model: Model<Api>, fetch: FetchImpl): AgentSession {
	const agent = new Agent({
		// The production key wiring (sdk.ts: `requestModel => modelRegistry.resolver(requestModel, …)`).
		getApiKey: requestModel => registry.resolver(requestModel),
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: (target, context, options) => streamSimple(target, context, { ...options, fetch }),
	});
	const session = new AgentSession({
		sessionManager: SessionManager.inMemory(),
		modelRegistry: registry,
		agent,
		settings: Settings.isolated({ "compaction.enabled": false, "retry.baseDelayMs": 5 }),
		rebindModelAfterDiscovery: true,
	});
	sessions.push(session);
	return session;
}

/** Give a landing and its listeners a turn to run, without waiting on wall-clock time. */
async function settle(): Promise<void> {
	for (let tick = 0; tick < 5; tick++) await Promise.resolve();
}

interface Case {
	name: string;
	/** The selector the session binds. */
	id: string;
	/** The list each address and tenant answers, before the change. */
	before: (address: string, tenant: string | null) => Listing[];
	/** The list each address and tenant answers, after the change. */
	after: (address: string, tenant: string | null) => Listing[];
	/** Apply the change; `refresh` says whether the landing comes from a refresh. */
	change: (registry: ModelRegistry, modelsPath: string) => void | Promise<void>;
	refresh?: false;
}

const onlyA = (address: string): boolean => address === ADDRESS_A;

const CASES: Case[] = [
	{
		name: "a models.yml reload moves the provider, and only the old address lists the model",
		id: "gpt-endpoint-only-4172",
		before: address => (onlyA(address) ? [{ id: "gpt-4o" }, { id: "gpt-endpoint-only-4172" }] : []),
		after: address => (onlyA(address) ? [{ id: "gpt-4o" }, { id: "gpt-endpoint-only-4172" }] : []),
		change: async (registry, modelsPath) => {
			writeModelsAt(modelsPath, { baseUrl: ADDRESS_B, key: KEY_B, tenant: "tenant-b" });
			await registry.refresh("offline");
		},
	},
	{
		name: "a models.yml reload moves the provider, and both addresses list the model",
		id: "gpt-4o",
		before: () => [{ id: "gpt-4o" }],
		after: () => [{ id: "gpt-4o" }],
		change: async (registry, modelsPath) => {
			writeModelsAt(modelsPath, { baseUrl: ADDRESS_B, key: KEY_B, tenant: "tenant-b" });
			await registry.refresh("offline");
		},
	},
	{
		name: "a registration moves the provider, before any refresh",
		id: "gpt-4o",
		before: () => [{ id: "gpt-4o" }],
		after: () => [{ id: "gpt-4o" }],
		change: registry => {
			registry.registerProvider(
				"openai",
				{ baseUrl: ADDRESS_B, apiKey: KEY_B, headers: { "X-Tenant": "tenant-b" } },
				"ext://route-hold",
			);
		},
		refresh: false,
	},
	{
		name: "a reload changes the header source at the same address, and the new tenant lists another id",
		id: "gpt-5",
		before: () => [{ id: "gpt-5" }],
		after: (_address, tenant) =>
			tenant === "tenant-a2" ? [{ id: "openai/gpt-5", contextWindow: 500_000 }] : [{ id: "gpt-5" }],
		change: async (registry, modelsPath) => {
			writeModelsAt(modelsPath, { baseUrl: ADDRESS_A, key: KEY_A, tenant: "tenant-a2" });
			await registry.refresh("offline");
		},
	},
	{
		// A control: a pi-native transport lists through its own path, which this fixture does not serve,
		// so no row of that transport exists to adopt. It passes before and after the change.
		name: "control: a reload adds a transport at the same address, with a changed window",
		id: "gpt-4o",
		before: () => [{ id: "gpt-4o" }],
		after: () => [{ id: "gpt-4o", contextWindow: 500_000 }],
		change: async (registry, modelsPath) => {
			writeModelsAt(modelsPath, { baseUrl: ADDRESS_A, key: KEY_A, tenant: "tenant-a", transport: "pi-native" });
			await registry.refresh("offline");
		},
	},
	{
		name: "the same route lists the bound model under another id",
		id: "gpt-5",
		before: () => [{ id: "gpt-5" }],
		after: () => [{ id: "openai/gpt-5" }],
		change: () => {},
	},
	{
		name: "the same route changes the bound model's window, cap and input",
		id: "gpt-4o",
		before: () => [{ id: "gpt-4o" }],
		after: () => [
			{ id: "gpt-4o", contextWindow: 500_000, maxOutputTokens: 4096, inputModalities: ["text", "image"] },
		],
		change: () => {},
	},
];

function writeModelsAt(modelsPath: string, entry: Entry): void {
	fs.writeFileSync(
		modelsPath,
		JSON.stringify({
			providers: {
				openai: {
					baseUrl: entry.baseUrl,
					[KEY_FIELD]: entry.key,
					headers: { "X-Tenant": entry.tenant },
					...(entry.transport ? { transport: entry.transport } : {}),
				},
			},
		}),
	);
}

test.each(CASES)("a later landing changes nothing in the next request: $name", async testCase => {
	const modelsPath = writeModels({ baseUrl: ADDRESS_A, key: KEY_A, tenant: "tenant-a" });
	let lists = testCase.before;
	const wire = harness((address, tenant) => lists(address, tenant));
	const registry = new ModelRegistry(auth, modelsPath, {
		fetch: wire.fetch,
		cacheDbPath: path.join(dir, "models.db"),
	});
	await registry.refreshProvider("openai", "online");
	const model = registry.find("openai", testCase.id) as Model<Api> | undefined;
	expect(model, `openai/${testCase.id} is listed before the change`).toBeDefined();
	const session = startSession(registry, model!, wire.fetch);

	wire.setOp("before");
	await session.prompt("one");
	const before = wire.of("before");
	expect(before).toHaveLength(1);

	lists = testCase.after;
	await testCase.change(registry, modelsPath);
	if (testCase.refresh !== false) await registry.refreshProvider("openai", "online");
	await settle();

	wire.setOp("after");
	await session.prompt("two");
	const after = wire.of("after");
	expect(after).toHaveLength(1);

	// Everything the request carries, bar its own message and its key, is what it was before the landing.
	expect({ ...requestShape(after[0]), input: "" }).toEqual({ ...requestShape(before[0]), input: "" });
	// The key is the one the registry resolves now, as main sends it in the same case (U1).
	const liveKey = await registry.getApiKeyForProvider("openai");
	expect(liveKey, "the registry resolves a key for openai after the landing").toBeDefined();
	expect(after[0].key).toBe(liveKey as string);
	expect(session.model?.id).toBe(model!.id);
	expect(session.model?.baseUrl).toBe(model!.baseUrl);
	expect(session.model?.contextWindow).toBe(model!.contextWindow);
});

test("the next pick of the same selector takes the landed description", async () => {
	const modelsPath = writeModels({ baseUrl: ADDRESS_A, key: KEY_A, tenant: "tenant-a" });
	let lists: (address: string, tenant: string | null) => Listing[] = () => [{ id: "gpt-4o" }];
	const wire = harness((address, tenant) => lists(address, tenant));
	const registry = new ModelRegistry(auth, modelsPath, {
		fetch: wire.fetch,
		cacheDbPath: path.join(dir, "models.db"),
	});
	await registry.refreshProvider("openai", "online");
	const first = registry.find("openai", "gpt-4o") as Model<Api> | undefined;
	expect(first).toBeDefined();
	const session = startSession(registry, first!, wire.fetch);
	wire.setOp("before");
	await session.prompt("one");

	lists = () => [{ id: "gpt-4o", contextWindow: 500_000 }];
	await registry.refreshProvider("openai", "online");
	await settle();
	// The running session is unchanged, and the next pick of the same selector takes the new window.
	expect(session.model?.contextWindow).toBe(first!.contextWindow);
	const picked = registry.find("openai", "gpt-4o") as Model<Api> | undefined;
	expect(picked?.contextWindow).toBe(500_000);
	await session.setModelTemporary(picked!);
	expect(session.model?.contextWindow).toBe(500_000);
});

test("a row the landing adds is picked only by its own selector", async () => {
	const modelsPath = writeModels({ baseUrl: ADDRESS_A, key: KEY_A, tenant: "tenant-a" });
	let lists: (address: string, tenant: string | null) => Listing[] = () => [{ id: "gpt-4o" }];
	const wire = harness((address, tenant) => lists(address, tenant));
	const registry = new ModelRegistry(auth, modelsPath, {
		fetch: wire.fetch,
		cacheDbPath: path.join(dir, "models.db"),
	});
	await registry.refreshProvider("openai", "online");
	const bound = registry.find("openai", "gpt-4o") as Model<Api> | undefined;
	expect(bound).toBeDefined();
	const session = startSession(registry, bound!, wire.fetch);
	wire.setOp("before");
	await session.prompt("one");

	// A distinct id, listed later, and not bundled: only the landed list can offer it.
	lists = () => [{ id: "gpt-4o" }, { id: "gpt-review-added" }];
	await registry.refreshProvider("openai", "online");
	await settle();
	expect(session.model?.id).toBe("gpt-4o");
	expect(registry.find("openai", "gpt-review-added")).toBeDefined();
});
