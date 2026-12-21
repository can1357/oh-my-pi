import { type } from "@oh-my-pi/omptype";
import { revisionAtLeast } from "../compat/revision";
import { classifyModel } from "../compat/taxonomy";
import { getBundledModels } from "../models";
import { withEndpointDescription } from "../provider-models/advertised-reasoning";
import { toModelSpec } from "../provider-models/bundled-references";
import { listRequestCredentials, withCredentialHeaders } from "../provider-models/list-credentials";
import {
	type Api,
	type FetchImpl,
	type Model,
	type ModelSpec,
	SAMPLING_PARAMETER_NAMES,
	STANDARD_SAMPLING_PARAMETERS,
} from "../types";
import { discoveryFetch, isRecord } from "../utils";
import { ListingRoster, providerLocalId } from "./own-prefix";

const GOOGLE_GENERATIVE_AI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 25;

// Hoisted: constructing type("string")/type("number") per property per row
// builds a fresh schema (~2 closures + 13 slots) on a discovery hot path.
const stringSchema = type("string");
const numberSchema = type("number");

const resilientString = type("unknown").pipe(val => {
	if (val === undefined) return undefined;
	const out = stringSchema(val);
	return out instanceof type.errors ? undefined : out;
});

const resilientNumber = type("unknown").pipe(val => {
	if (val === undefined) return undefined;
	const out = numberSchema(val);
	return out instanceof type.errors ? undefined : out;
});

const geminiModelListItemSchema = type({
	"name?": resilientString,
	"displayName?": resilientString,
	"supportedGenerationMethods?": "string[]",
	"inputTokenLimit?": resilientNumber,
	"outputTokenLimit?": resilientNumber,
	"topK?": resilientNumber,
	// A gateway's description of the row (`withEndpointDescription`), read only at a redirected endpoint.
	"architecture?": "unknown",
	"input_modalities?": "unknown",
	"supported_parameters?": "unknown",
	"supports_reasoning?": "unknown",
	"reasoning?": "unknown",
});

type GeminiModelListItem = typeof geminiModelListItemSchema.infer;

const modelsSchema = type("unknown[]")
	.pipe(items => {
		const parsedItems: GeminiModelListItem[] = [];
		for (const item of items) {
			const parsed = geminiModelListItemSchema(item);
			if (!(parsed instanceof type.errors)) {
				parsedItems.push(parsed);
			}
		}
		return parsedItems;
	})
	.default(() => []);

const geminiModelListResponseSchema = type({
	models: modelsSchema,
	"nextPageToken?": resilientString,
});
/**
 * Configuration for Google Generative AI model discovery.
 */
export interface GeminiDiscoveryOptions {
	/** The list API's key, sent in `x-goog-api-key`. A keyless endpoint (a local proxy) is asked without one. */
	apiKey?: string;
	/**
	 * Headers sent with every page request (a gateway's own headers). The key rides in
	 * `x-goog-api-key`, which replaces a header of that name here, and never in the URL.
	 */
	headers?: Record<string, string>;
	/** Optional endpoint override for testing or proxying. */
	baseUrl?: string;
	/** Optional requested page size for model listing. */
	pageSize?: number;
	/** Maximum number of pages to request before stopping pagination. */
	maxPages?: number;
	/** Optional abort signal for HTTP requests. */
	signal?: AbortSignal;
	/** Optional fetch implementation override for tests. */
	fetch?: FetchImpl;
	/**
	 * The endpoint is a gateway's: its list is its roster, so a list read only in
	 * part (a page without a model list, a repeated page token, or the page cap
	 * while a next page is named) is no list, and its description of each row
	 * outranks the catalog's. Google's own list is not its roster, so there the
	 * pages read stand, as they always have.
	 */
	redirected?: boolean;
	/** The APIs an override scoped to them sends to `baseUrl`; a row of another API keeps its vendor root. */
	apis?: readonly Api[];
}

/**
 * Fetches and normalizes Google Generative AI models from the public models endpoint.
 *
 * Returns `null` on transport/protocol failures.
 * Returns `[]` only when the endpoint responds successfully with no usable models.
 */
