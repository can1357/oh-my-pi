/**
 * Minimal fetch-based client for the Cognee 1.6.x REST API.
 */

import { truncate, tryParseJson, USER_AGENT } from "@oh-my-pi/pi-utils";
import { isTimeoutError, withTimeoutSignal } from "../utils/fetch-timeout";
import type { CogneeConfig, CogneeSearchType } from "./config";

/** Cap on server-supplied error text copied into `CogneeError.message`. */
const MAX_ERROR_DETAIL_CHARS = 2000;

export class CogneeError extends Error {
	readonly statusCode?: number;
	readonly details?: unknown;

	constructor(message: string, statusCode?: number, details?: unknown) {
		super(message);
		this.name = "CogneeError";
		this.statusCode = statusCode;
		this.details = details;
	}
}

export interface CogneeRequestOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface CogneeRecallRequest {
	query: string;
	dataset: string;
	searchType?: CogneeSearchType;
	topK: number;
	onlyContext: boolean;
}

export interface CogneeRecallItem {
	source: string;
	text: string;
	datasetName?: string;
	score?: number;
}

export interface CogneeRememberFile {
	name: string;
	text: string;
}

export interface CogneeRememberRequest {
	datasetName: string;
	files: readonly CogneeRememberFile[];
}

export interface CogneeRememberResult {
	status: string;
	datasetId?: string;
	pipelineRunId?: string;
}

export interface CogneeQaEntry {
	type: "qa";
	question: string;
	answer: string;
	context: string;
	time?: string;
	prompt_time?: string;
}

export interface CogneeEntryRequest {
	datasetName: string;
	sessionId: string;
	entry: CogneeQaEntry;
}

export interface CogneeImproveRequest {
	datasetName: string;
	sessionIds?: readonly string[];
}

export interface CogneeDataset {
	id: string;
	name: string;
}

export interface CogneeHealth {
	status: string;
	health?: string;
	version?: string;
}

export interface CogneeApiOptions {
	baseUrl: string;
	apiKey?: string;
	requestTimeoutMs: number;
}

export interface CogneeClientApi {
	health(options?: CogneeRequestOptions): Promise<CogneeHealth>;
	listDatasets(options?: CogneeRequestOptions): Promise<CogneeDataset[]>;
	ensureDataset(name: string, options?: CogneeRequestOptions): Promise<CogneeDataset>;
	recall(request: CogneeRecallRequest, options?: CogneeRequestOptions): Promise<CogneeRecallItem[]>;
	remember(request: CogneeRememberRequest, options?: CogneeRequestOptions): Promise<CogneeRememberResult>;
	rememberEntry(request: CogneeEntryRequest, options?: CogneeRequestOptions): Promise<void>;
	improve(request: CogneeImproveRequest, options?: CogneeRequestOptions): Promise<void>;
	datasetMemoryStatus(
		ids: readonly string[],
		options?: CogneeRequestOptions,
	): Promise<Record<string, Record<string, unknown>>>;
}

const MAX_REDIRECTS = 5;

interface InternalRequestOptions extends CogneeRequestOptions {
	jsonBody?: unknown;
	buildFormData?: () => FormData;
	allow404?: boolean;
}

interface WireHealth {
	status?: unknown;
	health?: unknown;
	version?: unknown;
}

interface WireDataset {
	id?: unknown;
	name?: unknown;
}

interface WireRecallItem {
	source?: unknown;
	text?: unknown;
	dataset_name?: unknown;
	datasetName?: unknown;
	score?: unknown;
}

interface WireRememberResult {
	status?: unknown;
	dataset_id?: unknown;
	pipeline_run_id?: unknown;
}

interface WireErrorBody {
	detail?: unknown;
	error?: unknown;
	message?: unknown;
}

function extractErrorDetail(parsed: unknown, rawText: string, status: number): string {
	let raw: string | undefined;
	if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
		const body = parsed as WireErrorBody;
		if (body.detail !== undefined && body.detail !== null) {
			raw = typeof body.detail === "string" ? body.detail : JSON.stringify(body.detail);
		} else if (body.error !== undefined && body.error !== null) {
			if (typeof body.error === "string") {
				raw = body.error;
			} else if (
				typeof body.error === "object" &&
				!Array.isArray(body.error) &&
				"message" in body.error &&
				typeof body.error.message === "string"
			) {
				raw = body.error.message;
			} else {
				raw = JSON.stringify(body.error);
			}
		} else if (typeof body.message === "string") {
			raw = body.message;
		}
	}
	const fallback = raw && raw.length > 0 ? raw : rawText || `HTTP ${status}`;
	return truncate(fallback, MAX_ERROR_DETAIL_CHARS);
}

