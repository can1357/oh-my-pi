import { type } from "@oh-my-pi/omptype";
import { compareRevision, parseRevision } from "../compat/revision";
import { classifyModel } from "../compat/taxonomy";
import { Effort } from "../effort";
import { getBundledModel, getBundledModels } from "../models";
import type { FetchImpl, ModelSpec } from "../types";
import { discoveryFetch, isRecord, parseServiceTierIds } from "../utils";
import { CODEX_BASE_URL, isOfficialCodexApiUrl, OPENAI_HEADER_VALUES, OPENAI_HEADERS } from "../wire/codex";
import { getCodexClientVersion } from "../wire/codex-version";

const OFFICIAL_MODEL_LIST_PATHS = ["/codex/models"] as const;
const CUSTOM_MODEL_LIST_PATHS = ["/codex/models", "/models"] as const;
const DEFAULT_CONTEXT_WINDOW = 272_000;
const DEFAULT_MAX_TOKENS = 128_000;
/**
 * Fallback for GPT-5.6-family SKUs when upstream omits `context_window`: the
 * generic {@link DEFAULT_CONTEXT_WINDOW} (272000) understates the registry's
 * former 372000 hard capacity (#5705).
 */
const GPT_5_6_CONTEXT_WINDOW = 372_000;
/**
 * OpenAI enabled a 1M-token window for subscription Codex on GPT-5.6
 * luna/sol/terra (2026-08-16), but the Codex model registry still reports the
 * stale 272000 — so the reported value must be floored, not just defaulted
 * (openai/codex#38917; Codex CLI override `model_context_window = 1000000`).
 */
const GPT_5_6_1M_CONTEXT_WINDOW = 1_000_000;
const CODEX_GPT_5_6_1M_SLUGS: ReadonlySet<string> = new Set(["gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra"]);
/**
 * Codex advertises worker-mode SKUs under a `-wm` suffix (`gpt-5.6-luna-wm`).
 *
 * Those rows route through the same Codex backend as their plain SKU, but an
 * authoritative discovery list that only advertises the `-wm` slug prunes the
 * bundled plain model, leaving a configured `openai-codex/gpt-5.6-luna`
 * unresolvable except via fuzzy fallback onto the `-wm` row — which this user's
 * ChatGPT account rejects. The compatibility rule, scoped to Codex discovery:
 * a `-wm` slug whose plain counterpart exists in the bundled Codex catalog is
 * ALSO registered under its plain id. Both listings derive their base-model
 * metadata (1M-window floor, daybreak pricing, context fallback) from the
 * canonical plain slug — the suffix is a routing variant, not a different
 * model, so the `-wm` row no longer keeps stale backend-parsed capability
 * values while its plain listing is enriched.
 *
 * Deliberate boundary: the "safe" gate is the bundled Codex catalog. A `-wm`
 * slug whose plain counterpart is only a user-local models.yml entry (not
 * bundled) stays verbatim — authoritative discovery for genuinely distinct
 * `-wm` SKUs is preserved, and a hidden plain backend entry can be re-surfaced
 * through its advertised `-wm` row because the configured plain slug must
 * resolve.
 */
const CODEX_WORKER_SUFFIX = "-wm";
const CODEX_REMOTE_COMPACTION = {
	enabled: true,
	api: "openai-codex-responses",
	v2StreamingEnabled: true,
} as const;

const codexModelEntrySchema = type({
	"slug?": "unknown",
	"id?": "unknown",
	"display_name?": "unknown",
	"context_window?": "unknown",
	"max_context_window?": "unknown",
	"default_reasoning_level?": "unknown",
	"supported_reasoning_levels?": "unknown",
	"model_messages?": "unknown",
	"input_modalities?": "unknown",
	"visibility?": "unknown",
	"priority?": "unknown",
	"prefer_websockets?": "unknown",
	"use_responses_lite?": "unknown",
	"available_access_programs?": "unknown",
	"service_tiers?": "unknown",
});

const codexModelsResponseSchema = type({
	"models?": "unknown[]",
	"data?": "unknown[]",
});

type CodexModelEntry = typeof codexModelEntrySchema.infer;
interface NormalizedCodexModel {
	model: ModelSpec<"openai-codex-responses">;
	priority: number;
}

/**
 * Fetch options for OpenAI Codex model discovery.
 */
