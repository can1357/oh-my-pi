/**
 * Every request path that sends the `openai` key or the `anthropic` credential
 * for a built-in model, under each state of `OPENAI_BASE_URL`,
 * `ANTHROPIC_BASE_URL` and Foundry mode. With a variable set, a path sends the
 * request it sends today when the provider file names the variable's URL as
 * `baseUrl`, and nothing reaches the vendor's host. Every row but O2 and the
 * CA rows injects `fetch`; O2 opens a WebSocket to a local Responses server.
 * The CA rows call a path with no `fetch` of its own, with
 * `NODE_EXTRA_CA_CERTS` naming a test CA, and spy on the global `fetch` to read
 * `init.tls.ca`. A request a variable redirects carries the CA, as chat's
 * requests do (`ca`); the same request to the vendor's own address (`ca-unset`),
 * and a request of another provider on a shared path (the `X` rows), carry no
 * CA of this change.
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { type CompactionPreparation, compact, DEFAULT_COMPACTION_SETTINGS } from "@oh-my-pi/pi-agent-core/compaction";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { embed } from "@oh-my-pi/pi-ai/embeddings";
import { generateImage } from "@oh-my-pi/pi-ai/images";
import { createNativeJudge } from "@oh-my-pi/pi-ai/judgment";
import { prewarmModelConnection, resetConnectionPrewarmForTesting } from "@oh-my-pi/pi-ai/providers/connection-prewarm";
import { stream } from "@oh-my-pi/pi-ai/stream";
import { transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import type {
	Api,
	AssistantMessage,
	Context,
	FetchImpl,
	Model,
	ProviderSessionState,
	Tool,
	ToolResultMessage,
	Usage,
} from "@oh-my-pi/pi-ai/types";
import { decodeRequestBodyBytes } from "@oh-my-pi/pi-ai/utils/request-body";
import { resetDispatchOriginsForTesting } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { readModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import {
	anthropicModelManagerOptions,
	openaiModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { type ModelSpec, modelKind } from "@oh-my-pi/pi-catalog/types";
import { ProviderFileCache } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-file-types";
import { createAnthropicFileClient } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files-anthropic";
import { createOpenAIFileClient } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files-openai";
import { type ImagesCliDependencies, runImagesCommand } from "@oh-my-pi/pi-coding-agent/cli/images-cli";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { imageGenTool } from "@oh-my-pi/pi-coding-agent/tools/image-gen";
import { searchAnthropic } from "@oh-my-pi/pi-coding-agent/web/search/providers/anthropic";
import { searchOpenAIResponses } from "@oh-my-pi/pi-coding-agent/web/search/providers/openai";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { endpoint as responsesEndpoint, send, textEvents } from "../../ai/test/fixtures/openai-responses-server";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { withEnv } from "./helpers/Ucodingagen4";

// ---------------------------------------------------------------------------
// Addresses, keys and the variables
// ---------------------------------------------------------------------------

const OPENAI_VARIABLE_URL = "http://127.0.0.1:41001/v1";
const ANTHROPIC_VARIABLE_URL = "http://127.0.0.1:41002";
const OPENAI_FILE_URL = "http://127.0.0.1:41003/v1";
const ANTHROPIC_FILE_URL = "http://127.0.0.1:41003";
const FOUNDRY_URL = "http://127.0.0.1:41004";
const OPENAI_VENDOR_URL = "https://api.openai.com/v1";
const ANTHROPIC_VENDOR_URL = "https://api.anthropic.com";
/** Inline PEM text: the reader takes a value with a PEM header as it is, and reads any other value as a file. */
const TEST_CERT = "-----BEGIN CERTIFICATE-----\nVEVTVENFUlQ=\n-----END CERTIFICATE-----";
const TEST_KEY = "-----BEGIN CERTIFICATE-----\nVEVTVEtFWQ==\n-----END CERTIFICATE-----";
const TEST_CA = "-----BEGIN CERTIFICATE-----\nVEVTVENB\n-----END CERTIFICATE-----\n";
const OPENAI_KEY = "sk-test-openai-key";
const ANTHROPIC_KEY = "sk-ant-api03-test-key";

const VARIABLES = [
	"OPENAI_BASE_URL",
	"ANTHROPIC_BASE_URL",
	"CLAUDE_CODE_USE_FOUNDRY",
	"FOUNDRY_BASE_URL",
	"CLAUDE_CODE_CLIENT_CERT",
	"CLAUDE_CODE_CLIENT_KEY",
	"NODE_EXTRA_CA_CERTS",
] as const;
type Variables = Partial<Record<(typeof VARIABLES)[number], string>>;

/** `withEnv` overrides that set exactly `values` among {@link VARIABLES} and delete the rest. */
function exactly(values: Variables): Record<string, string | undefined> {
	return Object.fromEntries(VARIABLES.map(name => [name, values[name]]));
}

type Vendor = "openai" | "anthropic";

const VENDORS = {
	openai: {
		variable: "OPENAI_BASE_URL",
		variableUrl: OPENAI_VARIABLE_URL,
		fileUrl: OPENAI_FILE_URL,
		vendorUrl: OPENAI_VENDOR_URL,
		/** The vendor's own address written another way in a provider file. */
		vendorFileUrl: "https://api.openai.com/v1/",
		host: "api.openai.com",
	},
	anthropic: {
		variable: "ANTHROPIC_BASE_URL",
		variableUrl: ANTHROPIC_VARIABLE_URL,
		fileUrl: ANTHROPIC_FILE_URL,
		vendorUrl: ANTHROPIC_VENDOR_URL,
		vendorFileUrl: "https://api.anthropic.com/v1",
		host: "api.anthropic.com",
	},
} as const;

const FOUNDRY_SET: Variables = {
	ANTHROPIC_BASE_URL: ANTHROPIC_VARIABLE_URL,
	CLAUDE_CODE_USE_FOUNDRY: "1",
	FOUNDRY_BASE_URL: FOUNDRY_URL,
	CLAUDE_CODE_CLIENT_CERT: TEST_CERT,
	CLAUDE_CODE_CLIENT_KEY: TEST_KEY,
};
const FOUNDRY_UNSET: Variables = { ...FOUNDRY_SET, ANTHROPIC_BASE_URL: undefined };
const BOTH_VARIABLES: Variables = { OPENAI_BASE_URL: OPENAI_VARIABLE_URL, ANTHROPIC_BASE_URL: ANTHROPIC_VARIABLE_URL };

// ---------------------------------------------------------------------------
// The recording fetch
// ---------------------------------------------------------------------------

interface SentRequest {
	readonly method: string;
	readonly url: string;
	readonly authorization: string | null;
	readonly apiKey: string | null;
	readonly body: unknown;
	readonly tls: { readonly cert: unknown; readonly key: unknown } | undefined;
	/** `init.tls.ca` as sent. */
	readonly ca: unknown;
}

type Responder = (url: URL, method: string) => Response | Promise<Response>;

