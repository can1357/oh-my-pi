import * as fs from "node:fs/promises";
import * as path from "node:path";
import { errorMessage, getAgentDir, isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { ToolError } from "../../tool-errors";

/** Cloud browser vendors `browser.provider` can name. */
export const CLOUD_BROWSER_PROVIDERS = ["steel", "browserbase", "kernel", "browser-use"] as const;

export type CloudBrowserProviderId = (typeof CLOUD_BROWSER_PROVIDERS)[number];

export type CloudFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Vendor profile or context ids omp created, by `<provider>:<browser.cloud.profile>`, most recently used first. An id
 * exists only for the vendor account that created it, so a profile used with several accounts has one id for each.
 */
export interface CloudProfileStore {
	get(key: string): Promise<readonly string[]>;
	/** Records `id` for `key` as the most recently used, keeping the others. */
	add(key: string, id: string): Promise<void>;
}

/** What a vendor needs to create one session. */
export interface CloudSessionRequest {
	apiKey: string;
	/** API base URL without a trailing slash. */
	baseUrl: string;
	/** `browser.cloud.profile`: the saved login state to start from and save back to. */
	profile?: string;
	profiles: CloudProfileStore;
	fetch: CloudFetch;
	env: Record<string, string | undefined>;
}

/** A vendor session omp created and must release: until then the vendor bills it. */
export interface CreatedCloudSession {
	id: string;
	/** CDP endpoint: a browser websocket, or an HTTP discovery endpoint. */
	cdpUrl: string;
	/** The vendor's live view, where a person can watch the session and take over (sign-in, 2FA, a captcha). */
	liveViewUrl?: string;
	release(): Promise<void>;
}

export interface CloudBrowserProvider {
	id: CloudBrowserProviderId;
	label: string;
	apiKeyEnv: string;
	/** Overrides the API base URL, as the vendor's SDK does (a self-hosted Steel, for example). */
	baseUrlEnv: string;
	defaultBaseUrl: string;
	create(request: CloudSessionRequest): Promise<CreatedCloudSession>;
}

/** A vendor API call that answered with an error status. */
export class CloudApiError extends ToolError {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
		this.name = "CloudApiError";
	}
}

const REQUEST_TIMEOUT_MS = 30_000;

/** The vendor's own error text from an error body: `message`, `error.message`, `error` or `detail`, else the raw text. */
function errorDetail(text: string): string {
	let detail = text;
	try {
		const body: unknown = JSON.parse(text);
		if (isRecord(body)) {
			const nested = isRecord(body.error) ? body.error.message : body.error;
			const picked = [body.message, nested, body.detail].find(value => typeof value === "string" && value);
			if (typeof picked === "string") detail = picked;
		}
	} catch {}
	detail = detail.trim().replace(/\s+/g, " ");
	return detail.length > 300 ? `${detail.slice(0, 300)}…` : detail;
}

/**
 * Call a vendor REST endpoint and return its JSON body (undefined when it has none). The API key never appears in an
 * error: a vendor that echoes it back has it replaced.
 */
export async function cloudRequest(
	request: CloudSessionRequest,
	label: string,
	method: string,
	route: string,
	opts: { headers: Record<string, string>; body?: unknown; timeoutMs?: number },
): Promise<unknown> {
	const headers: Record<string, string> = { accept: "application/json", ...opts.headers };
	if (opts.body !== undefined) headers["content-type"] = "application/json";
	const scrub = (text: string) => text.replaceAll(request.apiKey, "[redacted]");
	let response: Response;
	try {
		response = await request.fetch(`${request.baseUrl}${route}`, {
			method,
			headers,
			body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
			signal: AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS),
		});
	} catch (err) {
		throw new ToolError(`${label} API ${method} ${route} failed: ${scrub(errorMessage(err))}`);
	}
	const text = await response.text();
	if (!response.ok) {
		const detail = scrub(errorDetail(text)) || response.statusText;
		throw new CloudApiError(
			`${label} API ${method} ${route} failed with HTTP ${response.status}: ${detail}`,
			response.status,
		);
	}
	if (!text.trim()) return undefined;
	try {
		return JSON.parse(text) as unknown;
	} catch {
		throw new ToolError(`${label} API ${method} ${route} answered with something other than JSON`);
	}
}

