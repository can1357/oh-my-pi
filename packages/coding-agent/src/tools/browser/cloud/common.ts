import * as fs from "node:fs/promises";
import * as path from "node:path";
import { errorMessage, getAgentDir, isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { writeFileAtomically } from "../../../utils/atomic-file";
import { throwIfAborted, ToolError } from "../../tool-errors";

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
	/**
	 * Runs `allocate` while no other omp process allocates a profile: looking an id up, creating one at the vendor and
	 * recording it is one step, or two processes opening a new profile at once would each create one.
	 */
	exclusive<T>(allocate: () => Promise<T>): Promise<T>;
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
	/** How long to wait between checks of a profile the vendor is still saving. */
	pollIntervalMs: number;
	/** Aborts once the caller gave up on the open: no session is created for it from then on. */
	signal?: AbortSignal;
	/**
	 * Call right before the request that creates the session: throws once the caller gave up or omp's exit has begun,
	 * else exit waits for it.
	 */
	beginCreate(): void;
	/**
	 * Call as soon as the vendor's session id is known: omp's exit releases the session until a release is confirmed.
	 * Returns `release` made idempotent; a failure is logged, never thrown.
	 */
	track(id: string, release: () => Promise<void>): () => Promise<void>;
}

/** A vendor session omp created and must release: until then the vendor bills it. */
export interface CreatedCloudSession {
	id: string;
	/** CDP endpoint: a browser websocket, or an HTTP discovery endpoint. */
	cdpUrl: string;
	/**
	 * The vendor's live view of the page `targetId` (a CDP target id), where a person can watch it and take over
	 * (sign-in, 2FA, a captcha); undefined when the vendor has none for it.
	 */
	liveView(targetId: string | undefined): Promise<string | undefined>;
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

/**
 * What tool output, errors and logs call the vendor session `id`. The id itself can be all it takes to drive the
 * browser (Browser Use serves CDP at `<id>.cdp.browser-use.com`), so text carries a short hash of it instead.
 */
export function cloudSessionName(id: string): string {
	return new Bun.CryptoHasher("sha256").update(id).digest("hex").slice(0, 8);
}

/** A vendor API call that answered with an error status. */
export class CloudApiError extends ToolError {
	constructor(
		message: string,
		readonly status: number,
		/** The vendor's machine-readable error code (`code` in the body), when it sent one. */
		readonly code?: string,
	) {
		super(message);
		this.name = "CloudApiError";
	}
}

const REQUEST_TIMEOUT_MS = 30_000;
const ERROR_DETAIL_CHARS = 300;

/**
 * The vendor's own error text from an error body: `message`, `error.message`, `error` or `detail`, else the raw text.
 * `scrub` runs before the text is cut to length, so a secret straddling the cut cannot leave its prefix behind.
 */
function errorDetail(body: unknown, text: string, scrub: (text: string) => string): string {
	let detail = text;
	if (isRecord(body)) {
		const nested = isRecord(body.error) ? body.error.message : body.error;
		const picked = [body.message, nested, body.detail].find(value => typeof value === "string" && value);
		if (typeof picked === "string") detail = picked;
	}
	detail = scrub(detail).trim().replace(/\s+/g, " ");
	return detail.length > ERROR_DETAIL_CHARS ? `${detail.slice(0, ERROR_DETAIL_CHARS)}…` : detail;
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return undefined;
	}
}

/**
 * Call a vendor REST endpoint and return its JSON body (undefined when it has none). The API key never appears in an
 * error: a vendor that echoes it back has it replaced. Neither does the id of the `session` the call is about, which
 * reads as its {@link cloudSessionName}.
 */
export async function cloudRequest(
	request: CloudSessionRequest,
	label: string,
	method: string,
	route: string,
	opts: { headers: Record<string, string>; body?: unknown; timeoutMs?: number; session?: string },
): Promise<unknown> {
	const headers: Record<string, string> = { accept: "application/json", ...opts.headers };
	if (opts.body !== undefined) headers["content-type"] = "application/json";
	const { session } = opts;
	const scrub = (text: string) => {
		const keyless = text.replaceAll(request.apiKey, "[redacted]");
		return session ? keyless.replaceAll(session, cloudSessionName(session)) : keyless;
	};
	const call = `${label} API ${method} ${session ? scrub(route) : route}`;
	let response: Response;
	try {
		response = await request.fetch(`${request.baseUrl}${route}`, {
			method,
			headers,
			body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
			signal: AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS),
		});
	} catch (err) {
		throw new ToolError(`${call} failed: ${scrub(errorMessage(err))}`);
	}
	const text = await response.text();
	if (!response.ok) {
		const body = parseJson(text);
		const detail = errorDetail(body, text, scrub) || response.statusText;
		throw new CloudApiError(
			`${call} failed with HTTP ${response.status}: ${detail}`,
			response.status,
			optionalString(body, "code"),
		);
	}
	if (!text.trim()) return undefined;
	const body = parseJson(text);
	if (body === undefined) throw new ToolError(`${call} answered with something other than JSON`);
	return body;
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
export async function releaseOnFailure<T>(release: () => Promise<void>, finish: () => Promise<T>): Promise<T> {
	try {
		return await finish();
	} catch (err) {
		await release();
		throw err;
	}
}