export interface CodexModelDiscoveryOptions {
	/** OAuth access token used for `Authorization: Bearer ...`. */
	accessToken: string;
	/** ChatGPT account id value used for `chatgpt-account-id` header. */
	accountId?: string;
	/** Base URL for Codex backend. Defaults to `https://chatgpt.com/backend-api`. */
	baseUrl?: string;
	/** Optional client version attached as `client_version` query parameter. */
	clientVersion?: string;
	/** Optional endpoint path candidates. Defaults to `/codex/models` on the official ChatGPT backend, or `/codex/models` then `/models` for custom base URLs. */
	paths?: readonly string[];
	/** Additional headers merged on top of required Codex headers. */
	headers?: Record<string, string>;
	/** Abort signal for network request cancellation. */
	signal?: AbortSignal;
	/** Optional fetch implementation override for tests. */
	fetchFn?: FetchImpl;
}

/**
 * Normalized Codex discovery response.
 */
export interface CodexModelDiscoveryResult {
	models: ModelSpec<"openai-codex-responses">[];
	etag?: string;
	/**
	 * A definitive per-account denial (401/403 auth, 402 payment). `models` is
	 * empty; unlike transport/parse failures, sibling accounts can still supply
	 * an authoritative catalog.
	 */
	rejectedStatus?: 401 | 402 | 403;
}

/**
 * Fetches model metadata from Codex backend and normalizes it for pi model management.
 *
 * Returns `null` when no supported model-list route can be fetched/parsed.
 * Returns `{ models: [] }` when a route succeeds but yields no usable models.
 */
export async function fetchCodexModels(options: CodexModelDiscoveryOptions): Promise<CodexModelDiscoveryResult | null> {
	const fetchFn = discoveryFetch(options.fetchFn);
	const baseUrl = normalizeBaseUrl(options.baseUrl);
	const paths = normalizePaths(options.paths, baseUrl);
	const clientVersion = normalizeClientVersion(options.clientVersion) ?? getCodexClientVersion();
	const headers = buildCodexHeaders(options, clientVersion);

	let sawSuccessfulResponse = false;
	for (const path of paths) {
		if (options.signal?.aborted) {
			return null;
		}
		const requestUrl = buildModelsUrl(baseUrl, path, clientVersion);
		let response: Response;
		try {
			response = await fetchFn(requestUrl, {
				method: "GET",
				headers,
				signal: options.signal,
			});
		} catch {
			if (options.signal?.aborted) {
				return null;
			}
			continue;
		}

		if (response.status === 401 || response.status === 402 || response.status === 403) {
			return { models: [], rejectedStatus: response.status };
		}
		if (!response.ok) {
			continue;
		}

		let payload: unknown;
		try {
			payload = await response.json();
		} catch {
			if (options.signal?.aborted) {
				return null;
			}
			continue;
		}

		const models = normalizeCodexModels(payload, baseUrl, options.accountId);
		if (models === null) {
			continue;
		}
		sawSuccessfulResponse = true;
		const etag = getResponseEtag(response.headers);
		return etag ? { models, etag } : { models };
	}
	return sawSuccessfulResponse ? { models: [] } : null;
}

function normalizeBaseUrl(baseUrl: string | undefined): string {
	const raw = (baseUrl ?? CODEX_BASE_URL).trim();
	if (!raw) {
		return CODEX_BASE_URL;
	}
	return raw.replace(/\/+$/, "");
}

function normalizePaths(paths: readonly string[] | undefined, baseUrl: string): string[] {
	// The official ChatGPT `/models` route returns the ChatGPT Web roster (`-wm`,
	// `research`, alpha gates) rather than Codex SKUs; caching it as authoritative
	// hides new plain Codex models whenever `/codex/models` transiently fails.
	const defaultPaths = isOfficialCodexApiUrl(baseUrl) ? OFFICIAL_MODEL_LIST_PATHS : CUSTOM_MODEL_LIST_PATHS;
	if (!paths || paths.length === 0) {
		return [...defaultPaths];
	}
	const normalized = paths
		.map(path => path.trim())
		.filter(path => path.length > 0)
		.map(path => (path.startsWith("/") ? path : `/${path}`));
	return normalized.length > 0 ? normalized : [...defaultPaths];
}

function buildModelsUrl(baseUrl: string, path: string, clientVersion: string | undefined): string {
	const url = new URL(`${baseUrl}${path}`);
	if (clientVersion && clientVersion.trim().length > 0) {
		url.searchParams.set("client_version", clientVersion.trim());
	}
	return url.toString();
}

