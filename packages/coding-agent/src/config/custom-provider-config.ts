/**
 * Read/write helpers for custom providers saved in `models.yml`.
 *
 * `ModelsConfigFile` parses and caches the file for the model registry, but it has no writer.
 * This module edits only the `providers` mapping and re-emits changed entries through
 * `reconcileYamlConfig`, so the rest of the file (comments, key order, quoting, blank lines)
 * stays intact. A file that cannot be parsed or whose prospective contents would fail the
 * registry's own validation is never overwritten.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { OmpErrors } from "@oh-my-pi/omptype";
import { type FetchImpl, $envExact, getAgentDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { writeFileAtomicallySync } from "../utils/atomic-file";
import { dropInvalidModelsConfigEntries, normalizeModelsConfig } from "./models-config";
import type { ModelsConfig } from "./models-config-schema";
import { getModelsConfigSchema } from "./models-config-schema-bundle";
import { reconcileYamlConfig } from "./yaml-reconcile";

const DEFAULT_MODELS_CONFIG = "models.yml";
const DISCOVERY_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 5;

export type CustomProviderInput = "text" | "image";

export interface CustomProviderModel {
	id: string;
	name?: string;
	reasoning?: boolean;
	input?: CustomProviderInput[];
	contextWindow?: number;
	maxTokens?: number;
	cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
	[key: string]: unknown;
}

export interface CustomProviderEntry {
	baseUrl?: string;
	api?: string;
	apiKey?: string;
	auth?: string;
	models?: CustomProviderModel[];
	[key: string]: unknown;
}

export interface CustomProviderApiChoice {
	value: string;
	label: string;
}

/** Wire APIs offered by the `/custom-model` wizard, in the order they are shown. */
export const CUSTOM_PROVIDER_API_CHOICES: readonly CustomProviderApiChoice[] = [
	{
		value: "openai-completions",
		label: "OpenAI Chat Completions (OpenAI, OpenRouter, Ollama, vLLM, LM Studio, proxies)",
	},
	{ value: "openai-responses", label: "OpenAI Responses API" },
	{ value: "anthropic-messages", label: "Anthropic Messages API (Claude and compatible proxies)" },
	{ value: "google-generative-ai", label: "Google Generative AI (Gemini / AI Studio)" },
];

export interface DetectedProviderModel {
	id: string;
	contextWindow?: number;
	maxTokens?: number;
}

export interface DetectedProviderResult {
	/** Base URL the probe succeeded on, derived from the same route as `modelsUrl`. */
	baseUrl: string;
	modelsUrl: string;
	models: DetectedProviderModel[];
}

/** Scoped fetch seam for discovery; tests pass a local stub instead of replacing global fetch. */
export interface CustomProviderDiscoveryContext {
	fetch: FetchImpl;
}

// ---------------------------------------------------------------------------
// File access
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Path of the models config the registry reads: `models.yml` when present, else an existing
 * `models.yaml`, else the default `models.yml` path (the file is created on first save).
 */
export function resolveModelsConfigPath(agentDir: string = getAgentDir()): string {
	const yml = path.join(agentDir, DEFAULT_MODELS_CONFIG);
	const yaml = path.join(agentDir, "models.yaml");
	if (fs.existsSync(yml)) return yml;
	if (fs.existsSync(yaml)) return yaml;
	return yml;
}

interface CustomProviderDocument {
	path: string;
	source: string;
	data: Record<string, unknown>;
	providers: Record<string, CustomProviderEntry>;
}

function readCustomProviderDocument(configPath: string): CustomProviderDocument {
	let source = "";
	if (fs.existsSync(configPath)) source = fs.readFileSync(configPath, "utf8");
	let data: Record<string, unknown> = {};
	if (source.trim() !== "") {
		let parsed: unknown;
		try {
			parsed = YAML.parse(source);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			throw new Error(`Could not parse ${configPath}: ${reason}`);
		}
		if (parsed !== undefined && parsed !== null) {
			if (!isRecord(parsed)) throw new Error(`${configPath} is not a YAML mapping`);
			data = parsed;
		}
	}
	const providers: Record<string, CustomProviderEntry> = {};
	const rawProviders = data.providers;
	if (isRecord(rawProviders)) {
		for (const [id, entry] of Object.entries(rawProviders)) {
			if (isRecord(entry)) providers[id] = entry as CustomProviderEntry;
		}
	}
	return { path: configPath, source, data, providers };
}

