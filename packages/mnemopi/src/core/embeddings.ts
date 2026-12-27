import { mkdirSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { type ApiKey, getOpenRouterHeaders, withAuth } from "@oh-my-pi/pi-ai";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { hostMatchesUrl } from "@oh-my-pi/pi-catalog/hosts";
import {
	$env,
	$flag,
	extractHttpStatusFromError,
	fetchWithRetry,
	getFastembedCacheDir,
	logger,
	withLoopPhase,
} from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import type { EmbeddingModel, FlagEmbedding } from "fastembed";
import { loadFastembed, withEmbedSessionBudget } from "./fastembed-runtime";
import { isFastembedModelCached } from "./fastembed-model-cache";
import {
	type EmbeddingOutput,
	getMnemopiRuntimeOptions,
	mnemopiDebugEnabled,
	resolveEmbeddingProvider,
} from "./runtime-options";
import { clipToWindow, DEFAULT_INPUT_CHARS } from "./text-window";

export type { EmbeddingOutput } from "./runtime-options";
export { cosineSimilarity } from "./vector-math";

export type Vector = Float32Array;
export type EmbeddingMatrix = Vector[];

/**
 * One {@link embed} row per input, in order. A `null` row is an input a hosted provider refused on
 * its own (a content filter, or over its size limit even at the shortest window) while the rest of
 * its request embedded; callers keep such a memory unembedded instead of failing its batch-mates.
 */
export type EmbeddingResult = (Vector | null)[];

/** Plain text a provider is asked to embed when only its answer, not the vector, matters. */
export const EMBEDDING_PROBE_TEXT = "mnemopi embedding probe";

export interface EmbeddingProvider {
	embed(texts: readonly string[]): EmbeddingOutput | Promise<EmbeddingOutput>;
	available?(): boolean | Promise<boolean>;
}

export type StandardEmbeddingModel = Exclude<EmbeddingModel, EmbeddingModel.CUSTOM>;

export interface LocalEmbeddingModel {
	embed(texts: string[], batchSize?: number): EmbeddingOutput;
	queryEmbed?(query: string): Promise<number[]>;
}

export type LocalModelInitOptions = {
	model: StandardEmbeddingModel;
	cacheDir?: string;
	showDownloadProgress?: boolean;
	/**
	 * Whether files missing from the cache may be downloaded (default true). With
	 * `false`, a model that is not fully cached rejects with
	 * {@link EmbeddingModelMissingError} before the fastembed runtime is touched.
	 */
	allowDownload?: boolean;
};
export type LocalModelInitializer = (options: LocalModelInitOptions) => Promise<LocalEmbeddingModel>;

const QUERY_CACHE_MAX = 512;

let providerOverride: EmbeddingProvider | null = null;
// Local encoders are cached per resolved fastembed model id: two Mnemopi instances
// in one process configured with different local models must each load their own
// encoder instead of reusing whichever model happened to initialize first. A failed
// init evicts only that model's entry so other models' encoders stay warm.
const localModelPromises = new Map<string, Promise<LocalEmbeddingModel>>();
const readyLocalModels = new Set<string>();
let localModelInitializer: LocalModelInitializer = defaultLocalModelInitializer;
let apiCallCount = 0;
const queryCache = new LRUCache<string, Vector>({ max: QUERY_CACHE_MAX });

// Provider identity table for the cache key. Each unique `provider` object/function
// (configured via `withMnemopiRuntimeOptions`) gets a stable integer id so the cache
// scope reflects the runtime's actual embedding source. Two Mnemopi instances in the
// same process using different providers/models hash to disjoint keys and never
// collide on the same query text. `0` is the sentinel for "env-default fallback".
const providerIds = new WeakMap<object, number>();
let nextProviderId = 1;

/**
 * Quarantine the exact ONNX file named by a "Protobuf parsing failed" init
 * error. A truncated cached model blocks local embeddings forever: the
 * downloader treats the existing file as complete, so every init re-parses
 * the same broken bytes. The extracted path is error-message CONTENT, so it
 * is only honored when it resolves inside the fastembed cache directory —
 * never rename an arbitrary file a dependency happens to mention. Atomic
 * rename; losing a concurrent-heal race (file already renamed/removed)
 * still returns true because a retry is safe either way.
 * @internal exported for tests
 */
export async function quarantineCorruptModelFile(message: string, cacheDir?: string): Promise<boolean> {
	const match = /Load model from (.+?\.onnx) failed:.*Protobuf parsing failed/i.exec(message);
	if (!match) return false;
	const modelFile = nodePath.resolve(match[1]);
	const cacheRoot = nodePath.resolve(cacheDir ?? getFastembedCacheDir());
	if (!modelFile.startsWith(cacheRoot + nodePath.sep)) return false;
	try {
		await fsp.rename(modelFile, `${modelFile}.corrupt-${Date.now()}`);
		logger.warn("mnemopi: quarantined corrupt local embedding model; retrying init", { modelFile });
	} catch {
		// Concurrent heal or vanished file: the single retry stays safe. A
		// rename that failed with the file still in place just makes the
		// retry surface the original error again.
	}
	return true;
}

/** A local embedding model that is not fully cached was needed while downloads were not allowed. */
export class EmbeddingModelMissingError extends Error {
	override readonly name = "EmbeddingModelMissingError";

	constructor(model: string) {
		super(`Local embedding model ${model.replace(/^fast-/, "")} is not downloaded`);
	}
}

/**
 * Shared local-model initializer: FlagEmbedding.init with a corrupt-cache heal.
 * A corrupt model blob (Protobuf parse failure) quarantines the file and
 * retries once; fastembed re-downloads any file missing from the model's
 * cache directory, unless `allowDownload` is false. Also the initializer the
 * embed worker uses in its subprocess; the in-process seam stays
 * {@link setLocalModelInitializer}.
 *
 * The ONNX sessions fastembed builds here from the model cache carry the
 * embedding thread budget ({@link withEmbedSessionBudget}); it is off again by
 * the time this returns, and never touches a session built from anywhere else,
 * so a consumer sharing the same onnxruntime copy keeps its own defaults.
 */
export async function defaultLocalModelInitializer(options: LocalModelInitOptions): Promise<LocalEmbeddingModel> {
	const cacheDir = options.cacheDir ?? getFastembedCacheDir();
	const { allowDownload = true, ...fastembedOptions } = options;
	const initOptions = { ...fastembedOptions, cacheDir };
	if (!allowDownload && !(await isFastembedModelCached(options.model, cacheDir))) {
		throw new EmbeddingModelMissingError(options.model);
	}
	const { FlagEmbedding } = await loadFastembed();
	const encoder = await withEmbedSessionBudget(cacheDir, async () => {
		try {
			return await FlagEmbedding.init(initOptions);
		} catch (error) {
			const message = error instanceof Error ? error.message : "";
			if (/Protobuf parsing failed/i.test(message) && (await quarantineCorruptModelFile(message, cacheDir))) {
				if (!allowDownload) throw new EmbeddingModelMissingError(options.model);
				return FlagEmbedding.init(initOptions);
			}
			throw error;
		}
	});
	return unpadded(encoder);
}

/**
 * Run each text through `encoder` at its own token length (#22355).
 *
 * fastembed 3.0.0 pads every input to the full 512-token window, so a short recall
 * query paid for a whole window. Its `embed` sizes the batch tensor from the first
 * row, so unpadded rows cannot share a pass; one text per pass measured faster than
 * padding each batch to its longest row, for both mixed and full-window batches.
 * Vectors are unchanged: pooling already ignores padded positions.
 */
function unpadded(encoder: FlagEmbedding): LocalEmbeddingModel {
	// `tokenizer` is private in fastembed's typings; fastembed is pinned (package.json peerDependencies).
	encoder["tokenizer"].disablePadding();
	return {
		async *embed(texts) {
			for (const text of texts) yield* encoder.embed([text]);
		},
	};
}

function activeEmbeddingOptions() {
	return getMnemopiRuntimeOptions()?.embeddings;
}

/**
 * Compose the per-query cache key. Includes the active provider's identity, the
 * resolved model name, and the API base URL so two `Mnemopi` instances in the same
 * process that point at different providers/models never share a cached query
 * vector. Provider identity comes from `providerIds` (WeakMap-assigned integer);
 * `0` is the sentinel for "no provider configured, fall back to env defaults".
 */
function queryCacheKey(text: string): string {
	const active = activeEmbeddingOptions();
	const provider = active?.provider as object | undefined;
	let providerId = 0;
	if (provider !== undefined) {
		const existing = providerIds.get(provider);
		if (existing === undefined) {
			providerId = nextProviderId++;
			providerIds.set(provider, providerId);
		} else {
			providerId = existing;
		}
	}
	const model = defaultModel();
	const apiUrl = active?.apiUrl ?? "";
	// `input_type` changes the vector a query embeds to, so a toggle must not reuse cached ones.
	return `${providerId}::${model}::${apiUrl}::${sendInputType() ? "typed" : ""}::${text}`;
}

function inTestRuntime(): boolean {
	return $env.NODE_ENV === "test" || $env.BUN_ENV === "test";
}

export function embeddingsDisabled(): boolean {
	const active = activeEmbeddingOptions();
	if (active?.disabled !== undefined) {
		return active.disabled;
	}
	return $flag("MNEMOPI_NO_EMBEDDINGS");
}

/**
 * Resolved per-input character cap for {@link embed}.
 *
 * Reads (in order): the active runtime scope's `embeddings.maxInputChars`, then
 * `MNEMOPI_EMBEDDING_MAX_INPUT_CHARS`, then the bundled `8192` default. `0`
 * disables the cap entirely.
 */
function effectiveMaxInputChars(): number {
	const override = activeEmbeddingOptions()?.maxInputChars;
	if (override !== undefined) return Math.max(0, Math.trunc(override));
	const envValue = Number.parseInt($env.MNEMOPI_EMBEDDING_MAX_INPUT_CHARS ?? "", 10);
	if (Number.isFinite(envValue) && envValue >= 0) return envValue;
	return DEFAULT_INPUT_CHARS;
}

/** Dense-cosine floor by model family: Qwen3 and Harrier embedders score relevant memories lower. */
export function denseMinCosineForModel(model: string): number {
	return /qwen3|harrier/i.test(model) ? 0.5 : 0.65;
}

/**
 * Cosine a stored memory needs to count as a dense hit for `model`. Reads (in order): the active
 * runtime scope's `embeddings.denseMinCosine`, then `MNEMOPI_DENSE_MIN_COSINE`, then the model
 * family default. A value that is not finite or not positive is ignored and the next source is
 * read; a finite positive value is capped at 1.
 */
export function effectiveDenseMinCosine(model: string): number {
	const usable = (value: number | undefined): value is number =>
		value !== undefined && Number.isFinite(value) && value > 0;
	const override = activeEmbeddingOptions()?.denseMinCosine;
	if (usable(override)) return Math.min(1, override);
	const envValue = Number.parseFloat($env.MNEMOPI_DENSE_MIN_COSINE ?? "");
	if (usable(envValue)) return Math.min(1, envValue);
	return denseMinCosineForModel(model);
}

/**
 * Clip every input to {@link effectiveMaxInputChars} so a runaway retention
 * transcript can't blow past the embedding model's context window. Uses a
 * head/tail split via {@link clipToWindow} so the embedding still sees the
 * tail of the conversation (where the latest topic shifts live) and not just
 * the stale prefix. Returns the original array when no input needs trimming
 * (the common case); the new array is allocated only when at least one input
 * is oversized so we don't churn arrays for the typical short-query path
 * through `embedQuery`. Emits one debug-or-warn log per call summarizing how
 * many inputs were trimmed and by how much — silent truncation was the
 * original bug (#3126).
 */
function capInputs(texts: readonly string[]): readonly string[] {
	const max = effectiveMaxInputChars();
	if (max === 0) return texts;
	let trimmed: string[] | null = null;
	let trimmedCount = 0;
	let maxOriginalLen = 0;
	for (let i = 0; i < texts.length; i++) {
		const text = texts[i] ?? "";
		if (text.length <= max) continue;
		if (trimmed === null) trimmed = texts.slice() as string[];
		trimmed[i] = clipToWindow(text, max);
		trimmedCount++;
		if (text.length > maxOriginalLen) maxOriginalLen = text.length;
	}
	if (trimmed === null) return texts;
	logger[mnemopiDebugEnabled() ? "warn" : "debug"]("mnemopi: embedding input truncated", {
		inputCount: texts.length,
		trimmedCount,
		maxOriginalLen,
		maxInputChars: max,
	});
	return trimmed;
}

function embeddingApiKey(): ApiKey {
	const active = activeEmbeddingOptions();
	if (active?.apiKey !== undefined) {
		return active.apiKey;
	}
	return $env.MNEMOPI_EMBEDDING_API_KEY || $env.OPENROUTER_API_KEY || $env.OPENAI_API_KEY || "";
}

/** A resolver always counts as configured; a static key only when non-empty. */
function embeddingKeyConfigured(key: ApiKey = embeddingApiKey()): boolean {
	return typeof key === "function" || key !== "";
}

function embeddingBaseUrl(): string {
	const active = activeEmbeddingOptions();
	if (active?.apiUrl !== undefined) {
		return active.apiUrl;
	}
	return $env.MNEMOPI_EMBEDDING_API_URL || $env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1";
}

function defaultModel(): string {
	const active = activeEmbeddingOptions();
	if (active?.model !== undefined) {
		return active.model;
	}
	return $env.MNEMOPI_EMBEDDING_MODEL || "BAAI/bge-small-en-v1.5";
}

/** Whether API requests carry `input_type`: `embeddings.inputType`, then `MNEMOPI_EMBEDDING_INPUT_TYPE`. */
function sendInputType(): boolean {
	return activeEmbeddingOptions()?.inputType ?? $flag("MNEMOPI_EMBEDDING_INPUT_TYPE");
}

/** What a text is embedded as: a recall query, or a stored memory (the default). */
export type EmbeddingRole = "query" | "document";

/**
 * Resolve the embedding model name for the currently active runtime scope.
 *
 * Reads (in order): the active provider's `model` from `withMnemopiRuntimeOptions`,
 * the `MNEMOPI_EMBEDDING_MODEL` env var, then the bundled fastembed default. Stored
 * alongside each row in `memory_embeddings.model` so migrations can re-embed when
 * the active model changes.
 */
export function currentEmbeddingModel(): string {
	return defaultModel();
}

export function isApiModel(modelName: string): boolean {
	if (
		modelName.startsWith("openai/") ||
		modelName.includes("text-embedding") ||
		modelName.startsWith("text-embedding")
	) {
		return true;
	}
	const active = activeEmbeddingOptions();
	const baseUrl = active?.apiUrl ?? ($env.MNEMOPI_EMBEDDING_API_URL || $env.OPENROUTER_BASE_URL);
	if (baseUrl !== undefined && baseUrl !== "" && !hostMatchesUrl(baseUrl, "openrouter")) {
		return true;
	}
	return $flag("MNEMOPI_EMBEDDINGS_VIA_API");
}

const MODEL_DIMS: Record<string, number> = {
	"BAAI/bge-small-en-v1.5": 384,
	"BAAI/bge-base-en-v1.5": 768,
	"BAAI/bge-large-en-v1.5": 1024,
	"BAAI/bge-small-zh-v1.5": 512,
	"BAAI/bge-base-zh-v1.5": 768,
	"BAAI/bge-large-zh-v1.5": 1024,
	"intfloat/multilingual-e5-small": 384,
	"intfloat/multilingual-e5-base": 768,
	"intfloat/multilingual-e5-large": 1024,
	"BAAI/bge-m3": 1024,
	"BAAI/bge-multilingual-gemma2": 3584,
	"openai/text-embedding-3-small": 1536,
	"openai/text-embedding-3-large": 3072,
	"text-embedding-3-small": 1536,
	"text-embedding-3-large": 3072,
	"jina-embeddings-v5-omni-nano": 768,
	"jina-embeddings-v5-omni-small": 1024,
};
export function embeddingDimFor(modelName: string): number {
	const override = Number.parseInt($env.MNEMOPI_EMBEDDING_DIM ?? "", 10);
	if (Number.isFinite(override)) {
		return override;
	}
	return MODEL_DIMS[modelName] ?? 384;
}

/** Drain an embedding stream (a custom provider or fastembed) into a `Float32Array` matrix. */
async function collectMatrix(batches: EmbeddingOutput): Promise<EmbeddingMatrix> {
	const rows: Vector[] = [];
	for await (const batch of batches) {
		withLoopPhase("mnemopi.embed", () => {
			for (const row of batch) {
				rows.push(new Float32Array(row));
			}
		});
	}
	return rows;
}

const KNOWN_MODEL_NAMES: Record<string, string> = {
	"BAAI/bge-small-en-v1.5": "fast-bge-small-en-v1.5",
	"BAAI/bge-base-en-v1.5": "fast-bge-base-en-v1.5",
	"BAAI/bge-small-en": "fast-bge-small-en",
	"BAAI/bge-base-en": "fast-bge-base-en",
	"BAAI/bge-small-zh-v1.5": "fast-bge-small-zh-v1.5",
	"intfloat/multilingual-e5-large": "fast-multilingual-e5-large",
	"sentence-transformers/all-MiniLM-L6-v2": "fast-all-MiniLM-L6-v2",
};
/** The bundled fastembed model id for a model name, or `null` when fastembed has no local model for it. */
export function fastembedModelName(modelName: string): StandardEmbeddingModel | null {
	// Fastembed `EmbeddingModel` enum string values, inlined so resolving a model name
	// (and `available()`) never imports `fastembed` — its module eagerly loads the
	// `onnxruntime-node` native addon, which segfaults in some runtimes.
	const id = KNOWN_MODEL_NAMES[modelName];
	return id === undefined ? null : (id as StandardEmbeddingModel);
}

async function getLocalModel(): Promise<LocalEmbeddingModel | null> {
	const configuredModel = defaultModel();
	if (isApiModel(configuredModel) || embeddingsDisabled() || inTestRuntime()) {
		return null;
	}

	const modelName = fastembedModelName(configuredModel);
	if (modelName === null || activeEmbeddingOptions()?.allowLocal?.() === false) {
		return null;
	}
	if (activeEmbeddingOptions()?.allowLocalLoad?.() === false && !readyLocalModels.has(modelName)) return null;
	const cached = localModelPromises.get(modelName);
	if (cached !== undefined) {
		return cached;
	}

	const cacheDir = getFastembedCacheDir();
	mkdirSync(cacheDir, { recursive: true });
	const loading = localModelInitializer({
		model: modelName,
		cacheDir,
		showDownloadProgress: false,
	});
	localModelPromises.set(modelName, loading);
	try {
		const model = await loading;
		if (localModelPromises.get(modelName) === loading) readyLocalModels.add(modelName);
		return model;
	} catch (error) {
		logger[mnemopiDebugEnabled() ? "warn" : "debug"]("mnemopi: local embedding model failed to load", {
			model: modelName,
			error: String(error),
		});
		if (localModelPromises.get(modelName) === loading) localModelPromises.delete(modelName);
		return null;
	}
}

const DEFAULT_LOCAL_EMBEDDING_BATCH_SIZE = 8;
const DEFAULT_EMBEDDING_BATCH_SIZE = 64;

/**
 * Max texts per embedding request. Local inference uses smaller requests so
 * ordinary CPU batches stay below the host's hung-worker timeout. Hosted APIs
 * default to 64; both paths honor the runtime override and environment fallback.
 */
function embeddingBatchSize(defaultSize: number = DEFAULT_EMBEDDING_BATCH_SIZE): number {
	return (
		positiveBatchSize(activeEmbeddingOptions()?.batchSize) ??
		positiveBatchSize(Number.parseInt($env.MNEMOPI_EMBEDDING_BATCH_SIZE ?? "", 10)) ??
		defaultSize
	);
}

/** Floors a configured size to a whole request cap; undefined unless it is at least 1. */
function positiveBatchSize(value: number | undefined): number | undefined {
	if (value === undefined || !Number.isFinite(value)) return undefined;
	const size = Math.floor(value);
	return size >= 1 ? size : undefined;
}

// Same level policy as the local-model failures: debug, or warn when runtime debug is on.
function logEmbeddingRejection(status: number, body: string): void {
	logger[mnemopiDebugEnabled() ? "warn" : "debug"]("mnemopi embedding request rejected", {
		status,
		body: body.slice(0, 300),
	});
}

function reportRequestFailure(baseUrl: string, status: number | undefined, message: string): void {
	const onRequestFailed = activeEmbeddingOptions()?.onRequestFailed;
	if (onRequestFailed === undefined) return;
	try {
		onRequestFailed({ baseUrl, model: defaultModel(), status, message });
	} catch {
		// A host's reporting hook must not turn a failed embedding into a thrown one.
	}
}

/**
 * Server answers meaning an input is over the model's per-input limit: llama.cpp (`input (N tokens)
 * is too large to process`, `exceeds the available context size`), OpenAI (`maximum context
 * length`), TEI (`must have less than N tokens`), Ollama (`input length exceeds the context
 * length`). Resending the same request cannot succeed, whatever its status code.
 */
const OVERSIZE_INPUT_PATTERN =
	/\binput\b.*\btoo (?:large|long)\b|exceeds the available context|context length|less than \d+ tokens/i;

/** Shortest window a rejected input is re-clipped to before it counts as unembeddable. */
const MIN_REFIT_CHARS = 256;

/** Request deadline floor, retries included. */
const REQUEST_TIMEOUT_BASE_MS = 30_000;

/**
 * Deadline added per input character. llama.cpp on an Apple M4 embeds ~11k chars/s, so a full
 * 64-text batch of capped inputs takes ~47 s; 0.25 ms/char gives that batch ~160 s.
 */
const REQUEST_TIMEOUT_MS_PER_CHAR = 0.25;

/**
 * Statuses a provider answers when it refuses a request's inputs rather than the caller or itself:
 * a content filter (NVIDIA NIM answers 422 to any input containing `<img`) or an input it cannot
 * process. A wrong model or endpoint can answer them too; {@link embedApiFitted} tells the two apart.
 */
const INPUT_REJECTION_STATUSES: ReadonlySet<number> = new Set([400, 422]);

/** An `/embeddings` rejection that may be about one input rather than the whole request. */
interface InputRejection {
	status: number;
	detail: string;
	/** The body says an input is over the server's size limit, so re-clipping it can make it fit. */
	oversize: boolean;
}

async function embedApi(texts: readonly string[], role: EmbeddingRole): Promise<EmbeddingResult | null> {
	const size = embeddingBatchSize();
	const rows: EmbeddingResult = [];
	for (let offset = 0; offset < texts.length; offset += size) {
		const part = await embedApiFitted(texts.slice(offset, offset + size), role);
		if (part === null) {
			return null;
		}
		rows.push(...part);
	}
	return rows;
}

/**
 * Embed one request's texts, isolating inputs the server refuses on their own. Character caps cannot
 * track a server's token limit (dense text runs ~2.5 chars/token) and content filters screen text no
 * client can predict, so the server's answer is the bound: a rejected batch is bisected so its other
 * inputs still embed. A lone over-limit input is re-clipped to half its length until it fits; one
 * still rejected under {@link MIN_REFIT_CHARS}, or a lone refused input, comes back as a `null` row.
 *
 * A refusal that is not about size is first checked against {@link EMBEDDING_PROBE_TEXT}: when the
 * endpoint refuses that too, the request failed as a whole (wrong model, bad endpoint) and nothing is
 * bisected, so a misconfiguration costs one extra request instead of one per input.
 */
async function embedApiFitted(
	texts: readonly string[],
	role: EmbeddingRole,
	endpointAnswers = false,
): Promise<EmbeddingResult | null> {
	const result = await embedApiBatch(texts, role);
	if (result === null || Array.isArray(result)) return result;
	if (!result.oversize && !endpointAnswers) {
		const probe = await embedApiBatch([EMBEDDING_PROBE_TEXT], role);
		if (!Array.isArray(probe)) {
			// A failed probe request (`null`) was reported where it failed; a refused one comes back unreported.
			if (probe !== null) reportRequestFailure(embeddingBaseUrl(), result.status, result.detail);
			return null;
		}
		endpointAnswers = true;
	}
	if (texts.length > 1) {
		const mid = texts.length >>> 1;
		const head = await embedApiFitted(texts.slice(0, mid), role, endpointAnswers);
		if (head === null) return null;
		const tail = await embedApiFitted(texts.slice(mid), role, endpointAnswers);
		return tail === null ? null : [...head, ...tail];
	}
	const text = texts[0] ?? "";
	const max = text.length >>> 1;
	if (result.oversize && max >= MIN_REFIT_CHARS) {
		logger[mnemopiDebugEnabled() ? "warn" : "debug"]("mnemopi: embedding input over the server limit, re-clipping", {
			length: text.length,
			maxInputChars: max,
		});
		return embedApiFitted([clipToWindow(text, max)], role, endpointAnswers);
	}
	// The rest of the request embedded, so this is no failed request: the host's "embeddings failed, recall
	// falls back to keyword search" report would be wrong for every other memory.
	logger[mnemopiDebugEnabled() ? "warn" : "debug"](
		"mnemopi: embedding provider refused an input; it stays unembedded",
		{
			status: result.status,
			length: text.length,
		},
	);
	return [null];
}

/** Send one `/embeddings` request; a rejection that may be about one input comes back unreported for {@link embedApiFitted}. */
async function embedApiBatch(
	texts: readonly string[],
	role: EmbeddingRole,
): Promise<EmbeddingMatrix | InputRejection | null> {
	let chars = 0;
	for (const text of texts) chars += text.length;
	const baseUrl = embeddingBaseUrl();
	const allowRemote = activeEmbeddingOptions()?.allowRemote;
	if (allowRemote?.(baseUrl) === false) return null;
	const isCustom = !hostMatchesUrl(baseUrl, "openrouter");
	const apiKey = embeddingApiKey();
	if (!isCustom && !embeddingKeyConfigured(apiKey)) {
		return null;
	}

	const body = JSON.stringify({
		model: defaultModel(),
		input: texts,
		...(sendInputType() ? { input_type: role === "query" ? "query" : "passage" } : {}),
	});
	try {
		// withAuth re-resolves the key on 401 (force-refresh, then sibling
		// rotation) when `apiKey` is a resolver. The 429 backoff stays inside
		// the attempt via fetchWithRetry. An empty static key attempts without
		// an Authorization header (local/proxy setups).
		const response = await withAuth(apiKey, async key => {
			const headers: Record<string, string> = {
				"Content-Type": "application/json",
				...getOpenRouterHeaders(),
			};
			if (key !== "") {
				headers.Authorization = `Bearer ${key}`;
			}
			const res = await fetchWithRetry(`${baseUrl.replace(/\/+$/, "")}/embeddings`, {
				method: "POST",
				headers,
				body,
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_BASE_MS + chars * REQUEST_TIMEOUT_MS_PER_CHAR),
				maxAttempts: 3,
				defaultDelayMs: attempt => 2 ** attempt * 1000,
				shouldRetryResponse: (_response, detail) => !OVERSIZE_INPUT_PATTERN.test(detail),
				fetch: (input, init) => {
					if (allowRemote?.(baseUrl) === false) throw new Error("Remote embedding provider is not allowed");
					return fetch(input, init);
				},
			});
			if (res.status === 401) {
				// Keep the provider's denial text: the log can only show what the error carries.
				const detail = (await res.text().catch(() => "")).trim();
				throw new ProviderHttpError(detail || "mnemopi embedding request unauthorized (401)", 401, {
					headers: res.headers,
				});
			}
			return res;
		});
		if (!response.ok) {
			const detail = await response.text().catch(() => "");
			logEmbeddingRejection(response.status, detail);
			const oversize = OVERSIZE_INPUT_PATTERN.test(detail);
			if (oversize || INPUT_REJECTION_STATUSES.has(response.status)) {
				return { status: response.status, detail, oversize };
			}
			reportRequestFailure(baseUrl, response.status, detail);
			return null;
		}
		const data = (await response.json()) as { data?: Array<{ embedding: number[] }> };
		return withLoopPhase("mnemopi.embed", () => {
			const { data: rows } = data;
			// A short or long matrix would stamp vectors onto the wrong memories.
			if (rows === undefined || rows.length !== texts.length) {
				reportRequestFailure(baseUrl, undefined, "the response did not carry one embedding per input");
				return null;
			}
			apiCallCount += 1;
			return rows.map(row => new Float32Array(row.embedding));
		});
	} catch (error) {
		const status = extractHttpStatusFromError(error);
		const message = error instanceof Error ? error.message : String(error);
		if (status === undefined) {
			logger.debug("mnemopi embedding request failed", { error: String(error) });
		} else {
			logEmbeddingRejection(status, message);
		}
		// Offline mode can revoke remote access mid-request; that abort is not a provider failure.
		if (allowRemote?.(baseUrl) !== false) reportRequestFailure(baseUrl, status, message);
		return null;
	}
}