export class CogneeApi implements CogneeClientApi {
	#baseUrl: string;
	#apiKey: string | undefined;
	#requestTimeoutMs: number;

	constructor(options: CogneeApiOptions) {
		this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
		this.#apiKey = options.apiKey;
		this.#requestTimeoutMs = options.requestTimeoutMs;
	}

	async health(options?: CogneeRequestOptions): Promise<CogneeHealth> {
		const raw = await this.#request<WireHealth | null>("GET", "/health", "health", options);
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { status: "unknown" };
		const result: CogneeHealth = {
			status: typeof raw.status === "string" ? raw.status : "unknown",
		};
		if (typeof raw.health === "string") result.health = raw.health;
		if (typeof raw.version === "string") result.version = raw.version;
		return result;
	}

	async listDatasets(options?: CogneeRequestOptions): Promise<CogneeDataset[]> {
		const raw = await this.#request<WireDataset[] | unknown>("GET", "/api/v1/datasets", "listDatasets", options);
		if (!Array.isArray(raw)) return [];
		const datasets: CogneeDataset[] = [];
		for (const item of raw) {
			if (!item || typeof item !== "object" || Array.isArray(item)) continue;
			const wire = item as WireDataset;
			if (typeof wire.id !== "string" || typeof wire.name !== "string") continue;
			datasets.push({ id: wire.id, name: wire.name });
		}
		return datasets;
	}