/**
 * Validate the prospective `models.yml` with the same schema, normalization and validation
 * the registry uses. Refuse the write when anything would be dropped or rejected, so a
 * command never reports success on config that disables custom models.
 */
function validateModelsConfigTarget(target: Record<string, unknown>, configPath: string): void {
	const findings: string[] = [];
	let normalized: unknown;
	try {
		normalized = normalizeModelsConfig(target, message => findings.push(message));
	} catch (error) {
		throw new Error(`Refusing to write invalid ${configPath}: ${errorMessageOf(error)}`);
	}
	const checked = getModelsConfigSchema()(normalized);
	if (checked instanceof OmpErrors) {
		const first = checked[0];
		const detail = first ? `${first.path.join(".") || "root"}: ${first.problem}` : "schema validation failed";
		throw new Error(`Refusing to write invalid ${configPath}: ${detail}`);
	}
	if (!isRecord(checked)) throw new Error(`Refusing to write invalid ${configPath}: expected a mapping`);
	const probe = structuredClone(checked) as ModelsConfig;
	const dropped = dropInvalidModelsConfigEntries(probe);
	if (dropped.length > 0) throw new Error(`Refusing to write invalid ${configPath}: ${dropped[0]}`);
}

function errorMessageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function writeProviders(doc: CustomProviderDocument, providers: Record<string, CustomProviderEntry>): void {
	const target: Record<string, unknown> = { ...doc.data, providers };
	validateModelsConfigTarget(target, doc.path);
	const next = reconcileYamlConfig(doc.path, doc.source, target);
	fs.mkdirSync(path.dirname(doc.path), { recursive: true });
	writeFileAtomicallySync(doc.path, next, 0o600);
}

/** The `providers` mapping of `models.yml`. Throws when the file exists but cannot be parsed. */
export function listCustomProviders(
	configPath: string = resolveModelsConfigPath(),
): Record<string, CustomProviderEntry> {
	return readCustomProviderDocument(configPath).providers;
}

/** Add or replace one provider in `models.yml`, keeping every other provider and comment intact. */
export function saveCustomProvider(
	id: string,
	entry: CustomProviderEntry,
	configPath: string = resolveModelsConfigPath(),
): void {
	const doc = readCustomProviderDocument(configPath);
	writeProviders(doc, { ...doc.providers, [id]: entry });
}

