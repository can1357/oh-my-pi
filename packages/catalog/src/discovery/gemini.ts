import { type } from "@oh-my-pi/omptype";
import { revisionAtLeast } from "../compat/revision";
import { classifyModel } from "../compat/taxonomy";
import { getBundledModel } from "../models";
import { toModelSpec } from "../provider-models/bundled-references";
import { type FetchImpl, type ModelSpec, SAMPLING_PARAMETER_NAMES, STANDARD_SAMPLING_PARAMETERS } from "../types";
import { discoveryFetch } from "../utils";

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
	"thinking?": type("unknown").pipe(value => (typeof value === "boolean" ? value : undefined)),
	"topK?": resilientNumber,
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

type GeminiModelMetadata = Pick<
	ModelSpec<"google-generative-ai">,
	"id" | "name" | "contextWindow" | "maxTokens" | "reasoning" | "input" | "supportsTools" | "kind"
> & { advertisedThinking?: boolean; topK?: number };

interface NormalizedGeminiModel {
	metadata: GeminiModelMetadata;
	reference?: ModelSpec<"google-generative-ai">;
}

/** Gemini ListModels omits the top-k default when overrides are unsupported. */
export function geminiSamplingParameters(topK: number | undefined) {
	return topK !== undefined && topK > 0 ? SAMPLING_PARAMETER_NAMES : STANDARD_SAMPLING_PARAMETERS;
}

/** Collect normalized Gemini model metadata using the caller's discovery transport. */
export async function collectGeminiModelPages(
	fetchPage: (pageToken?: string) => Promise<unknown>,
	maxPages = DEFAULT_MAX_PAGES,
): Promise<GeminiModelMetadata[] | null> {
	const models = await collectGeminiModels(fetchPage, maxPages);
	return models?.map(model => model.metadata) ?? null;
}

async function collectGeminiModels(
	fetchPage: (pageToken?: string) => Promise<unknown>,
	maxPages: number,
): Promise<NormalizedGeminiModel[] | null> {
	const modelsById = new Map<string, NormalizedGeminiModel>();
	const seenTokens = new Set<string>();
	let nextPageToken: string | undefined;
	for (let page = 0; page < maxPages; page += 1) {
		const parsed = geminiModelListResponseSchema(await fetchPage(nextPageToken));
		if (parsed instanceof type.errors) return null;
		for (const item of parsed.models) {
			const model = normalizeModel(item);
			if (model) modelsById.set(model.metadata.id, model);
		}
		nextPageToken = normalizePageToken(parsed.nextPageToken);
		if (!nextPageToken || seenTokens.has(nextPageToken)) break;
		seenTokens.add(nextPageToken);
	}
	return Array.from(modelsById.values());
}

/**
 * Configuration for Google Generative AI model discovery.
 */
export interface GeminiDiscoveryOptions {
	/** API key for the Google Generative AI public endpoint. */
	apiKey: string;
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
	if (!options.apiKey.trim()) {
		return null;
	}

	const fetchImpl = discoveryFetch(options.fetch);
	const baseUrl = normalizeBaseUrl(options.baseUrl);
	const pageSize = normalizePositiveInt(options.pageSize, DEFAULT_PAGE_SIZE);
	const maxPages = normalizePositiveInt(options.maxPages, DEFAULT_MAX_PAGES);

	const models = await collectGeminiModels(async pageToken => {
		const requestUrl = buildModelsUrl(baseUrl, options.apiKey, pageSize, pageToken);
		try {
			const response = await fetchImpl(requestUrl, {
				method: "GET",
				signal: options.signal,
			});
			return response.ok ? await response.json() : null;
		} catch {
			return null;
		}
	}, maxPages);
	if (!models) return null;

	return models
		.map(({ metadata: { advertisedThinking: _, topK, ...model }, reference }): ModelSpec<"google-generative-ai"> => {
			return {
				...(reference ?? {
					api: "google-generative-ai",
					provider: "google",
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				}),
				...model,
				reasoning: reference ? model.reasoning : inferReasoningFromIdentity(model.id),
				baseUrl,
				compat: {
					...reference?.compat,
					samplingParameters: geminiSamplingParameters(topK),
				},
			};
		})
		.sort((left, right) => left.id.localeCompare(right.id));
}

function buildModelsUrl(baseUrl: string, apiKey: string, pageSize: number, pageToken?: string): URL {
	const url = new URL(`${baseUrl}/models`);
	url.searchParams.set("key", apiKey);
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

function normalizeModel(item: GeminiModelListItem): NormalizedGeminiModel | null {
	const id = normalizeModelId(item.name);
	if (!id) {
		return null;
	}
	if (!supportsTextGeneration(item.supportedGenerationMethods)) {
		return null;
	}

	const model = getBundledModel<"google-generative-ai">("google", id);
	const reference = model && toModelSpec(model);
	return {
		reference,
		metadata: {
			id,
			name: normalizeModelName(item.displayName, reference?.name ?? id),
			...(reference?.kind !== undefined ? { kind: reference.kind } : {}),
			reasoning: reference?.reasoning,
			input: reference?.input ?? inferInputFromIdentity(id),
			...(reference?.supportsTools !== undefined ? { supportsTools: reference.supportsTools } : {}),
			contextWindow: normalizePositiveInt(item.inputTokenLimit, reference?.contextWindow ?? null),
			maxTokens: normalizePositiveInt(item.outputTokenLimit, reference?.maxTokens ?? null),
			advertisedThinking: item.thinking,
			topK: item.topK,
		},
	};
}

function normalizeModelId(value: string | undefined): string | null {
	if (!value) {
		return null;
	}
	const trimmed = value.trim();
	if (!trimmed) {
		return null;
	}
	return (trimmed.startsWith("models/") ? trimmed.slice("models/".length).trim() : trimmed) || null;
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