	async ensureDataset(name: string, options?: CogneeRequestOptions): Promise<CogneeDataset> {
		const raw = await this.#request<WireDataset | null>("POST", "/api/v1/datasets", "ensureDataset", {
			...options,
			jsonBody: { name },
		});
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { id: "", name };
		return {
			id: typeof raw.id === "string" ? raw.id : "",
			name: typeof raw.name === "string" ? raw.name : name,
		};
	}

	async recall(request: CogneeRecallRequest, options?: CogneeRequestOptions): Promise<CogneeRecallItem[]> {
		const body: Record<string, unknown> = {
			query: request.query,
			datasets: [request.dataset],
			top_k: request.topK,
			only_context: request.onlyContext,
			scope: ["graph"],
		};
		if (request.searchType !== undefined) {
			body.search_type = request.searchType;
		}
		const raw = await this.#request<WireRecallItem[] | null>("POST", "/api/v1/recall", "recall", {
			...options,
			jsonBody: body,
			allow404: true,
		});
		if (!Array.isArray(raw)) return [];
		const items: CogneeRecallItem[] = [];
		for (const entry of raw) {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
			if (typeof entry.text !== "string") continue;
			const item: CogneeRecallItem = {
				source: typeof entry.source === "string" && entry.source.length > 0 ? entry.source : "graph",
				text: entry.text,
			};
			const datasetName =
				typeof entry.dataset_name === "string"
					? entry.dataset_name
					: typeof entry.datasetName === "string"
						? entry.datasetName
						: undefined;
			if (datasetName !== undefined) item.datasetName = datasetName;
			if (typeof entry.score === "number" && Number.isFinite(entry.score)) item.score = entry.score;
			items.push(item);
		}
		return items;
	}

	async remember(request: CogneeRememberRequest, options?: CogneeRequestOptions): Promise<CogneeRememberResult> {
		const buildFormData = () => {
			const form = new FormData();
			for (const file of request.files) {
				form.append("data", new Blob([file.text], { type: "text/plain" }), file.name);
			}
			form.append("datasetName", request.datasetName);
			form.append("run_in_background", "true");
			return form;
		};

		const raw = await this.#request<WireRememberResult | null>("POST", "/api/v1/remember", "remember", {
			...options,
			buildFormData,
		});
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { status: "ok" };
		const result: CogneeRememberResult = {
			status: typeof raw.status === "string" ? raw.status : "ok",
		};
		if (typeof raw.dataset_id === "string") result.datasetId = raw.dataset_id;
		if (typeof raw.pipeline_run_id === "string") result.pipelineRunId = raw.pipeline_run_id;
		return result;
	}

	async rememberEntry(request: CogneeEntryRequest, options?: CogneeRequestOptions): Promise<void> {
		await this.#request<unknown>("POST", "/api/v1/remember/entry", "rememberEntry", {
			...options,
			jsonBody: {
				entry: request.entry,
				dataset_name: request.datasetName,
				session_id: request.sessionId,
			},
		});
	}

	async improve(request: CogneeImproveRequest, options?: CogneeRequestOptions): Promise<void> {
		const body: Record<string, unknown> = {
			dataset_name: request.datasetName,
			run_in_background: true,
		};
		if (request.sessionIds !== undefined) {
			body.session_ids = [...request.sessionIds];
		}
		await this.#request<unknown>("POST", "/api/v1/improve", "improve", {
			...options,
			jsonBody: body,
		});
	}

	async datasetMemoryStatus(
		ids: readonly string[],
		options?: CogneeRequestOptions,
	): Promise<Record<string, Record<string, unknown>>> {
		if (ids.length === 0) return {};
		const params = new URLSearchParams();
		for (const id of ids) {
			params.append("dataset", id);
		}
		const raw = await this.#request<Record<string, unknown> | null>(
			"GET",
			`/api/v1/datasets/status/memory?${params.toString()}`,
			"datasetMemoryStatus",
			options,
		);
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
		const result: Record<string, Record<string, unknown>> = {};
		for (const [key, value] of Object.entries(raw)) {
			if (value && typeof value === "object" && !Array.isArray(value)) {
				result[key] = value as Record<string, unknown>;
			}
		}
		return result;
	}

	async #request<T>(method: string, path: string, operation: string, opts?: InternalRequestOptions): Promise<T> {
		const timeoutMs = opts?.timeoutMs ?? this.#requestTimeoutMs;
		const signal = withTimeoutSignal(timeoutMs, opts?.signal);
		let currentUrl: URL;
		let configuredOrigin: string;
		try {
			currentUrl = new URL(`${this.#baseUrl}${path}`);
			configuredOrigin = new URL(this.#baseUrl).origin;
		} catch (err) {
			throw new CogneeError(
				`Cognee ${operation} request failed: invalid server URL (${this.#baseUrl})`,
				undefined,
				err,
			);
		}

		let currentMethod = method;
		let sendBody = opts?.jsonBody !== undefined || opts?.buildFormData !== undefined;
		let response: Response;

		for (let hops = 0; ; hops++) {
			const headers: Record<string, string> = {
				"User-Agent": USER_AGENT,
			};
			if (this.#apiKey) {
				headers["X-Api-Key"] = this.#apiKey;
			}

			const init: RequestInit = {
				method: currentMethod,
				headers,
				signal,
				redirect: "manual",
			};
			if (sendBody) {
				if (opts?.jsonBody !== undefined) {
					headers["Content-Type"] = "application/json";
					init.body = JSON.stringify(opts.jsonBody);
				} else if (opts?.buildFormData !== undefined) {
					init.body = opts.buildFormData();
				}
			}

			try {
				response = await fetch(currentUrl.toString(), init);
			} catch (err) {
				const message = isTimeoutError(err)
					? `Cognee ${operation} request timed out after ${Math.round(timeoutMs / 1000)}s`
					: `Cognee ${operation} request failed: ${err instanceof Error ? err.message : String(err)} (server ${this.#baseUrl})`;
				throw new CogneeError(message, undefined, err);
			}

			if (response.status >= 300 && response.status < 400) {
				await response.body?.cancel();
				const location = response.headers.get("location");
				if (!location) {
					throw new CogneeError(
						`Cognee ${operation} received redirect (${response.status}) without a Location header`,
						response.status,
					);
				}
				let nextUrl: URL;
				try {
					nextUrl = new URL(location, currentUrl);
				} catch (err) {
					throw new CogneeError(
						`Cognee ${operation} received invalid redirect Location (${location})`,
						response.status,
						err,
					);
				}
				if (nextUrl.origin !== configuredOrigin) {
					throw new CogneeError(
						`Cognee ${operation} refused cross-origin redirect from ${configuredOrigin} to ${nextUrl.origin}`,
						response.status,
					);
				}
				if (hops >= MAX_REDIRECTS) {
					throw new CogneeError(`Cognee ${operation} exceeded redirect limit (${MAX_REDIRECTS})`, response.status);
				}
				if (
					(response.status === 301 || response.status === 302 || response.status === 303) &&
					currentMethod !== "GET" &&
					currentMethod !== "HEAD"
				) {
					currentMethod = "GET";
					sendBody = false;
				}
				currentUrl = nextUrl;
				continue;
			}

			break;
		}

		if (opts?.allow404 && response.status === 404) {
			return null as T;
		}

		const text = await response.text();
		const parsed = text ? tryParseJson(text) : null;

		if (!response.ok) {
			const detail = extractErrorDetail(parsed, text, response.status);
			let message = `Cognee ${operation} failed (${response.status}): ${detail}`;
			if (response.status === 401 || response.status === 403) {
				message +=
					" Check cognee.apiKey (COGNEE_API_KEY) and verify that the key has permission to access the configured dataset and tenant.";
			}
			throw new CogneeError(message, response.status, parsed ?? text);
		}

		return (parsed ?? {}) as T;
	}
}

export function createCogneeClient(config: CogneeConfig): CogneeApi {
	return new CogneeApi({
		baseUrl: config.apiUrl,
		apiKey: config.apiKey,
		requestTimeoutMs: config.requestTimeoutMs,
	});
}