export async function fetchGeminiModels(
	options: GeminiDiscoveryOptions,
): Promise<ModelSpec<"google-generative-ai">[] | null> {
	const apiKey = options.apiKey?.trim() || undefined;

	const fetchImpl = discoveryFetch(options.fetch);
	const baseUrl = normalizeBaseUrl(options.baseUrl);
	const pageSize = normalizePositiveInt(options.pageSize, DEFAULT_PAGE_SIZE);
	const maxPages = normalizePositiveInt(options.maxPages, DEFAULT_MAX_PAGES);

	const bundledById = new Map(
		getBundledModels("google").map(model => [model.id, toModelSpec(model as Model<"google-generative-ai">)]),
	);
	const roster = new ListingRoster<"google-generative-ai">("google", "last", options.redirected === true, baseUrl);
	const seenTokens = new Set<string>();
	let nextPageToken: string | undefined;
	let complete = false;
	// The key rides in a header, never in the URL, which logs and error messages record.
	const headers = withCredentialHeaders(options.headers, listRequestCredentials("x-goog-api-key", apiKey).headers);

	for (let page = 0; page < maxPages; page += 1) {
		let response: Response;
		try {
			const requestUrl = buildModelsUrl(baseUrl, pageSize, nextPageToken);
			response = await fetchImpl(requestUrl, {
				method: "GET",
				headers,
				signal: options.signal,
			});
		} catch {
			return null;
		}

		if (!response.ok) {
			return null;
		}

		let payload: unknown;
		try {
			payload = await response.json();
		} catch {
			return null;
		}

		// A page of a gateway's list without a model list is a failed page.
		if (options.redirected && !(isRecord(payload) && Array.isArray(payload.models))) {
			return null;
		}
		const parsed = geminiModelListResponseSchema(payload);
		if (parsed instanceof type.errors) {
			return null;
		}

		for (const item of parsed.models) {
			const listedId = normalizeModelId(item.name);
			if (!listedId) continue;
			roster.add(listedId, id => {
				const model = normalizeModel(item, id, baseUrl, bundledById, options.redirected === true, options.apis);
				return model && options.redirected ? withEndpointDescription(item, model) : model;
			});
		}

		const token = normalizePageToken(parsed.nextPageToken);
		if (!token) {
			complete = true;
			break;
		}
		if (seenTokens.has(token)) {
			break;
		}
		seenTokens.add(token);
		nextPageToken = token;
	}
	// Reading stopped while the list still names a next page (a repeated token,
	// or the page cap): a gateway's list is its roster, so a part of it is no list.
	if (options.redirected && !complete) return null;

	return roster.rows().sort((left, right) => left.id.localeCompare(right.id));
}

function buildModelsUrl(baseUrl: string, pageSize: number, pageToken?: string): URL {
	const url = new URL(`${baseUrl}/models`);
	url.searchParams.set("pageSize", String(pageSize));
	if (pageToken) {
		url.searchParams.set("pageToken", pageToken);
	}
	return url;
}

function normalizeBaseUrl(baseUrl?: string): string {
	const value = (baseUrl ?? GOOGLE_GENERATIVE_AI_BASE_URL).trim();
	if (!value) {
		return GOOGLE_GENERATIVE_AI_BASE_URL;
	}
	return value.replace(/\/+$/, "");
}

function normalizePositiveInt(value: number | undefined, fallback: number): number;
function normalizePositiveInt(value: number | undefined, fallback: number | null): number | null;
function normalizePositiveInt(value: number | undefined, fallback: number | null): number | null {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		return fallback;
	}
	const normalized = Math.floor(value);
	return normalized > 0 ? normalized : fallback;
}

function normalizePageToken(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const token = value.trim();
	return token.length > 0 ? token : undefined;
}