function parseText(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

function readBody(body: unknown, encoding: string | null): unknown {
	if (body === undefined || body === null) return undefined;
	if (typeof body === "string") return parseText(body);
	if (body instanceof ArrayBuffer) return readBody(new Uint8Array(body), encoding);
	if (body instanceof Uint8Array) return parseText(new TextDecoder().decode(decodeRequestBodyBytes(body, encoding)));
	if (body instanceof FormData) {
		const parts: unknown[] = [];
		for (const [name, value] of body.entries()) {
			const entry: unknown = value;
			parts.push([name, entry instanceof File ? { name: entry.name, type: entry.type, size: entry.size } : entry]);
		}
		return parts;
	}
	if (body instanceof Blob) return { type: body.type, size: body.size };
	return String(body);
}

function recorder(respond: Responder): { sent: SentRequest[]; fetch: FetchImpl } {
	const sent: SentRequest[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const request = input instanceof Request ? input : undefined;
		const headers = new Headers(request?.headers);
		for (const [name, value] of new Headers(init?.headers)) headers.set(name, value);
		const url = request?.url ?? String(input);
		const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
		const rawBody = init?.body ?? (request ? await request.clone().arrayBuffer() : undefined);
		const tls: unknown = init && "tls" in init ? init.tls : undefined;
		sent.push({
			method,
			url,
			authorization: headers.get("authorization"),
			apiKey: headers.get("x-api-key"),
			body: readBody(rawBody, headers.get("content-encoding")),
			tls:
				tls && typeof tls === "object" && "cert" in tls && "key" in tls
					? { cert: tls.cert, key: tls.key }
					: undefined,
			ca: tls && typeof tls === "object" && "ca" in tls ? tls.ca : undefined,
		});
		return respond(new URL(url), method);
	};
	return { sent, fetch };
}

/** Answers a credential-less request (a shared model catalog) itself, so only keyed requests are recorded. */
function keyedOnly(fetch: FetchImpl): FetchImpl {
	return async (input, init) => {
		const headers = new Headers(input instanceof Request ? input.headers : undefined);
		for (const [name, value] of new Headers(init?.headers)) headers.set(name, value);
		if (!headers.has("authorization") && !headers.has("x-api-key")) return new Response("", { status: 404 });
		return fetch(input, init);
	};
}

const lines = (sent: readonly SentRequest[]): string[] =>
	sent.map(request => `${request.method} ${request.url}`).sort();

const VENDOR_HOSTS: readonly string[] = [VENDORS.openai.host, VENDORS.anthropic.host];

/** Requests that reached either vendor's own host. */
const vendorRequests = (sent: readonly SentRequest[]): string[] =>
	lines(sent.filter(request => VENDOR_HOSTS.includes(new URL(request.url).hostname)));

// ---------------------------------------------------------------------------
// Provider responses
// ---------------------------------------------------------------------------

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function sse(events: readonly unknown[], named = false): Response {
	const text = events
		.map(event => {
			const data = typeof event === "string" ? event : JSON.stringify(event);
			const name = named && typeof event === "object" && event && "type" in event ? `event: ${event.type}\n` : "";
			return `${name}data: ${data}\n\n`;
		})
		.join("");
	return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

function responsesStream(): Response {
	return sse([
		{ type: "response.created", response: { id: "resp_1" } },
		{
			type: "response.output_item.added",
			item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
		},
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", delta: "hi" },
		{
			type: "response.output_item.done",
			item: {
				type: "message",
				id: "msg_1",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "hi" }],
			},
		},
		{
			type: "response.completed",
			response: {
				id: "resp_1",
				status: "completed",
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	]);
}

function completionsStream(model: string): Response {
	return sse([
		{
			id: "chatcmpl-1",
			object: "chat.completion.chunk",
			created: 0,
			model,
			choices: [{ index: 0, delta: { content: "hi" } }],
		},
		{
			id: "chatcmpl-1",
			object: "chat.completion.chunk",
			created: 0,
			model,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		},
		"[DONE]",
	]);
}

function anthropicStream(model: string): Response {
	return sse(
		[
			{
				type: "message_start",
				message: {
					id: "msg_1",
					type: "message",
					role: "assistant",
					model,
					content: [],
					usage: { input_tokens: 1, output_tokens: 0 },
				},
			},
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
			{ type: "message_stop" },
		],
		true,
	);
}

const notFound = (): Response => Response.json({ error: "not found" }, { status: 404 });

const OPENAI_MODELS = {
	object: "list",
	data: [
		{ id: "gpt-5-mini", object: "model" },
		{ id: "gpt-5.4", object: "model" },
	],
};
const ANTHROPIC_MODELS = {
	data: [
		{ id: "claude-sonnet-4-5", type: "model", display_name: "Claude Sonnet 4.5", created_at: "2025-09-29T00:00:00Z" },
	],
	has_more: false,
};

/** OpenAI discovery (`GET …/models`) and, for the chat turn after it, Responses. */
const openaiResponder: Responder = (url, method) =>
	method === "GET" && url.pathname.endsWith("/models")
		? Response.json(OPENAI_MODELS)
		: method === "POST" && url.pathname.endsWith("/responses")
			? responsesStream()
			: notFound();

const anthropicModelsResponder: Responder = (url, method) =>
	method === "GET" && url.pathname.endsWith("/v1/models") ? Response.json(ANTHROPIC_MODELS) : notFound();

const hostedImageResponder: Responder = () =>
	Response.json({
		output: [{ type: "image_generation_call", result: "iVBORw0KGgo=" }],
		usage: { input_tokens: 1, output_tokens: 1 },
	});

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

/** The built-in model (`address` undefined), or the model a provider file builds with `baseUrl: address`. */
function catalogModel(provider: Vendor, id: string, address?: string, spec?: Partial<ModelSpec<Api>>): Model<Api> {
	const model: Model<Api> | undefined = getBundledModel(provider, id);
	if (!model) throw new Error(`bundled ${provider}/${id} is missing`);
	if (address === undefined && spec === undefined) return model;
	return buildModel({ ...toModelSpec(model), ...spec, ...(address !== undefined ? { baseUrl: address } : {}) });
}

const OPENAI_CHAT_ID = "gpt-5-mini";
const OPENAI_COMPUTER_ID = "gpt-5.4";
const ANTHROPIC_CHAT_ID = "claude-sonnet-4-5";

function chatContext(): Context {
	return { systemPrompt: ["Answer tersely."], messages: [{ role: "user", content: "Say hi", timestamp: 1 }] };
}

function decisionsModel(address?: string): Model<Api> {
	const builtIn = buildModel({
		id: "gpt-6-luna-decisions",
		requestModelId: "gpt-6-luna",
		name: "GPT-6 Luna Decisions",
		api: "openai-decisions",
		provider: "openai",
		baseUrl: OPENAI_VENDOR_URL,
		reasoning: false,
		input: ["text"],
		cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_050_000,
		maxTokens: null,
	});
	return address === undefined ? builtIn : buildModel({ ...toModelSpec(builtIn), baseUrl: address });
}

function assistantTurn(content: AssistantMessage["content"], timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content,
		timestamp,
		provider: "openai",
		model: OPENAI_COMPUTER_ID,
		api: "openai-responses",
		usage: ZERO_USAGE,
		stopReason: "toolUse",
	};
}

/** History with one computer call and one function call, the items whose form depends on the address. */
function compactionPreparation(v2: boolean): CompactionPreparation {
	const computerResult: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "call_computer_1|item_computer_1",
		toolName: "computer",
		content: [],
		isError: false,
		timestamp: 3,
		providerMetadata: {
			type: "computer",
			screenshot: { type: "computer_screenshot", image_url: "data:image/png;base64,AAEC" },
			acknowledgedSafetyChecks: [],
		},
	};
	const readResult: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "call_read_1|item_read_1",
		toolName: "read_file",
		content: [{ type: "text", text: "notes" }],
		isError: false,
		timestamp: 5,
	};
	return {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: [
			{ role: "user", content: "Take a screenshot, then read the notes.", timestamp: 1 },
			assistantTurn(
				[
					{
						type: "toolCall",
						id: "call_computer_1|item_computer_1",
						name: "computer",
						arguments: { actions: [{ type: "screenshot" }] },
						providerMetadata: {
							type: "computer",
							providerItemId: "item_computer_1",
							actions: [{ type: "screenshot" }],
							pendingSafetyChecks: [],
						},
					},
				],
				2,
			),
			computerResult,
			assistantTurn(
				[{ type: "toolCall", id: "call_read_1|item_read_1", name: "read_file", arguments: { path: "notes.txt" } }],
				4,
			),
			readResult,
		],
		turnPrefixMessages: [],
		recentMessages: [{ role: "user", content: "recent", timestamp: 6 }],
		isSplitTurn: false,
		tokensBefore: 100_000,
		fileOps: snapcompact.createFileOps(),
		settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteStreamingV2Enabled: v2 },
	};
}