export function profileKey(provider: CloudBrowserProviderId, profile: string): string {
	return `${provider}:${profile}`;
}

/**
 * What a stored profile id's vendor record says: `ready` to load, `pending` while the vendor still saves it (check
 * again shortly), `unusable` (a failed save, a deleted profile, another project's context): skipped like a missing one,
 * or the running vendor session `creator` that saves it for the first time only when it ends.
 */
export type StoredProfileState = "ready" | "pending" | "unusable" | { creator: string };

/** How long a profile the vendor is still saving is waited for: the default open timeout (30 s) must not fire first. */
const PROFILE_PENDING_LIMIT_MS = 15_000;
/** How long a running session creating the profile is waited for: enough for one that is just being released. */
const PROFILE_CREATOR_LIMIT_MS = 5_000;

/**
 * The first id omp recorded for `key` that the current API key reaches and `state` reads as ready (default: any
 * record). Ids another account created answer 404, as do ones deleted in the vendor's dashboard or expired (Steel
 * drops a profile unused for 30 days); none usable reads as none, so the caller creates a new one and records it
 * beside them instead of failing every later open. A 404 cannot tell another account's id from a dead one, so none is
 * dropped: switching back to an earlier account's key, or rotating it, finds that account's id again.
 */
export async function liveStoredId(
	request: CloudSessionRequest,
	label: string,
	key: string,
	route: (id: string) => string,
	headers: Record<string, string>,
	state: (body: unknown) => StoredProfileState | Promise<StoredProfileState> = () => "ready",
): Promise<string | undefined> {
	// The caller may have given up while this open waited for the profile store's lock.
	throwIfAborted(request.signal);
	const ids = await request.profiles.get(key);
	for (const [index, id] of ids.entries()) {
		const started = Date.now();
		let found: StoredProfileState | undefined;
		for (;;) {
			found = await cloudRequest(request, label, "GET", route(encodeURIComponent(id)), { headers }).then(
				body => state(body),
				(err: unknown) => {
					if (err instanceof CloudApiError && err.status === 404) return undefined;
					throw err;
				},
			);
			const creator = typeof found === "object" ? found.creator : undefined;
			if (found !== "pending" && !creator) break;
			if (Date.now() - started >= (creator ? PROFILE_CREATOR_LIMIT_MS : PROFILE_PENDING_LIMIT_MS)) {
				const profile = `browser.cloud.profile ${JSON.stringify(key.slice(key.indexOf(":") + 1))}`;
				throw new ToolError(
					creator
						? `${label} session ${cloudSessionName(creator)} is still creating the profile for ${profile}, which ${label} saves only when that session ends: close the browser using it (possibly in another omp process or subagent), then open again.`
						: `${label} is still saving the profile for ${profile}; open again once it is saved.`,
				);
			}
			await Bun.sleep(request.pollIntervalMs);
			throwIfAborted(request.signal);
		}
		if (found !== "ready") continue;
		// The account in use usually stays, so its id is checked first next time.
		if (index > 0) await request.profiles.add(key, id);
		return id;
	}
	if (ids.length)
		logger.debug(`No ${label} profile omp recorded is usable on this account; creating a new one`, { key, ids });
	return undefined;
}

/** How long first-use allocation waits for another omp process allocating a profile: up to a minute. */
const ALLOCATE_LOCK = { retries: 600, retryDelayMs: 100 };

/** The default store: `browser-cloud-profiles.json` in omp's agent directory. */
export function fileProfileStore(file = path.join(getAgentDir(), "browser-cloud-profiles.json")): CloudProfileStore {
	const read = async (): Promise<Record<string, string[]>> => {
		let parsed: unknown;
		try {
			parsed = await Bun.file(file).json();
		} catch (err) {
			if (isEnoent(err)) return {};
			throw new ToolError(`Cannot read the cloud browser profile ids in ${file}: ${errorMessage(err)}`);
		}
		if (!isRecord(parsed)) return {};
		return Object.fromEntries(
			Object.entries(parsed).flatMap(([key, ids]): [string, string[]][] =>
				Array.isArray(ids) ? [[key, ids.filter((id): id is string => typeof id === "string")]] : [],
			),
		);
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
				await writeFileAtomically(file, `${JSON.stringify(ids, null, "\t")}\n`);
			});
		},
		async exclusive(allocate) {
			await fs.mkdir(path.dirname(file), { recursive: true });
			// A lock of its own: `add` inside `allocate` takes the file's.
			return await withFileLock(`${file}.allocate`, allocate, ALLOCATE_LOCK);
		},
	};
}