function normalizeModel(
	item: GeminiModelListItem,
	id: string,
	baseUrl: string,
	bundledById: Map<string, ModelSpec<"google-generative-ai">>,
	redirected: boolean,
	apis: readonly Api[] | undefined,
): ModelSpec<"google-generative-ai"> | null {
	// A redirected endpoint's list is its roster of every kind: a listed catalog
	// model stays with the catalog's kind and runner even when it does not
	// generate content (a judge). An unknown id that does not is dropped, since
	// nothing names the runner that would serve it.
	// Admission and kind read the id with the provider's own prefix stripped; the row keeps its id.
	const local = bundledById.get(providerLocalId("google", id));
	if (!supportsTextGeneration(item.supportedGenerationMethods) && !(redirected && local)) {
		return null;
	}
	// A row whose API an override scoped to other APIs does not send to `baseUrl` (the native API under
	// `api: openai-completions`, a judge under `api: google-generative-ai`) keeps its vendor root.
	const rootFor = (api: Api, vendorRoot: string | undefined): string =>
		apis === undefined || apis.includes(api) ? baseUrl : (vendorRoot ?? GOOGLE_GENERATIVE_AI_BASE_URL);

	const reference = bundledById.get(id);
	const contextWindow = normalizePositiveInt(item.inputTokenLimit, reference?.contextWindow ?? null);
	const maxTokens = normalizePositiveInt(item.outputTokenLimit, reference?.maxTokens ?? null);
	const name = normalizeModelName(item.displayName, reference?.name ?? id);
	// The ListModels contract disallows a top-k override when the model has no topK default.
	const compat = {
		...reference?.compat,
		samplingParameters:
			item.topK !== undefined && item.topK > 0 ? SAMPLING_PARAMETER_NAMES : STANDARD_SAMPLING_PARAMETERS,
	};

	if (reference) {
		return {
			...reference,
			id,
			name,
			baseUrl: rootFor(reference.api, reference.baseUrl),
			contextWindow,
			maxTokens,
			compat,
		};
	}
	// A listing under the provider's own prefix (`google/gemini-decision-1`) borrows nothing from the
	// catalog row of its local id but a kind other than chat and its runner, as the OpenAI mapper's
	// `listedTask` does: a judge keeps its judge API, an image model its image kind.
	const tasked = local !== undefined && (local.api !== "google-generative-ai" || (local.kind ?? "chat") !== "chat");
	const task = tasked ? { api: local.api, ...(local.kind !== undefined && { kind: local.kind }) } : undefined;
	const api = task?.api ?? "google-generative-ai";
	return {
		id,
		name,
		api: "google-generative-ai",
		provider: "google",
		baseUrl: rootFor(api, local?.baseUrl),
		reasoning: inferReasoningFromIdentity(id),
		input: inferInputFromIdentity(id),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens,
		compat,
		...task,
	} as ModelSpec<"google-generative-ai">;
}

function normalizeModelId(value: string | undefined): string | null {
	if (!value) {
		return null;
	}
	const trimmed = value.trim();
	if (!trimmed) {
		return null;
	}
	return trimmed.startsWith("models/") ? trimmed.slice("models/".length) : trimmed;
}

function normalizeModelName(displayName: string | undefined, id: string): string {
	const trimmed = displayName?.trim();
	return trimmed ? trimmed : id;
}

function supportsTextGeneration(methods: string[] | undefined): boolean {
	if (!methods || methods.length === 0) {
		return false;
	}
	return methods.some(method => method === "generateContent");
}

// Rows without a bundled reference carry no capability metadata, so these seeds
// come from the classified identity; `-thinking` stays a token check because the
// experimental `*-thinking-exp` ids carry it mid-name, where the collapse
// vocabulary's thinking suffix does not reach.
function inferReasoningFromIdentity(id: string): boolean {
	if (id.toLowerCase().includes("thinking")) return true;
	const identity = classifyModel("google", id, { lenient: true });
	return identity.class === "gemini" && (identity.family === "pro" || revisionAtLeast(identity.revision, "2.5"));
}

function inferInputFromIdentity(id: string): ("text" | "image")[] {
	if (classifyModel("google", id, { lenient: true }).class === "gemini") return ["text", "image"];
	// residue: non-Gemini rows only name image input as a capability token.
	const normalized = id.toLowerCase();
	return normalized.includes("vision") || normalized.includes("image") ? ["text", "image"] : ["text"];
}