function buildCodexHeaders(options: CodexModelDiscoveryOptions, clientVersion: string): Headers {
	const headers = new Headers(options.headers);
	headers.set("Authorization", `Bearer ${options.accessToken}`);
	if (options.accountId && options.accountId.trim().length > 0) {
		headers.set(OPENAI_HEADERS.ACCOUNT_ID, options.accountId);
	}
	headers.set(OPENAI_HEADERS.ORIGINATOR, OPENAI_HEADER_VALUES.ORIGINATOR_CODEX);
	headers.set(OPENAI_HEADERS.VERSION, clientVersion);
	headers.set("accept", "application/json");
	return headers;
}

function normalizeClientVersion(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	if (!/^\d+\.\d+\.\d+$/.test(trimmed)) {
		return undefined;
	}
	return trimmed;
}

function normalizeCodexModels(
	payload: unknown,
	baseUrl: string,
	accountId: string | undefined,
): ModelSpec<"openai-codex-responses">[] | null {
	const parsedResponse = codexModelsResponseSchema(payload);
	if (parsedResponse instanceof type.errors) {
		return null;
	}

	const entries = parsedResponse.models ?? parsedResponse.data ?? [];
	const parsedEntries: ParsedCodexModelEntry[] = [];
	for (const entry of entries) {
		const parsed = parseCodexModelEntry(entry);
		if (parsed) {
			parsedEntries.push(parsed);
		}
	}

	// A worker `-wm` slug gets an extra plain-id route only when the bundled
	// catalog ships the plain SKU (the "safe" precondition); the backend's own
	// plain slug wins over any synthesized clone, and unknown `-wm` SKUs stay
	// verbatim. Both listings of a safe `-wm` model carry the same base-model
	// metadata (context-window floor, daybreak pricing) derived from the
	// canonical plain slug — the suffix is a routing variant, not a different
	// model.
	const advertisedSlugs = new Set(parsedEntries.map(parsed => parsed.slug));
	// Codex's `display_name` is a title-cased slug (`GPT-6.2-Sol`); the same
	// model's first-party OpenAI row carries the spelling every other surface
	// uses (`GPT-6.2 Sol`). `keep-bundled-names` only covers ids already in the
	// bundled Codex catalog, so models Codex lists ahead of it need this.
	const referenceNames = new Map(getBundledModels("openai").map(model => [model.id, model.name]));
	const normalized: NormalizedCodexModel[] = [];
	for (const parsed of parsedEntries) {
		const canonicalSlug = plainCounterpartForWorkerSlug(parsed.slug) ?? parsed.slug;
		normalized.push(
			buildNormalizedCodexModel(parsed, parsed.slug, canonicalSlug, baseUrl, accountId, referenceNames),
		);
		const plainSlug = canonicalSlug !== parsed.slug ? canonicalSlug : null;
		if (plainSlug && !advertisedSlugs.has(plainSlug)) {
			normalized.push(
				buildNormalizedCodexModel(parsed, plainSlug, canonicalSlug, baseUrl, accountId, referenceNames),
			);
		}
	}

	normalized.sort((left, right) => {
		if (left.priority !== right.priority) {
			return left.priority - right.priority;
		}
		return left.model.id.localeCompare(right.model.id);
	});

	return normalized.map(item => item.model);
}

/**
 * Map a Codex worker `-wm` slug to its plain counterpart when the bundled
 * catalog registers that plain SKU. Returns `null` for non-worker slugs and
 * for `-wm` slugs without a safe plain counterpart.
 */
function plainCounterpartForWorkerSlug(slug: string): string | null {
	if (!slug.endsWith(CODEX_WORKER_SUFFIX)) {
		return null;
	}
	const plain = slug.slice(0, -CODEX_WORKER_SUFFIX.length);
	return plain.length > 0 && getBundledModel("openai-codex", plain) ? plain : null;
}

interface ParsedCodexModelEntry {
	slug: string;
	cyberPrograms: string[] | undefined;
	name: string;
	contextWindow: number | null;
	maxContextWindow: number | null;
	reasoning: boolean | undefined;
	supportsPersistentThinking?: boolean;
	persistentTurnBudget: ModelSpec["persistentTurnBudget"];
	input: ("text" | "image" | "audio")[];
	preferWebsockets: boolean;
	useResponsesLite: boolean;
	priority: number;
	/** Advertised tier ids; `undefined` when the entry has no `service_tiers` array. */
	serviceTiers: string[] | undefined;
}