// Same level policy as the local-model failures: debug, or warn when runtime debug is on.
function logProviderFailure(message: string, error: unknown, context?: Record<string, unknown>): void {
	logger[mnemopiDebugEnabled() ? "warn" : "debug"](message, { ...context, error: String(error) });
}

async function providerAvailable(provider: EmbeddingProvider): Promise<boolean> {
	if (provider.available === undefined) {
		return true;
	}
	try {
		return await provider.available();
	} catch (error) {
		logProviderFailure("mnemopi: embedding provider availability check failed", error);
		return false;
	}
}

export function setEmbeddingProviderForTests(provider: EmbeddingProvider | null | undefined): void {
	providerOverride = provider ?? null;
	queryCache.clear();
}

export const setEmbeddingProvider = setEmbeddingProviderForTests;

export function setLocalModelInitializerForTests(initializer: LocalModelInitializer | null | undefined): void {
	localModelInitializer = initializer ?? defaultLocalModelInitializer;
	localModelPromises.clear();
	readyLocalModels.clear();
	queryCache.clear();
}

/**
 * Override the function used to construct the local fastembed model the next
 * time `embed()` is called. Lets a host (e.g. the agent CLI) keep
 * `onnxruntime-node` out of its own address space by routing every fastembed
 * load + inference through a dedicated subprocess. Same wipe semantics as the
 * `*ForTests` form: clears the cached model promise and the query cache so
 * subsequent embeds run through the new initializer immediately.
 */
