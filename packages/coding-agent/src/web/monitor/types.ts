import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { asRecord } from "@oh-my-pi/pi-utils";

export const MONITOR_PROVIDERS = ["parallel", "firecrawl", "exa"] as const;
export type MonitorProvider = (typeof MONITOR_PROVIDERS)[number];

/** Parsed check interval, validated to 1 hour through 30 days. */
export interface MonitorFrequency {
	/** Normalized `<n>h|d|w` string as the user wrote it (e.g. "6h", "1d", "2w"). */
	text: string;
	hours: number;
}

export interface MonitorCreateSpec {
	/** Natural-language query to watch the web for. */
	query?: string;
	/** Known pages to diff on each check (Firecrawl only). */
	urls?: string[];
	/** What counts as a meaningful change (Firecrawl judge). */
	goal?: string;
	name?: string;
	frequency: MonitorFrequency;
	/** Optional push target; results stay pollable through `events` either way. */
	webhookUrl?: string;
}

export interface MonitorSummary {
	provider: MonitorProvider;
	id: string;
	status: string;
	/** What the monitor watches: query, or the URLs it diffs. */
	target: string;
	name?: string;
	/** Provider schedule as reported (interval string or cron). */
	schedule?: string;
	createdAt?: string;
	lastRunAt?: string;
	nextRunAt?: string;
}

export interface MonitorLink {
	url: string;
	title?: string;
	/** Short per-link note: page status, judge reason, or publish date. */
	note?: string;
}

export interface MonitorEvent {
	id: string;
	date?: string;
	status?: string;
	text?: string;
	links: MonitorLink[];
}

export interface MonitorPage<T> {
	items: T[];
	/** Opaque token for the next page; pass back as `cursor`. */
	nextCursor?: string;
}

export interface MonitorPageOptions {
	limit: number;
	cursor?: string;
}

export interface MonitorRequestContext {
	apiKey: string;
	fetch: FetchImpl;
	signal?: AbortSignal;
}

export interface MonitorBackend {
	readonly provider: MonitorProvider;
	create(spec: MonitorCreateSpec, ctx: MonitorRequestContext): Promise<MonitorSummary>;
	list(ctx: MonitorRequestContext, page: MonitorPageOptions): Promise<MonitorPage<MonitorSummary>>;
	events(id: string, ctx: MonitorRequestContext, page: MonitorPageOptions): Promise<MonitorPage<MonitorEvent>>;
	/** Stops the monitor for good so it no longer bills; rejects unless the response confirms it. */
	delete(id: string, ctx: MonitorRequestContext): Promise<void>;
}

export class MonitorApiError extends Error {
	constructor(
		readonly provider: MonitorProvider,
		message: string,
		readonly statusCode?: number,
	) {
		super(message);
		this.name = "MonitorApiError";
	}
}

const REQUEST_TIMEOUT_MS = 30_000;

/** Error text from the shapes the three vendors use: `{error}`, `{error: {message}}`, `{message}`, `{detail}`. */
function errorDetail(payload: unknown): string | undefined {
	const root = asRecord(payload);
	if (!root) return undefined;
	for (const key of ["error", "message", "detail"]) {
		const value = root[key];
		if (typeof value === "string" && value.trim()) return value.trim();
		const nested = asRecord(value);
		const message = nested?.message ?? nested?.detail;
		if (typeof message === "string" && message.trim()) return message.trim();
	}
	return undefined;
}

/** Sends one JSON request and returns the parsed body; a non-2xx status or a body that is not JSON throws {@link MonitorApiError}. */
export async function monitorRequest(
	provider: MonitorProvider,
	ctx: MonitorRequestContext,
	method: "GET" | "POST" | "DELETE",
	url: string,
	headers: Record<string, string>,
	body?: unknown,
): Promise<unknown> {
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const response = await ctx.fetch(url, {
		method,
		headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout,
	});
	const text = await response.text();
	let payload: unknown;
	try {
		payload = JSON.parse(text);
	} catch (err) {
		// None of the monitor endpoints documents an empty or non-JSON success.
		if (response.ok) {
			const detail = err instanceof Error ? err.message : String(err);
			throw new MonitorApiError(
				provider,
				`${provider} monitor API returned invalid JSON (${response.status}): ${detail}`,
				response.status,
			);
		}
	}
	if (!response.ok) {
		const detail = errorDetail(payload) ?? (text.trim().slice(0, 500) || response.statusText);
		throw new MonitorApiError(
			provider,
			`${provider} monitor API error (${response.status}): ${detail}`,
			response.status,
		);
	}
	return payload;
}

/** The records under `key` of a list response. A response without that array is an error, not an empty list. */
export function listRecords(provider: MonitorProvider, payload: unknown, key: string): Record<string, unknown>[] {
	const value = asRecord(payload)?.[key];
	if (!Array.isArray(value)) {
		const detail = errorDetail(payload) ?? `response has no \`${key}\` list`;
		throw new MonitorApiError(provider, `${provider} monitor API error: ${detail}`);
	}
	return records(value);
}

/** Error for a delete whose response does not confirm it. */
export function unconfirmedDelete(provider: MonitorProvider, id: string, payload: unknown): MonitorApiError {
	const detail = errorDetail(payload);
	return new MonitorApiError(
		provider,
		`${provider} did not confirm deleting monitor ${id}; it may still run and bill${detail ? `: ${detail}` : "."}`,
	);
}

export function str(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

export function records(value: unknown): Record<string, unknown>[] {
	if (!Array.isArray(value)) return [];
	const out: Record<string, unknown>[] = [];
	for (const item of value) {
		const record = asRecord(item);
		if (record) out.push(record);
	}
	return out;
}

/** Plain text for a provider output that may be a string or structured JSON. */
export function contentText(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "string") return value.trim() || undefined;
	return JSON.stringify(value);
}