function parseCodexModelEntry(entry: unknown): ParsedCodexModelEntry | null {
	const parsedEntry = codexModelEntrySchema(entry);
	if (parsedEntry instanceof type.errors) {
		return null;
	}

	const payload: CodexModelEntry = parsedEntry;
	const slug = toNonEmptyString(payload.slug) ?? toNonEmptyString(payload.id);
	if (!slug) {
		return null;
	}

	const visibility = toNonEmptyString(payload.visibility)?.toLowerCase();
	if (visibility === "hide" || visibility === "hidden") {
		return null;
	}

	const programs = payload.available_access_programs;
	let cyberPrograms: string[] | undefined;
	if (programs !== null && typeof programs === "object" && "cyber" in programs && Array.isArray(programs.cyber)) {
		cyberPrograms = [];
		for (const program of programs.cyber) {
			const name = toNonEmptyString(program);
			if (name) cyberPrograms.push(name);
		}
	}

	// codex-rs `ModelServiceTier { id, name, description }`; only the id reaches the wire.
	// An explicit empty array is kept: it means the model offers no optional tier.
	const serviceTiers = parseServiceTierIds(payload.service_tiers);

	return {
		slug,
		cyberPrograms,
		name: toNonEmptyString(payload.display_name) ?? slug,
		contextWindow: toPositiveInt(payload.context_window),
		maxContextWindow: toPositiveInt(payload.max_context_window),
		...parseReasoning(payload.default_reasoning_level, payload.supported_reasoning_levels),
		persistentTurnBudget: parsePersistentTurnBudget(payload.model_messages),
		input: normalizeInputModalities(payload.input_modalities),
		preferWebsockets: toBoolean(payload.prefer_websockets) === true,
		useResponsesLite: toBoolean(payload.use_responses_lite) === true,
		priority: toFiniteNumber(payload.priority) ?? Number.MAX_SAFE_INTEGER,
		serviceTiers,
	};
}

/**
 * Build a normalized Codex model spec. `slug` is the registered id (either the
 * advertised slug or a synthesized plain counterpart); `canonicalSlug` names
 * the model's bundled SKU (`slug` itself for plain/unknown rows, the plain
 * counterpart for a safe `-wm` row) and owns the base-model metadata derivation
 * so both listings of a model report the same context window and pricing.
 * The display name comes from `referenceNames[slug]` when OpenAI ships that
 * id, else from Codex's `display_name`.
 */
function buildNormalizedCodexModel(
	parsed: ParsedCodexModelEntry,
	slug: string,
	canonicalSlug: string,
	baseUrl: string,
	accountId: string | undefined,
	referenceNames: ReadonlyMap<string, string>,
): NormalizedCodexModel {
	// Codex discovery historically omitted `context_window` for GPT-5.6-family
	// SKUs (#5705); luna/sol/terra additionally floor the reported value because
	// the registry still declares the pre-1M 272000 window. Keyed on the
	// canonical slug so a safe `gpt-5.6-luna-wm` row gets the same floor as its
	// plain listing.
	const identity = classifyModel("openai-codex", canonicalSlug, { lenient: true });
	const revision = identity.revision === undefined ? undefined : parseRevision(identity.revision);
	const gpt56 = parseRevision("5.6");
	const fallbackContextWindow =
		identity.class === "openai" &&
		revision !== undefined &&
		gpt56 !== undefined &&
		compareRevision(revision, gpt56) === 0
			? GPT_5_6_CONTEXT_WINDOW
			: DEFAULT_CONTEXT_WINDOW;
	const reportedContextWindow = parsed.contextWindow ?? fallbackContextWindow;
	const contextWindow = CODEX_GPT_5_6_1M_SLUGS.has(canonicalSlug)
		? Math.max(reportedContextWindow, GPT_5_6_1M_CONTEXT_WINDOW)
		: reportedContextWindow;
	const maxTokens = Math.min(DEFAULT_MAX_TOKENS, contextWindow);
	return {
		priority: parsed.priority,
		model: {
			id: slug,
			name: referenceNames.get(slug) ?? parsed.name,
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl,
			...(accountId && accountId.trim().length > 0
				? {
						accountAccess: {
							[accountId]: {
								...(parsed.cyberPrograms !== undefined ? { cyberPrograms: parsed.cyberPrograms } : {}),
								...(parsed.serviceTiers !== undefined ? { serviceTiers: parsed.serviceTiers } : {}),
							},
						},
					}
				: {}),
			reasoning: parsed.reasoning ?? getBundledModel("openai-codex", canonicalSlug)?.reasoning ?? false,
			...(parsed.supportsPersistentThinking !== undefined && {
				supportsPersistentThinking: parsed.supportsPersistentThinking,
			}),
			...(parsed.persistentTurnBudget && { persistentTurnBudget: parsed.persistentTurnBudget }),
			input: parsed.input,
			// Codex discovery omits pricing; documented subscription credit-equivalent
			// rates are rule-owned (`providers/openai-codex.kdl`) and applied at build time.
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			remoteCompaction: CODEX_REMOTE_COMPACTION,
			contextWindow,
			...(parsed.maxContextWindow !== null ? { maxContextWindow: parsed.maxContextWindow } : {}),
			maxTokens,
			...(parsed.preferWebsockets ? { preferWebsockets: true } : {}),
			...(parsed.useResponsesLite ? { useResponsesLite: true } : {}),
			...(parsed.serviceTiers !== undefined ? { serviceTiers: parsed.serviceTiers } : {}),
			...(parsed.priority !== Number.MAX_SAFE_INTEGER ? { priority: parsed.priority } : {}),
		},
	};
}