export const setLocalModelInitializer = setLocalModelInitializerForTests;

export function resetEmbeddingProviderForTests(): void {
	providerOverride = null;
	localModelPromises.clear();
	readyLocalModels.clear();
	localModelInitializer = defaultLocalModelInitializer;
	apiCallCount = 0;
	queryCache.clear();
}

export const resetEmbeddingStateForTests = resetEmbeddingProviderForTests;

export async function available(): Promise<boolean> {
	if (embeddingsDisabled()) {
		return false;
	}
	const active = activeEmbeddingOptions();
	const activeProvider = resolveEmbeddingProvider(active?.provider);
	if (activeProvider !== undefined) {
		return active?.allowRemote?.("") === false ? false : providerAvailable(activeProvider);
	}
	if (providerOverride !== null) {
		return active?.allowRemote?.("") === false ? false : providerAvailable(providerOverride);
	}
	if (isApiModel(defaultModel())) {
		if (active?.allowRemote?.(embeddingBaseUrl()) === false) return false;
		const baseUrl = active?.apiUrl ?? ($env.MNEMOPI_EMBEDDING_API_URL || $env.OPENROUTER_BASE_URL);
		if (baseUrl !== undefined && baseUrl !== "" && !hostMatchesUrl(baseUrl, "openrouter")) {
			return true;
		}
		return embeddingKeyConfigured();
	}
	if (inTestRuntime() || active?.allowLocal?.() === false) {
		return false;
	}
	const model = fastembedModelName(defaultModel());
	return model !== null && (active?.allowLocalLoad?.() !== false || readyLocalModels.has(model));
}