const READ_TOOL: Tool = {
	name: "read_file",
	description: "Read a file",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

function searchFixture(provider: Vendor, key: string) {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime(provider, key);
	const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
	return { authStorage, modelRegistry };
}

const OPENAI_HANDLE_ID = "file-openai-1";
const ANTHROPIC_HANDLE_ID = "file-anthropic-1";

/** `omp images purge --apply --all` over a provider-file cache seeded with one handle per named provider. */
async function purgeProviderFiles(seed: readonly Vendor[], fetch: FetchImpl): Promise<void> {
	using dir = TempDir.createSync("@vendor-base-url-purge-");
	const cache = new ProviderFileCache(dir.join("provider-files.json"), { saveDebounceMs: 60_000 });
	if (seed.includes("openai")) {
		cache.set("openai", OPENAI_KEY, "a".repeat(64), {
			provider: "openai",
			id: OPENAI_HANDLE_ID,
			mimeType: "image/png",
			bytes: 3,
			delete: {
				method: "DELETE",
				url: `${OPENAI_VENDOR_URL}/files/${OPENAI_HANDLE_ID}`,
				headers: { Authorization: `Bearer ${OPENAI_KEY}` },
			},
		});
	}
	if (seed.includes("anthropic")) {
		cache.set("anthropic", ANTHROPIC_KEY, "b".repeat(64), {
			provider: "anthropic",
			id: ANTHROPIC_HANDLE_ID,
			mimeType: "image/png",
			bytes: 3,
			delete: {
				method: "DELETE",
				url: `${ANTHROPIC_VENDOR_URL}/v1/files/${ANTHROPIC_HANDLE_ID}`,
				headers: { "x-api-key": ANTHROPIC_KEY },
			},
		});
	}
	cache.save();
	await runImagesCommand(
		{ action: "purge", flags: { apply: true, all: true, dir: dir.path() } },
		imagesDependencies(dir.path(), fetch, {
			queryPurge: async () => ({
				applied: true,
				purgedBlobs: 0,
				reclaimedBytes: 0,
				publications: [],
				remoteDeletes: [],
				attempted: 0,
				deleted: 0,
				errors: [],
			}),
			openAuthStorage: async () => {
				const storage = await AuthStorage.create(":memory:");
				storage.keys.setRuntime("openai", OPENAI_KEY);
				storage.keys.setRuntime("anthropic", ANTHROPIC_KEY);
				return storage;
			},
		}),
	);
}

function imagesDependencies(
	dir: string,
	fetch: FetchImpl,
	overrides: Partial<ImagesCliDependencies>,
): Partial<ImagesCliDependencies> {
	return {
		loadSettings: async () => Settings.isolated(),
		resolveConfig: () => ({
			enabled: true,
			orderedBackends: ["direct"],
			configs: [
				{
					kind: "direct",
					options: {},
					credentials: {},
					publicBaseUrl: "https://public.example.test",
					bindHost: "127.0.0.1",
				},
			],
			providerFileCachePath: path.join(dir, "provider-files.json"),
			savingsJournalPath: path.join(dir, "savings.jsonl"),
		}),
		fetch,
		writeStdout: () => {},
		writeStderr: () => {},
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// The paths
// ---------------------------------------------------------------------------

type State =
	| "set"
	| "unset"
	| "file-other"
	| "file-vendor"
	| "empty"
	| "foundry-set"
	| "foundry-unset"
	| "foundry-no-url"
	| "foundry-file-other"
	| "ca"
	| "ca-unset";

const ADDRESS_STATES: readonly State[] = ["set", "unset", "file-other", "file-vendor"];
const FOUNDRY_STATES: readonly State[] = ["foundry-set", "foundry-unset"];

interface PathCase {
	readonly id: string;
	readonly name: string;
	readonly vendor: Vendor;
	readonly states: readonly State[];
	readonly respond: Responder;
	/**
	 * Runs the path once: with the built-in address when `address` is undefined,
	 * else with the model (or discovery config) a provider file builds for
	 * `address`. Discovery returns the `baseUrl` of each row it produced.
	 */
	send(address: string | undefined, fetch: FetchImpl): Promise<readonly string[] | undefined>;
	/** The requests (`METHOD URL`) the path sends when its address is `base`. */
	route(base: string): string[];
	/** What the `set` row holds equal to the provider-file request; default the whole request. */
	readonly setCompares?: "request" | "url" | "route";
	/** The built-in forms the `set` row sends; discovery also gets the vendor address passed explicitly. */
	readonly builtInForms?: readonly (string | undefined)[];
	/** The `baseUrl` every discovered row keeps while a variable or Foundry moves the request. */
	readonly rowBaseUrl?: string;
	/** Variables of the `set` state when they differ from the vendor's own variable. */
	readonly setVariables?: Variables;
}

interface Capture {
	readonly sent: readonly SentRequest[];
	readonly rows: readonly string[] | undefined;
}

async function capture(pathCase: PathCase, variables: Variables, address: string | undefined): Promise<Capture> {
	return withEnv(exactly(variables), async () => {
		const { sent, fetch } = recorder(pathCase.respond);
		const rows = await pathCase.send(address, fetch);
		return { sent, rows };
	});
}

// `send` types its `fetch` as required; the `ca` state passes none, so the entry point falls back to its own.
const NO_FETCH = undefined as unknown as FetchImpl;

async function checkState(pathCase: PathCase, state: State): Promise<void> {
	const vendor = VENDORS[pathCase.vendor];
	const variableSet: Variables = { [vendor.variable]: vendor.variableUrl };
	const { rowBaseUrl } = pathCase;
	switch (state) {
		case "set": {
			const setVariables = pathCase.setVariables ?? variableSet;
			const compares = pathCase.setCompares ?? "request";
			const reference = compares === "route" ? undefined : await capture(pathCase, {}, vendor.variableUrl);
			const view = (sent: readonly SentRequest[]) =>
				compares === "request"
					? sent.map(({ method, url, authorization, apiKey, body }) => ({
							method,
							url,
							authorization,
							apiKey,
							body,
						}))
					: compares === "url"
						? sent.map(request => request.url)
						: lines(sent);
			for (const form of pathCase.builtInForms ?? [undefined]) {
				const observed = await capture(pathCase, setVariables, form);
				expect({
					vendorRequests: vendorRequests(observed.sent),
					requests: view(observed.sent),
					rowBaseUrls: rowBaseUrl ? observed.rows : undefined,
					hasRows: rowBaseUrl ? Boolean(observed.rows?.length) : undefined,
				}).toEqual({
					vendorRequests: [],
					requests: reference ? view(reference.sent) : pathCase.route(vendor.variableUrl),
					rowBaseUrls: rowBaseUrl ? reference?.rows?.map(() => rowBaseUrl) : undefined,
					hasRows: rowBaseUrl ? true : undefined,
				});
			}
			return;
		}
		case "unset": {
			const observed = await capture(pathCase, {}, undefined);
			expect(lines(observed.sent)).toEqual(pathCase.route(vendor.vendorUrl));
			return;
		}
		case "file-other": {
			const observed = await capture(pathCase, variableSet, vendor.fileUrl);
			expect(lines(observed.sent)).toEqual(pathCase.route(vendor.fileUrl));
			return;
		}
		case "file-vendor": {
			const observed = await capture(pathCase, variableSet, vendor.vendorFileUrl);
			expect({
				vendorRequests: vendorRequests(observed.sent),
				requests: lines(observed.sent),
			}).toEqual({ vendorRequests: [], requests: pathCase.route(vendor.variableUrl) });
			return;
		}
		case "empty": {
			const observed = await capture(pathCase, { [vendor.variable]: "  " }, undefined);
			expect(lines(observed.sent)).toEqual(pathCase.route(vendor.vendorUrl));
			return;
		}
		case "foundry-set":
		case "foundry-unset":
		case "foundry-file-other": {
			const variables = state === "foundry-unset" ? FOUNDRY_UNSET : FOUNDRY_SET;
			const address = state === "foundry-file-other" ? vendor.fileUrl : undefined;
			const observed = await capture(pathCase, variables, address);
			const expected = pathCase.route(FOUNDRY_URL);
			expect({
				vendorRequests: vendorRequests(observed.sent),
				requests: lines(observed.sent),
				tls: observed.sent.map(request => request.tls),
				rowBaseUrls: rowBaseUrl && address === undefined ? observed.rows : undefined,
				hasRows: rowBaseUrl && address === undefined ? Boolean(observed.rows?.length) : undefined,
			}).toEqual({
				vendorRequests: [],
				requests: expected,
				tls: expected.map(() => ({ cert: TEST_CERT, key: TEST_KEY })),
				rowBaseUrls: rowBaseUrl && address === undefined ? observed.rows?.map(() => rowBaseUrl) : undefined,
				hasRows: rowBaseUrl && address === undefined ? true : undefined,
			});
			return;
		}
		case "foundry-no-url": {
			const observed = await capture(
				pathCase,
				{ ANTHROPIC_BASE_URL: ANTHROPIC_VARIABLE_URL, CLAUDE_CODE_USE_FOUNDRY: "1" },
				undefined,
			);
			expect({
				vendorRequests: vendorRequests(observed.sent),
				requests: lines(observed.sent),
			}).toEqual({ vendorRequests: [], requests: pathCase.route(ANTHROPIC_VARIABLE_URL) });
			return;
		}
		case "ca":
		case "ca-unset": {
			// `ca`: the variable sends the request away, so it trusts the CA. `ca-unset`: the request goes to the
			// vendor's own address, which keeps the fetch it has without this change: no CA of `NODE_EXTRA_CA_CERTS`.
			const redirected = state === "ca";
			const sent = await captureWithCa(pathCase.respond, redirected ? variableSet : {}, () =>
				pathCase.send(undefined, NO_FETCH),
			);
			const expected = pathCase.route(redirected ? vendor.variableUrl : vendor.vendorUrl);
			expect({ requests: lines(sent), testCa: sent.map(carriesTestCa) }).toEqual({
				requests: expected,
				testCa: expected.map(() => redirected),
			});
			return;
		}
	}
}

const PATHS: readonly PathCase[] = [
	{
		id: "O1",
		name: "responses http",
		vendor: "openai",
		states: ADDRESS_STATES,
		respond: () => responsesStream(),
		send: async (address, fetch) => {
			await stream(catalogModel("openai", OPENAI_CHAT_ID, address), chatContext(), {
				apiKey: OPENAI_KEY,
				fetch,
			}).result();
			return undefined;
		},
		route: base => [`POST ${base}/responses`],
	},
	{
		id: "O3",
		name: "chat completions",
		vendor: "openai",
		states: ADDRESS_STATES,
		respond: () => completionsStream("gpt-4o-mini"),
		send: async (address, fetch) => {
			const model = catalogModel("openai", "gpt-4o-mini", address, { api: "openai-completions" });
			await stream(model, chatContext(), { apiKey: OPENAI_KEY, fetch }).result();
			return undefined;
		},
		route: base => [`POST ${base}/chat/completions`],
	},
	{
		id: "O4",
		name: "model discovery",
		vendor: "openai",
		states: ADDRESS_STATES,
		respond: openaiResponder,
		send: async (address, fetch) => {
			const options = openaiModelManagerOptions({
				apiKey: OPENAI_KEY,
				...(address !== undefined ? { baseUrl: address } : {}),
				fetch: keyedOnly(fetch),
			});
			const rows = await options.fetchDynamicModels?.();
			return (rows ?? []).map(row => row.baseUrl);
		},
		route: base => [`GET ${base}/models`],
		builtInForms: [undefined, OPENAI_VENDOR_URL],
		rowBaseUrl: OPENAI_VENDOR_URL,
	},
	{
		id: "O5",
		name: "web search",
		vendor: "openai",
		states: [...ADDRESS_STATES, "ca", "ca-unset"],
		respond: () =>
			Response.json({
				id: "resp-search-1",
				model: OPENAI_CHAT_ID,
				output: [
					{
						type: "web_search_call",
						status: "completed",
						action: {
							type: "search",
							query: "bun release",
							sources: [{ type: "url", url: "https://bun.sh/blog" }],
						},
					},
					{
						type: "message",
						role: "assistant",
						content: [{ type: "output_text", text: "Bun shipped.", annotations: [] }],
					},
				],
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			}),
		send: async (address, fetch) => {
			const fixture = searchFixture("openai", OPENAI_KEY);
			try {
				await searchOpenAIResponses({
					query: "bun release",
					systemPrompt: "Search the web.",
					authStorage: fixture.authStorage,
					modelRegistry: fixture.modelRegistry,
					model: catalogModel("openai", OPENAI_CHAT_ID, address),
					fetch,
				});
			} finally {
				fixture.authStorage.close();
			}
			return undefined;
		},
		route: base => [`POST ${base}/responses`],
	},
	{
		id: "O6",
		name: "remote compaction v1",
		vendor: "openai",
		states: [...ADDRESS_STATES, "ca", "ca-unset"],
		respond: (url, method) =>
			method === "POST" && url.pathname.endsWith("/responses/compact")
				? Response.json({ output: [{ type: "compaction", encrypted_content: "enc-v1" }] })
				: notFound(),
		send: async (address, fetch) => {
			const model = catalogModel("openai", OPENAI_COMPUTER_ID, address);
			await compact(compactionPreparation(false), model, OPENAI_KEY, undefined, undefined, { fetch });
			return undefined;
		},
		route: base => [`POST ${base}/responses/compact`],
	},
	{
		id: "O7",
		name: "remote compaction v2",
		vendor: "openai",
		states: [...ADDRESS_STATES, "ca", "ca-unset"],
		respond: (url, method) =>
			method === "POST" && url.pathname.endsWith("/responses")
				? sse(
						[
							{
								type: "response.output_item.done",
								output_index: 0,
								item: { type: "compaction", encrypted_content: "enc-v2" },
							},
							{
								type: "response.completed",
								response: { usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } },
							},
						],
						true,
					)
				: notFound(),
		send: async (address, fetch) => {
			const model = catalogModel("openai", OPENAI_COMPUTER_ID, address, {
				remoteCompaction: { v2StreamingEnabled: true },
			});
			await compact(compactionPreparation(true), model, OPENAI_KEY, undefined, undefined, {
				fetch,
				tools: [READ_TOOL],
			});
			return undefined;
		},
		route: base => [`POST ${base}/responses`],
	},
	{
		id: "O8",
		name: "hosted image generation",
		vendor: "openai",
		states: [...ADDRESS_STATES, "ca", "ca-unset"],
		respond: hostedImageResponder,
		send: async (address, fetch) => {
			await generateImage(
				catalogModel("openai", "gpt-image-1", address),
				{ prompt: "a red square" },
				{ apiKey: OPENAI_KEY, fetch, carrier: catalogModel("openai", OPENAI_CHAT_ID, address) },
			);
			return undefined;
		},
		route: base => [`POST ${base}/responses`],
	},
	{
		id: "O8t",
		name: "hosted image generation through the image tool",
		vendor: "openai",
		states: ["ca", "ca-unset"],
		respond: hostedImageResponder,
		send: async (address, fetch) => {
			using dir = TempDir.createSync("@vendor-base-url-image-tool-");
			const image = catalogModel("openai", "gpt-image-1", address);
			const carrier = catalogModel("openai", OPENAI_CHAT_ID, address);
			const models = [image, carrier];
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("openai", OPENAI_KEY);
			const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
			modelRegistry.getAvailable = (kind = "chat") =>
				kind === "all" ? [...models] : models.filter(model => modelKind(model) === kind);
			modelRegistry.getAll = () => [...models];
			modelRegistry.find = (provider, modelId) =>
				models.find(model => model.provider === provider && model.id === modelId);
			const ctx: CustomToolContext = {
				fetch,
				sessionManager: SessionManager.inMemory(dir.path()),
				modelRegistry,
				model: carrier,
				settings: Settings.isolated({ modelRoles: { image: "openai/gpt-image-1" } }),
				isIdle: () => true,
				hasQueuedMessages: () => false,
				abort: () => {},
			};
			const tmpdirSpy = spyOn(os, "tmpdir").mockReturnValue(dir.path());
			try {
				await imageGenTool.execute("o8t", { subject: "a red square" }, undefined, ctx);
			} finally {
				tmpdirSpy.mockRestore();
				authStorage.close();
			}
			return undefined;
		},
		route: base => [`POST ${base}/responses`],
	},
	{
		id: "O9",
		name: "embeddings",
		vendor: "openai",
		states: [...ADDRESS_STATES, "empty", "ca", "ca-unset"],
		respond: () =>
			Response.json({
				object: "list",
				data: [{ object: "embedding", index: 0, embedding: [0.125, -0.25] }],
				model: "text-embedding-3-small",
				usage: { prompt_tokens: 1, total_tokens: 1 },
			}),
		send: async (address, fetch) => {
			await embed(
				catalogModel("openai", "text-embedding-3-small", address),
				{ input: "hello", encodingFormat: "float" },
				{ apiKey: OPENAI_KEY, fetch },
			);
			return undefined;
		},
		route: base => [`POST ${base}/embeddings`],
	},
	{
		id: "O10",
		name: "transcription",
		vendor: "openai",
		states: [...ADDRESS_STATES, "ca", "ca-unset"],
		respond: () => Response.json({ text: "hello" }),
		send: async (address, fetch) => {
			await transcribeAudio(
				catalogModel("openai", "whisper-1", address),
				{ audio: new Uint8Array([1, 2, 3]), mimeType: "audio/wav", fileName: "clip.wav", responseFormat: "json" },
				{ apiKey: OPENAI_KEY, fetch },
			);
			return undefined;
		},
		route: base => [`POST ${base}/audio/transcriptions`],
	},
	{
		id: "O11",
		name: "file upload",
		vendor: "openai",
		states: ADDRESS_STATES,
		respond: () => Response.json({ id: "file-uploaded-1", bytes: 3, status: "processed" }),
		send: async (address, fetch) => {
			const client = createOpenAIFileClient(catalogModel("openai", OPENAI_CHAT_ID, address), OPENAI_KEY, fetch);
			await client?.upload({ bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png", filename: "pixel.png" });
			return undefined;
		},
		// Only OpenAI's own service takes the upload; every other address gets no client and no request.
		route: base => (base === OPENAI_VENDOR_URL ? [`POST ${OPENAI_VENDOR_URL}/files`] : []),
	},
	{
		id: "O12",
		name: "decisions judge",
		vendor: "openai",
		states: [...ADDRESS_STATES, "ca", "ca-unset"],
		respond: () =>
			Response.json({
				model: "gpt-6-luna",
				answers: [{ type: "predicate", name: "damaged", probability: 0.9 }],
				usage: { input_tokens: 4, output_tokens: 0, total_tokens: 4 },
			}),
		send: async (address, fetch) => {
			await createNativeJudge(decisionsModel(address), { apiKey: OPENAI_KEY, fetch }).judge({
				state: { ticket: "The package arrived with a broken screen." },
				questions: {
					damaged: {
						type: "noul",
						instructions: "Does the customer report a damaged item?",
						criteria: { true: "The item itself is damaged." },
					},
				},
			});
			return undefined;
		},
		route: base => [`POST ${base}/decisions`],
	},
	{
		id: "O13",
		name: "images purge",
		vendor: "openai",
		states: ["set", "unset"],
		setVariables: BOTH_VARIABLES,
		setCompares: "route",
		respond: () => Response.json({ deleted: true }),
		send: async (_address, fetch) => {
			await purgeProviderFiles(["openai", "anthropic"], fetch);
			return undefined;
		},
		// Purge reads no provider file: it deletes at the vendor's fixed URL, so a moved address deletes nothing.
		route: base =>
			base === OPENAI_VENDOR_URL
				? [
						`DELETE ${ANTHROPIC_VENDOR_URL}/v1/files/${ANTHROPIC_HANDLE_ID}`,
						`DELETE ${OPENAI_VENDOR_URL}/files/${OPENAI_HANDLE_ID}`,
					]
				: [],
	},
	{
		id: "O14",
		name: "images probe",
		vendor: "openai",
		states: ["set", "unset"],
		setVariables: BOTH_VARIABLES,
		setCompares: "route",
		respond: () => notFound(),
		send: async (_address, fetch) => {
			await runImagesCommand(
				{ action: "probe", flags: { dir: os.tmpdir() } },
				imagesDependencies(os.tmpdir(), fetch, {
					queryProbe: async () => ({ ok: true, durationMs: 1, detail: "healthy" }),
				}),
			);
			return undefined;
		},
		// The probe talks only to the local image daemon; no provider request in any state.
		route: () => [],
	},
	{
		id: "O15",
		name: "connection prewarm",
		vendor: "openai",
		states: ADDRESS_STATES,
		respond: () => new Response(null, { status: 404 }),
		send: async (address, fetch) => {
			resetConnectionPrewarmForTesting();
			resetDispatchOriginsForTesting();
			try {
				const model = catalogModel("openai", OPENAI_CHAT_ID, address);
				await stream(model, chatContext(), { apiKey: OPENAI_KEY, fetch: async () => responsesStream() }).result();
				await prewarmModelConnection(model, { fetch });
			} finally {
				resetConnectionPrewarmForTesting();
				resetDispatchOriginsForTesting();
			}
			return undefined;
		},
		// Only the catalog host is warmed, and only after a turn reached it.
		route: base => (base === OPENAI_VENDOR_URL ? ["HEAD https://api.openai.com"] : []),
	},
	{
		id: "A1",
		name: "anthropic chat",
		vendor: "anthropic",
		states: [...ADDRESS_STATES, ...FOUNDRY_STATES],
		// Chat keeps the vendor's compat flags under the variable today, so only the address is held equal.
		setCompares: "url",
		respond: () => anthropicStream(ANTHROPIC_CHAT_ID),
		send: async (address, fetch) => {
			await stream(catalogModel("anthropic", ANTHROPIC_CHAT_ID, address), chatContext(), {
				apiKey: ANTHROPIC_KEY,
				fetch,
			}).result();
			return undefined;
		},
		route: base => [`POST ${base}/v1/messages`],
	},
	{
		id: "A2",
		name: "anthropic model discovery",
		vendor: "anthropic",
		states: [...ADDRESS_STATES, "empty", ...FOUNDRY_STATES, "foundry-no-url", "foundry-file-other"],
		respond: anthropicModelsResponder,
		send: async (address, fetch) => {
			const options = anthropicModelManagerOptions({
				apiKey: ANTHROPIC_KEY,
				// The registry passes the bundled rows' address.
				baseUrl: address ?? ANTHROPIC_VENDOR_URL,
				fetch: keyedOnly(fetch),
			});
			const rows = await options.fetchDynamicModels?.();
			return (rows ?? []).map(row => row.baseUrl);
		},
		route: base => [`GET ${base}/v1/models`],
		rowBaseUrl: ANTHROPIC_VENDOR_URL,
	},
	{
		id: "A3",
		name: "anthropic web search",
		vendor: "anthropic",
		states: [...ADDRESS_STATES, ...FOUNDRY_STATES, "ca", "ca-unset"],
		respond: () =>
			Response.json({
				id: "msg_search_1",
				model: ANTHROPIC_CHAT_ID,
				content: [],
				usage: { input_tokens: 1, output_tokens: 2 },
			}),
		send: async (address, fetch) => {
			const fixture = searchFixture("anthropic", ANTHROPIC_KEY);
			try {
				await searchAnthropic({
					query: "bun release",
					systemPrompt: "Search the web.",
					authStorage: fixture.authStorage,
					modelRegistry: fixture.modelRegistry,
					model: catalogModel("anthropic", ANTHROPIC_CHAT_ID, address),
					fetch,
				});
			} finally {
				fixture.authStorage.close();
			}
			return undefined;
		},
		route: base => [`POST ${base}/v1/messages?beta=true`],
	},
	{
		id: "A4",
		name: "anthropic file upload",
		vendor: "anthropic",
		states: [...ADDRESS_STATES, ...FOUNDRY_STATES],
		respond: () => Response.json({ id: "file-uploaded-1", mime_type: "image/png", size_bytes: 3 }),
		send: async (address, fetch) => {
			const client = createAnthropicFileClient(
				catalogModel("anthropic", ANTHROPIC_CHAT_ID, address),
				ANTHROPIC_KEY,
				fetch,
			);
			await client?.upload({ bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png", filename: "pixel.png" });
			return undefined;
		},
		route: base => (base === ANTHROPIC_VENDOR_URL ? [`POST ${ANTHROPIC_VENDOR_URL}/v1/files`] : []),
	},
	{
		id: "A5",
		name: "anthropic images purge",
		vendor: "anthropic",
		states: ["set", "unset", ...FOUNDRY_STATES],
		setCompares: "route",
		respond: () => Response.json({ deleted: true }),
		send: async (_address, fetch) => {
			await purgeProviderFiles(["anthropic"], fetch);
			return undefined;
		},
		route: base =>
			base === ANTHROPIC_VENDOR_URL ? [`DELETE ${ANTHROPIC_VENDOR_URL}/v1/files/${ANTHROPIC_HANDLE_ID}`] : [],
	},
];

// ---------------------------------------------------------------------------
// Rows outside the state table
// ---------------------------------------------------------------------------

/**
 * One Responses turn over a WebSocket (`preferWebsockets: true`) to a local
 * Responses server. `set`: the built-in model at OpenAI's address, with
 * `OPENAI_BASE_URL` at the server. `unset`: the variable deleted and the model
 * a provider file builds at the server's address, the path that opens the
 * socket today. Either way the server gets one upgrade on `/v1/responses` that
 * carries the key, and the turn goes over that socket.
 */
async function responsesWebSocket(state: "set" | "unset"): Promise<void> {
	const wire = responsesEndpoint((socket, _body, index) => send(socket, textEvents("WS", `resp_ws_${index}`)));
	const providerSessionState = new Map<string, ProviderSessionState>();
	try {
		const serverUrl = `http://127.0.0.1:${wire.server.port}/v1`;
		const model =
			state === "set" ? catalogModel("openai", OPENAI_CHAT_ID) : catalogModel("openai", OPENAI_CHAT_ID, serverUrl);
		const variables: Variables = state === "set" ? { OPENAI_BASE_URL: serverUrl } : {};
		const result = await withEnv(exactly(variables), () =>
			stream(model, chatContext(), {
				apiKey: OPENAI_KEY,
				sessionId: `vendor-base-url-websocket-${state}`,
				providerSessionState,
				preferWebsockets: true,
			}).result(),
		);
		expect({
			modelBaseUrl: model.baseUrl,
			upgrades: wire.upgrades.map(upgrade => ({
				path: upgrade.path,
				authorization: upgrade.headers.get("authorization"),
			})),
			frames: wire.requests.length,
			httpRequests: wire.httpRequests.length,
			stopReason: result.stopReason,
			errorMessage: result.errorMessage,
		}).toEqual({
			modelBaseUrl: state === "set" ? OPENAI_VENDOR_URL : serverUrl,
			upgrades: [{ path: "/v1/responses", authorization: `Bearer ${OPENAI_KEY}` }],
			frames: 1,
			httpRequests: 0,
			stopReason: "stop",
			errorMessage: undefined,
		});
	} finally {
		for (const entry of providerSessionState.values()) entry.close();
		await wire.server.stop(true);
	}
}

// `ModelSpec` types `baseUrl` as a string; a custom provider entry that names no address leaves it unset.
const NO_ADDRESS = undefined as unknown as string;

/** A model of a custom OpenAI-compatible provider with no address of its own. */
function addresslessCompatModel(): Model<Api> {
	return buildModel({
		id: "compat-chat",
		name: "Compat Chat",
		api: "openai-completions",
		provider: "my-compat",
		baseUrl: NO_ADDRESS,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4_096,
	});
}

async function genericFallback(state: "set" | "unset"): Promise<void> {
	const variables: Variables = state === "set" ? { OPENAI_BASE_URL: OPENAI_VARIABLE_URL } : {};
	const observed = await withEnv(exactly(variables), async () => {
		const { sent, fetch } = recorder(() => completionsStream("compat-chat"));
		const result = await stream(addresslessCompatModel(), chatContext(), { apiKey: OPENAI_KEY, fetch }).result();
		return { requests: lines(sent), stopReason: result.stopReason, errorMessage: result.errorMessage };
	});
	if (state === "set") {
		expect(observed).toMatchObject({
			requests: [`POST ${OPENAI_VARIABLE_URL}/chat/completions`],
			stopReason: "stop",
		});
	} else {
		// The generic fallback's own default: the request setup falls back to OpenAI's address.
		expect(observed).toMatchObject({
			requests: [`POST ${OPENAI_VENDOR_URL}/chat/completions`],
			stopReason: "stop",
		});
	}
}

async function withCacheDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	using dir = TempDir.createSync("@vendor-base-url-cache-");
	return await fn(dir.path());
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

async function discoveryWritesBuiltInAddress(): Promise<void> {
	/** Runs OpenAI's then Anthropic's discovery into a cache of its own with exactly `variables` set. */
	const discover = (variables: Variables) =>
		withCacheDir(dir =>
			withEnv(exactly(variables), async () => {
				const cacheDbPath = path.join(dir, "models.db");
				const openai = recorder(openaiResponder);
				await resolveProviderModels(
					{ ...openaiModelManagerOptions({ apiKey: OPENAI_KEY, fetch: keyedOnly(openai.fetch) }), cacheDbPath },
					"online",
				);
				const anthropic = recorder(anthropicModelsResponder);
				await resolveProviderModels(
					{
						...anthropicModelManagerOptions({
							apiKey: ANTHROPIC_KEY,
							baseUrl: ANTHROPIC_VENDOR_URL,
							fetch: keyedOnly(anthropic.fetch),
						}),
						cacheDbPath,
					},
					"online",
				);
				const rows = (provider: Vendor) =>
					(readModelCache(provider, CACHE_TTL_MS, Date.now, cacheDbPath)?.models ?? [])
						.map(model => [model.id, model.baseUrl] as const)
						.sort(([a], [b]) => a.localeCompare(b));
				return {
					openai: { requests: lines(openai.sent), rows: rows("openai") },
					anthropic: { requests: lines(anthropic.sent), rows: rows("anthropic") },
				};
			}),
		);
	const set = await discover(BOTH_VARIABLES);
	const deleted = await discover({});
	const variableOrigins = [new URL(OPENAI_VARIABLE_URL).origin, new URL(ANTHROPIC_VARIABLE_URL).origin];
	const observed = (vendor: Vendor) => ({
		requests: set[vendor].requests,
		rows: set[vendor].rows,
		rowsCached: set[vendor].rows.length > 0,
		rowAtVariableAddress: set[vendor].rows.some(([, baseUrl]) =>
			variableOrigins.some(origin => baseUrl.startsWith(origin)),
		),
	});
	// R3: each row keeps the address the same discovery writes with the variables deleted.
	expect({ openai: observed("openai"), anthropic: observed("anthropic") }).toEqual({
		openai: {
			requests: [`GET ${OPENAI_VARIABLE_URL}/models`],
			rows: deleted.openai.rows,
			rowsCached: true,
			rowAtVariableAddress: false,
		},
		anthropic: {
			requests: [`GET ${ANTHROPIC_VARIABLE_URL}/v1/models`],
			rows: deleted.anthropic.rows,
			rowsCached: true,
			rowAtVariableAddress: false,
		},
	});
}

async function chatReturnsToVendorAfterUnset(): Promise<void> {
	const observed = await withCacheDir(async dir => {
		const cacheDbPath = path.join(dir, "models.db");
		const modelsPath = path.join(dir, "models.yml");
		/** Runs `fn` on a new registry over the shared cache, then closes its auth storage. */
		const withRegistry = async <T>(fetch: FetchImpl, fn: (registry: ModelRegistry) => Promise<T>): Promise<T> => {
			const authStorage = await AuthStorage.create(":memory:");
			authStorage.keys.setRuntime("openai", OPENAI_KEY);
			try {
				return await fn(new ModelRegistry(authStorage, modelsPath, { fetch, cacheDbPath }));
			} finally {
				authStorage.close();
			}
		};

		// The first registry discovers with the variable set and writes the cached rows.
		const writer = recorder(openaiResponder);
		await withEnv(exactly({ OPENAI_BASE_URL: OPENAI_VARIABLE_URL }), () =>
			withRegistry(keyedOnly(writer.fetch), registry => registry.refreshProvider("openai", "online")),
		);

		// The second registry reads the cached rows with `getAll()`, which also writes the composed catalog,
		// then chats with the variable deleted.
		const chatter = recorder(openaiResponder);
		const secondRegistryChat = await withEnv(exactly({}), () =>
			withRegistry(keyedOnly(chatter.fetch), async registry => {
				registry.getAll();
				const cached = registry.find("openai", OPENAI_CHAT_ID);
				if (cached) await stream(cached, chatContext(), { apiKey: OPENAI_KEY, fetch: chatter.fetch }).result();
				return lines(chatter.sent);
			}),
		);

		// The third registry reads the composed catalog back with `getAll()`, then discovers again with the variable set.
		const reader = recorder(openaiResponder);
		const third = await withRegistry(keyedOnly(reader.fetch), async registry => {
			const providerBaseUrl = await withEnv(exactly({}), async () => {
				registry.getAll();
				return registry.getProviderBaseUrl("openai");
			});
			const before = reader.sent.length;
			await withEnv(exactly({ OPENAI_BASE_URL: OPENAI_VARIABLE_URL }), () =>
				registry.refreshProvider("openai", "online"),
			);
			return { providerBaseUrl, discovery: lines(reader.sent.slice(before)) };
		});
		return {
			firstRegistryDiscovery: lines(writer.sent),
			secondRegistryChat,
			thirdRegistryProviderBaseUrl: third.providerBaseUrl,
			thirdRegistryDiscovery: third.discovery,
		};
	});
	expect(observed).toEqual({
		firstRegistryDiscovery: [`GET ${OPENAI_VARIABLE_URL}/models`],
		secondRegistryChat: [`POST ${OPENAI_VENDOR_URL}/responses`],
		thirdRegistryProviderBaseUrl: OPENAI_VENDOR_URL,
		thirdRegistryDiscovery: [`GET ${OPENAI_VARIABLE_URL}/models`],
	});
}

/** The requests `send` makes while `NODE_EXTRA_CA_CERTS` names a test CA, through a spy on the global `fetch`. */
async function captureWithCa(
	respond: Responder,
	variables: Variables,
	send: () => Promise<unknown>,
): Promise<readonly SentRequest[]> {
	using dir = TempDir.createSync("@vendor-base-url-ca-");
	const caPath = dir.join("test-ca.pem");
	await Bun.write(caPath, TEST_CA);
	const { sent, fetch } = recorder(respond);
	const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fetch as typeof globalThis.fetch);
	try {
		await withEnv(exactly({ ...variables, NODE_EXTRA_CA_CERTS: caPath }), async () => {
			await send();
		});
	} finally {
		fetchSpy.mockRestore();
	}
	return sent;
}

const carriesTestCa = (request: SentRequest): boolean => Array.isArray(request.ca) && request.ca.includes(TEST_CA);

/**
 * A model of another provider on a path `openai` shares. With both variables set and the test CA named, its
 * requests go to its own address and carry no CA of `NODE_EXTRA_CA_CERTS`: its fetch is the one it has without
 * this change.
 */
interface OtherProviderCase {
	readonly name: string;
	readonly respond: Responder;
	send(): Promise<unknown>;
	readonly route: readonly string[];
}

const AZURE_URL = "https://example-resource.openai.azure.com/openai/v1";
const OTHER_EMBEDDINGS_URL = "https://api.fireworks.ai/inference/v1";
const CODEX_TEST_URL = "https://openai-codex.example/v1";
const OTHER_PROVIDER_KEY = "test-other-provider-key";

function codexModel(id: string, kind: "chat" | "image"): Model<Api> {
	return buildModel({
		id,
		name: `openai-codex/${id}`,
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: CODEX_TEST_URL,
		kind,
		reasoning: false,
		input: kind === "image" ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	});
}

const OTHER_PROVIDER_CASES: readonly OtherProviderCase[] = [
	{
		name: "X1 Azure remote compaction",
		respond: (url, method) =>
			method === "POST" && url.pathname.endsWith("/responses/compact")
				? Response.json({ output: [{ type: "compaction", encrypted_content: "enc-azure" }] })
				: notFound(),
		send: () =>
			compact(
				compactionPreparation(false),
				buildModel({
					id: "gpt-5",
					name: "GPT-5 Azure",
					api: "azure-openai-responses",
					provider: "azure-openai",
					baseUrl: AZURE_URL,
					reasoning: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 400_000,
					maxTokens: 128_000,
					remoteCompaction: { enabled: true, api: "azure-openai-responses" },
				}),
				"azure-key",
				undefined,
				undefined,
				{ fetch: NO_FETCH },
			),
		route: [`POST ${AZURE_URL}/responses/compact?api-version=v1`],
	},
	{
		name: "X2 embeddings of a non-openai model",
		respond: () =>
			Response.json({
				object: "list",
				data: [{ object: "embedding", index: 0, embedding: [0.125, -0.25] }],
				model: "text-embedding-3-small",
				usage: { prompt_tokens: 1, total_tokens: 1 },
			}),
		send: () =>
			embed(
				catalogModel("openai", "text-embedding-3-small", OTHER_EMBEDDINGS_URL, { provider: "fireworks" }),
				{ input: "hello", encodingFormat: "float" },
				{ apiKey: OTHER_PROVIDER_KEY },
			),
		route: [`POST ${OTHER_EMBEDDINGS_URL}/embeddings`],
	},
	{
		name: "X3 hosted openai-codex image",
		respond: () =>
			sse([
				{ type: "response.output_item.done", item: { type: "image_generation_call", result: "iVBORw0KGgo=" } },
				{ type: "response.completed", response: { output: [], usage: { input_tokens: 1, output_tokens: 1 } } },
			]),
		send: () =>
			generateImage(
				codexModel("gpt-image-2", "image"),
				{ prompt: "a red square" },
				{ apiKey: OTHER_PROVIDER_KEY, carrier: codexModel("gpt-5.5", "chat") },
			),
		route: [`POST ${CODEX_TEST_URL}/codex/responses`],
	},
];

async function otherProviderKeepsItsFetch(otherCase: OtherProviderCase): Promise<void> {
	const sent = await captureWithCa(otherCase.respond, BOTH_VARIABLES, () => otherCase.send());
	expect({ requests: lines(sent), testCa: sent.map(carriesTestCa) }).toEqual({
		requests: [...otherCase.route],
		testCa: otherCase.route.map(() => false),
	});
}

/**
 * Remote compaction of an `openai` model whose headers resolve at request time, as a provider file's headers
 * do. Compaction reads them into a copy of the rebuilt model; the request `OPENAI_BASE_URL` redirects still
 * trusts the test CA.
 */
async function compactionWithResolvedHeaders(v2: boolean): Promise<void> {
	const pathCase = PATHS.find(candidate => candidate.id === (v2 ? "O7" : "O6"));
	if (!pathCase) throw new Error("the remote compaction rows are missing");
	const spec = v2 ? { remoteCompaction: { v2StreamingEnabled: true } } : undefined;
	const model: Model<Api> = {
		...catalogModel("openai", OPENAI_COMPUTER_ID, undefined, spec),
		resolveHeaders: async () => ({ "x-resolved-header": "1" }),
	};
	const sent = await captureWithCa(pathCase.respond, { OPENAI_BASE_URL: OPENAI_VARIABLE_URL }, () =>
		compact(compactionPreparation(v2), model, OPENAI_KEY, undefined, undefined, v2 ? { tools: [READ_TOOL] } : {}),
	);
	expect({ requests: lines(sent), testCa: sent.map(carriesTestCa) }).toEqual({
		requests: pathCase.route(OPENAI_VARIABLE_URL),
		testCa: [true],
	});
}

const ROWS: Array<[string, () => Promise<void>]> = [
	...PATHS.flatMap(pathCase =>
		pathCase.states.map((state): [string, () => Promise<void>] => [
			`${pathCase.id} ${pathCase.name}: ${state}`,
			() => checkState(pathCase, state),
		]),
	),
	["O2 responses websocket: set", () => responsesWebSocket("set")],
	["O2 responses websocket: unset", () => responsesWebSocket("unset")],
	["O16 generic fallback: set", () => genericFallback("set")],
	["O16 generic fallback: unset", () => genericFallback("unset")],
	["O6h remote compaction v1 with headers resolved at request time: ca", () => compactionWithResolvedHeaders(false)],
	["O7h remote compaction v2 with headers resolved at request time: ca", () => compactionWithResolvedHeaders(true)],
	["C1 cache: discovery with the variable set writes the built-in address", discoveryWritesBuiltInAddress],
	...OTHER_PROVIDER_CASES.map((otherCase): [string, () => Promise<void>] => [
		`${otherCase.name}: keeps its fetch, no test CA`,
		() => otherProviderKeepsItsFetch(otherCase),
	]),
	["C2 cache: after the variable is deleted, chat goes to the vendor again", chatReturnsToVendorAfterUnset],
];

describe("vendor base URL variables", () => {
	it.each(ROWS)("%s", async (_name, run) => run(), 30_000);
});