function parseReasoning(
	defaultReasoningLevel: unknown,
	supportedReasoningLevels: unknown,
): Pick<ParsedCodexModelEntry, "reasoning" | "supportsPersistentThinking"> {
	const defaultLevel = toNonEmptyString(defaultReasoningLevel)?.toLowerCase();
	if (!Array.isArray(supportedReasoningLevels)) {
		return { reasoning: defaultLevel === undefined ? undefined : defaultLevel !== "none" };
	}

	let reasoning = !!defaultLevel && defaultLevel !== "none";
	for (const level of supportedReasoningLevels) {
		const effort = toNonEmptyString(isRecord(level) ? level.effort : level)?.toLowerCase();
		if (effort === Effort.Persistent) return { reasoning: true, supportsPersistentThinking: true };
		if (effort && effort !== "none") reasoning = true;
	}

	return { reasoning, supportsPersistentThinking: false };
}

function isPositiveU32(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0xffff_ffff;
}

/** Only numeric timing metadata is portable; model_messages also contains upstream prompt text. */
function parsePersistentTurnBudget(messages: unknown): ModelSpec["persistentTurnBudget"] {
	if (!isRecord(messages) || !isRecord(messages.persistent_turn_budget)) return undefined;
	const { budget_seconds: budgetSeconds, refresh_interval_seconds: refresh } = messages.persistent_turn_budget;
	if (!isPositiveU32(budgetSeconds)) return undefined;
	return { budgetSeconds, ...(isPositiveU32(refresh) && { refreshIntervalSeconds: refresh }) };
}

function normalizeInputModalities(inputModalities: unknown): ("text" | "image" | "audio")[] {
	if (!Array.isArray(inputModalities)) {
		return ["text", "image"];
	}

	const set = new Set<"text" | "image" | "audio">();
	for (const modality of inputModalities) {
		const normalized = toNonEmptyString(modality)?.toLowerCase();
		if (normalized === "text" || normalized === "image" || normalized === "audio") {
			set.add(normalized);
		}
	}

	if (set.size === 0) {
		return ["text", "image"];
	}

	// `video` is never mapped: the Codex transport sends no inline video and rejects `video_read`, so
	// advertising it would let users pick a model whose video only ever arrives as a preview.
	const canonical: ("text" | "image" | "audio")[] = ["text", "image", "audio"];
	return canonical.filter(modality => set.has(modality));
}

function getResponseEtag(headers: Headers): string | undefined {
	const etag = headers.get("etag");
	if (!etag) {
		return undefined;
	}
	const trimmed = etag.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function toNonEmptyString(value: unknown): string | null {
	if (typeof value !== "string") {
		return null;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function toPositiveInt(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return null;
	}
	if (value <= 0) {
		return null;
	}
	return Math.trunc(value);
}

function toFiniteNumber(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return null;
	}
	return value;
}

function toBoolean(value: unknown): boolean | null {
	if (typeof value !== "boolean") {
		return null;
	}
	return value;
}