/** Remove one provider from `models.yml`. Returns false when no provider has that id. */
export function removeCustomProvider(id: string, configPath: string = resolveModelsConfigPath()): boolean {
	const doc = readCustomProviderDocument(configPath);
	if (!(id in doc.providers)) return false;
	const next = { ...doc.providers };
	delete next[id];
	writeProviders(doc, next);
	return true;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Derive a kebab-case provider id from user input (`My Gateway` → `my-gateway`). */
export function slugifyProviderId(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

export function validateProviderId(id: string): string | null {
	if (!id) return "Provider id is required.";
	if (!/^[a-z0-9][a-z0-9._-]*$/.test(id)) {
		return "Provider id must start with a lowercase letter or digit and contain only lowercase letters, digits, dots, dashes, and underscores.";
	}
	return null;
}

export function validateBaseUrl(value: string): string | null {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return "Enter a valid URL, e.g. https://api.example.com/v1";
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return "Base URL must start with http:// or https://";
	return null;
}

/** Parse a token count such as `128k`, `1m`, or `200000`. Returns null when unreadable or non-positive. */
export function parseTokenCount(raw: string): number | null {
	const text = raw
		.trim()
		.toLowerCase()
		.replace(/[,_\s]/g, "");
	if (!text) return null;
	const match = text.match(/^(\d+(?:\.\d+)?)([km])?$/);
	if (!match) return null;
	const base = Number.parseFloat(match[1]!);
	const multiplier = match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1000 : 1;
	const count = Math.round(base * multiplier);
	return count > 0 ? count : null;
}

/** Compact token count for labels (`128000` → `128K`, `1000000` → `1M`). */
export function formatTokenCount(count: number): string {
	if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(count % 1_000_000 === 0 ? 0 : 1)}M`;
	if (count >= 1000) return `${Math.round(count / 1000)}K`;
	return String(count);
}

/**
 * Resolve a configured `apiKey` for the one-off discovery request using the same
 * environment-variable rule as `resolveConfigValue` (`$envExact(name) || name`).
 * `!command` helpers are never executed by the probe: only inference resolves them.
 */
export function resolveApiKeyForFetch(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	if (raw.startsWith("!")) return undefined;
	return $envExact(raw) || raw;
}

/** A model added by the wizard: catalog-agnostic with explicit limits, free by default. */
export function buildCustomProviderModel(
	id: string,
	options: { reasoning: boolean; imageInput: boolean; contextWindow: number; maxTokens: number },
): CustomProviderModel {
	return {
		id,
		name: id,
		reasoning: options.reasoning,
		input: options.imageInput ? ["text", "image"] : ["text"],
		contextWindow: options.contextWindow,
		maxTokens: options.maxTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

/**
 * Build the `providers.<id>` entry written to `models.yml`. A keyed provider gets an explicit
 * `auth: apiKey` so keyed Anthropic endpoints are not mistaken for OAuth by inference; a
 * keyless provider gets `auth: none` so it stays valid for local servers.
 */
export function buildCustomProviderEntry(input: {
	baseUrl: string;
	api: string;
	apiKey?: string;
	models: CustomProviderModel[];
}): CustomProviderEntry {
	const entry: CustomProviderEntry = {
		baseUrl: input.baseUrl,
		api: input.api,
		auth: input.apiKey ? "apiKey" : "none",
		models: input.models,
	};
	if (input.apiKey) entry.apiKey = input.apiKey;
	return entry;
}

// ---------------------------------------------------------------------------
// Model discovery probe
// ---------------------------------------------------------------------------

const CONTEXT_KEYS = [
	"context_length",
	"context_window",
	"max_context_window",
	"max_context_length",
	"max_model_len",
	"contextWindow",
	"contextSize",
	"inputTokenLimit",
] as const;
const MAX_OUTPUT_KEYS = [
	"max_output_tokens",
	"max_completion_tokens",
	"maxTokens",
	"max_tokens",
	"maxOutputTokens",
	"outputTokenLimit",
] as const;

function pickPositiveNumber(obj: unknown, keys: readonly string[]): number | undefined {
	if (!isRecord(obj)) return undefined;
	for (const key of keys) {
		const value = obj[key];
		if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
		if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10);
	}
	return undefined;
}

function readModelLimits(item: unknown): { contextWindow?: number; maxTokens?: number } {
	if (!isRecord(item)) return {};
	const nested = item.top_provider;
	const limits = item.limits;
	return {
		contextWindow:
			pickPositiveNumber(item, CONTEXT_KEYS) ??
			pickPositiveNumber(nested, CONTEXT_KEYS) ??
			pickPositiveNumber(limits, CONTEXT_KEYS),
		maxTokens:
			pickPositiveNumber(item, MAX_OUTPUT_KEYS) ??
			pickPositiveNumber(nested, MAX_OUTPUT_KEYS) ??
			pickPositiveNumber(limits, MAX_OUTPUT_KEYS),
	};
}

function parseModelList(payload: unknown): DetectedProviderModel[] | null {
	if (!isRecord(payload)) return null;
	const raw = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.models) ? payload.models : null;
	if (!raw) return null;
	const seen = new Set<string>();
	const models: DetectedProviderModel[] = [];
	for (const item of raw) {
		let id = "";
		if (typeof item === "string") id = item.trim();
		else if (isRecord(item)) {
			const name = item.id ?? item.name ?? item.model;
			if (typeof name === "string") id = name.trim().replace(/^models\//, "");
		}
		if (!id || seen.has(id)) continue;
		seen.add(id);
		models.push({ id, ...readModelLimits(item) });
	}
	return models.length > 0 ? models : null;
}

interface DiscoveryRoute {
	/** Saved inference base URL; matches the route that answered the probe. */
	baseUrl: string;
	modelsUrl: string;
}

/**
 * Candidate `{baseUrl, modelsUrl}` pairs for one endpoint. OpenAI-style inference appends
 * `/chat/completions` or `/responses` to `baseUrl`, so a successful `/v1/models` probe on an
 * unversioned input promotes the saved base to `/v1`. Anthropic appends `/v1/messages` itself,
 * so its saved base stays unversioned.
 */
function discoveryRoutes(baseUrl: string, api: string, apiKey?: string): DiscoveryRoute[] {
	const trimmed = baseUrl.trim().replace(/\/+$/, "");
	if (api === "google-generative-ai") {
		return [
			{
				baseUrl: trimmed,
				modelsUrl: `${trimmed}/models${apiKey ? `?key=${encodeURIComponent(apiKey)}` : ""}`,
			},
		];
	}
	if (api === "anthropic-messages") {
		return [
			{ baseUrl: trimmed, modelsUrl: `${trimmed}/v1/models` },
			{ baseUrl: trimmed, modelsUrl: `${trimmed}/models` },
		];
	}
	if (/\/v\d+$/.test(trimmed)) return [{ baseUrl: trimmed, modelsUrl: `${trimmed}/models` }];
	return [
		{ baseUrl: `${trimmed}/v1`, modelsUrl: `${trimmed}/v1/models` },
		{ baseUrl: trimmed, modelsUrl: `${trimmed}/models` },
	];
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Perform a credential-bearing probe without letting Bun silently forward headers to a
 * different origin on redirect. Only same-origin redirects are followed (up to MAX_REDIRECTS);
 * a cross-origin redirect stops the route so the credential never leaves the entered origin.
 */
async function probeRoute(
	fetchImpl: FetchImpl,
	route: DiscoveryRoute,
	headers: Record<string, string>,
): Promise<DetectedProviderModel[] | null> {
	const origin = new URL(route.baseUrl).origin;
	let url = route.modelsUrl;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const response = await fetchImpl(url, {
			headers,
			redirect: "manual",
			signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
		});
		if (REDIRECT_STATUSES.has(response.status)) {
			const location = response.headers.get("location");
			if (!location) return null;
			let target: URL;
			try {
				target = new URL(location, url);
			} catch {
				return null;
			}
			if (target.origin !== origin) return null;
			url = target.toString();
			continue;
		}
		if (!response.ok) return null;
		return parseModelList(await response.json());
	}
	return null;
}

/**
 * Ask the endpoint for its model list. Returns the route that answered plus its models, or
 * null when every candidate fails, so the wizard can fall back to manual model ids.
 */
export async function detectProviderModels(
	baseUrl: string,
	api: string,
	rawApiKey?: string,
	options?: CustomProviderDiscoveryContext,
): Promise<DetectedProviderResult | null> {
	const fetchImpl = options?.fetch ?? fetch;
	const apiKey = resolveApiKeyForFetch(rawApiKey);
	const headers: Record<string, string> = {};
	if (api === "anthropic-messages") {
		if (apiKey) headers["x-api-key"] = apiKey;
		headers["anthropic-version"] = "2023-06-01";
	} else if (apiKey && api !== "google-generative-ai") {
		headers.Authorization = `Bearer ${apiKey}`;
	}
	for (const route of discoveryRoutes(baseUrl, api, apiKey)) {
		try {
			const models = await probeRoute(fetchImpl, route, headers);
			if (models) return { baseUrl: route.baseUrl, modelsUrl: route.modelsUrl, models };
		} catch {
			// try the next candidate route
		}
	}
	return null;
}