/** `body[field]` as a non-empty string, else a ToolError naming what the vendor left out. */
export function requireString(body: unknown, field: string, label: string, what = "session"): string {
	const value = isRecord(body) ? body[field] : undefined;
	if (typeof value === "string" && value) return value;
	throw new ToolError(`${label} created a ${what} but returned no ${field}`);
}

export function optionalString(body: unknown, field: string): string | undefined {
	const value = isRecord(body) ? body[field] : undefined;
	return typeof value === "string" && value ? value : undefined;
}

/**
 * Finish setting up a created session; any failure releases it first, since the vendor bills it until then.
 */
export async function releaseOnFailure<T>(
	label: string,
	release: () => Promise<void>,
	finish: () => Promise<T>,
): Promise<T> {
	try {
		return await finish();
	} catch (err) {
		await release().catch(releaseErr => {
			logger.warn(`Failed to release a ${label} session after a failed setup`, { error: errorMessage(releaseErr) });
		});
		throw err;
	}
}

export function profileKey(provider: CloudBrowserProviderId, profile: string): string {
	return `${provider}:${profile}`;
}

/**
 * The first id omp recorded for `key` that the current API key reaches. Ids another account created answer 404, as
 * do ones deleted in the vendor's dashboard or expired (Steel drops a profile unused for 30 days); none reachable
 * reads as none, so the caller creates a new one and records it beside them instead of failing every later open. A
 * 404 cannot tell another account's id from a dead one, so none is dropped: switching back to an earlier account's
 * key, or rotating it, finds that account's id again.
 */
export async function liveStoredId(
	request: CloudSessionRequest,
	label: string,
	key: string,
	route: (id: string) => string,
	headers: Record<string, string>,
): Promise<string | undefined> {
	const ids = await request.profiles.get(key);
	for (const [index, id] of ids.entries()) {
		const live = await cloudRequest(request, label, "GET", route(encodeURIComponent(id)), { headers }).then(
			() => true,
			(err: unknown) => {
				if (err instanceof CloudApiError && err.status === 404) return false;
				throw err;
			},
		);
		if (!live) continue;
		// The account in use usually stays, so its id is checked first next time.
		if (index > 0) await request.profiles.add(key, id);
		return id;
	}
	if (ids.length)
		logger.debug(`No ${label} profile omp recorded is on this account; creating a new one`, { key, ids });
	return undefined;
}

/** The default store: `browser-cloud-profiles.json` in omp's agent directory. */
export function fileProfileStore(file = path.join(getAgentDir(), "browser-cloud-profiles.json")): CloudProfileStore {
	const read = async (): Promise<Record<string, string[]>> => {
		try {
			const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
			if (!isRecord(parsed)) return {};
			return Object.fromEntries(
				Object.entries(parsed).flatMap(([key, ids]): [string, string[]][] =>
					Array.isArray(ids) ? [[key, ids.filter((id): id is string => typeof id === "string")]] : [],
				),
			);
		} catch (err) {
			if (isEnoent(err)) return {};
			throw new ToolError(`Cannot read the cloud browser profile ids in ${file}: ${errorMessage(err)}`);
		}
	};
	return {
		async get(key) {
			return (await read())[key] ?? [];
		},
		async add(key, id) {
			await fs.mkdir(path.dirname(file), { recursive: true });
			// Other omp processes record ids in the same file: an unlocked read-modify-write drops theirs.
			await withFileLock(file, async () => {
				const ids = await read();
				ids[key] = [id, ...(ids[key] ?? []).filter(known => known !== id)];
				const temp = `${file}.${process.pid}.tmp`;
				await fs.writeFile(temp, `${JSON.stringify(ids, null, "\t")}\n`, { mode: 0o600 });
				await fs.rename(temp, file);
			});
		},
	};
}