export function availableApi(): boolean {
	return embeddingKeyConfigured();
}

/**
 * Embed a recall query. The runtime scope's `embeddings.queryPrefix` (else
 * `MNEMOPI_EMBEDDING_QUERY_PREFIX`) is prepended, and with `input_type` on the query is sent
 * as a `query`. Results are cached per prefixed text and embedding source.
 */
export async function embedQuery(text: string): Promise<Vector | null> {
	if (text === "" || embeddingsDisabled()) {
		return null;
	}
	const input = (activeEmbeddingOptions()?.queryPrefix ?? $env.MNEMOPI_EMBEDDING_QUERY_PREFIX ?? "") + text;
	const key = queryCacheKey(input);
	const cached = queryCache.get(key);
	if (cached !== undefined) {
		return cached;
	}
	const vectors = await embed([input], "query");
	const vector = vectors?.[0] ?? null;
	if (vector !== null) {
		queryCache.set(key, vector);
	}
	return vector;
}

/**
 * Embed `texts` as `role`, one row per input. `null` when nothing could be embedded (embeddings off,
 * no provider, a failed request); a `null` row is one input a hosted provider refused on its own.
 */
export async function embed(
	texts: readonly string[],
	role: EmbeddingRole = "document",
): Promise<EmbeddingResult | null> {
	if (texts.length === 0 || embeddingsDisabled()) {
		return null;
	}
	texts = capInputs(texts);
	const options = activeEmbeddingOptions();
	const activeProvider = resolveEmbeddingProvider(options?.provider);
	if (activeProvider !== undefined) {
		if (options?.allowRemote?.("") === false) return null;
		try {
			return await collectMatrix(await activeProvider.embed(texts));
		} catch (error) {
			logProviderFailure("mnemopi: embedding provider failed", error, { textCount: texts.length });
			return null;
		}
	}
	if (providerOverride !== null) {
		if (options?.allowRemote?.("") === false) return null;
		try {
			return await collectMatrix(await providerOverride.embed(texts));
		} catch (error) {
			logProviderFailure("mnemopi: embedding provider failed", error, { textCount: texts.length });
			return null;
		}
	}
	if (isApiModel(defaultModel())) {
		return embedApi(texts, role);
	}
	if (texts.length === 1) {
		const key = queryCacheKey(texts[0] ?? "");
		const cached = queryCache.get(key);
		if (cached !== undefined) {
			return [cached];
		}
	}
	const model = await getLocalModel();
	if (model === null || activeEmbeddingOptions()?.allowLocal?.() === false) {
		return null;
	}
	try {
		const size = embeddingBatchSize(DEFAULT_LOCAL_EMBEDDING_BATCH_SIZE);
		const vectors = await withLoopPhase("mnemopi.embed", () => collectMatrix(model.embed(texts.slice(0, size))));
		for (let offset = size; offset < texts.length; offset += size) {
			const part = texts.slice(offset, offset + size);
			vectors.push(...(await withLoopPhase("mnemopi.embed", () => collectMatrix(model.embed(part)))));
		}
		if (vectors.length === 1) {
			const vector = vectors[0];
			if (vector !== undefined) {
				queryCache.set(queryCacheKey(texts[0] ?? ""), vector);
			}
		}
		return vectors;
	} catch (error) {
		logger[mnemopiDebugEnabled() ? "warn" : "debug"]("mnemopi: local embedding failed", {
			textCount: texts.length,
			error: String(error),
		});
		return null;
	}
}

export function getEmbeddingApiCallCountForTests(): number {
	return apiCallCount;
}

export const DEFAULT_MODEL = defaultModel();
export const EMBEDDING_DIM = embeddingDimFor(DEFAULT_MODEL);
