/**
 * Stencil Cloud media client: the fal model listing, input uploads and generation jobs
 * (`/v1/media/*`), on the session's Stencil credential.
 */
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import type { ApiKeyResolver, FetchImpl } from "@oh-my-pi/pi-ai";
import { stencilCloudUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { CLIENT_IDENTITY, isRecord, logger, USER_AGENT } from "@oh-my-pi/pi-utils";
import { STENCIL_CLIENT_HEADER, STENCIL_SESSION_HEADER, STREAM_AUTH_PROVIDER } from "@oh-my-pi/pi-wire";
import type { AuthStorage } from "../session/auth-storage";
import type { SchemaCache } from "../tools/media/schema-cache";
import { ToolError } from "../tools/tool-errors";
import { StencilCredential } from "./credential";
import { ternStencilToken } from "./tern";

/** Bound on one request that only reads or changes a record. */
const REQUEST_TIMEOUT_MS = 30_000;
/** Bound on one submission, which Cloud prices before it answers. */
export const SUBMIT_TIMEOUT_MS = 120_000;
/** Attempts at one submission; every one sends the same idempotency key, so at most one job runs. */
const SUBMIT_ATTEMPTS = 4;
const SUBMIT_RETRY_MS = 1_000;
const POLL_FIRST_MS = 1_000;
const POLL_MAX_MS = 5_000;
const POLL_GROWTH = 1.5;
/** Polls in a row that may fail before the job is given up on. */
export const POLL_FAILURES_MAX = 10;

const mediaModelSchema = type({
	id: "string > 0",
	name: "string",
	kind: "string",
	category: "string",
	description: "string",
});
const mediaModelPageSchema = type({ data: mediaModelSchema.array(), "next_cursor?": "string | null" });
const mediaModelDetailSchema = type({
	id: "string > 0",
	"name?": "string",
	"kind?": "string",
	"category?": "string",
	"description?": "string",
	input_schema: { "[string]": "unknown" },
});
const mediaOutputSchema = type({
	url: "string > 0",
	"content_type?": "string | null",
	"file_name?": "string | null",
	"file_size?": "number | null",
	"field?": "string",
});
const mediaJobSchema = type({
	id: "string > 0",
	model: "string",
	status: "'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'",
	"queue_position?": "number | null",
	"outputs?": mediaOutputSchema.array().or("null"),
	"result?": "unknown",
	"error?": type({ type: "string", message: "string" }).or("null"),
});
const mediaUploadSchema = type({
	upload_url: "string > 0",
	headers: { "[string]": "string" },
	url: "string > 0",
});

/** One row of the media model listing. */
export type MediaModel = typeof mediaModelSchema.infer;
/** One model's listing metadata and input JSON Schema. */
export interface MediaModelDetail extends MediaModel {
	inputSchema: Record<string, unknown>;
}
/** One file a finished job made: at `url`, or `data` itself from an extension's provider. */
export type MediaOutput = typeof mediaOutputSchema.infer & { data?: Uint8Array };
/** A generation job as Cloud reports it. */
export type MediaJob = Omit<typeof mediaJobSchema.infer, "outputs"> & { outputs?: MediaOutput[] | null };

/** A service that runs media jobs: Stencil Cloud, or the provider of an extension. */
export interface MediaJobClient {
	/** The caller's fetch, for downloading outputs. */
	readonly fetch: FetchImpl;
	/** Named in results as what ran the model. */
	readonly provider: string;
	/** Schemas of this service's models; absent: the cache hosted models share. */
	readonly schemas?: SchemaCache;
	modelDetail(model: string, signal?: AbortSignal): Promise<MediaModelDetail>;
	upload(file: string, contentType: string, size: number, signal?: AbortSignal): Promise<string>;
	submit(model: string, input: Record<string, unknown>): Promise<MediaJob>;
	findJob(id: string, signal?: AbortSignal): Promise<MediaJob>;
	wait(job: MediaJob, signal: AbortSignal | undefined): Promise<MediaJob>;
	cancel(id: string, signal?: AbortSignal): Promise<MediaJob>;
}

/** What to do about a refusal, by Cloud's error type; the message itself says what happened. */
const REFUSAL_HINTS: Record<string, string> = {
	plan_required: "This needs an omp pass.",
	plan_past_due: "The omp pass payment is past due; update billing on stencil.so.",
	insufficient_credits: "Add credits on stencil.so or use an omp pass.",
	model_not_found: "Find a model id with media.job.models().",
	invalid_request: "Check the input against media.job.schema().",
	request_too_large: "Ask for less (shorter, smaller, fewer outputs) or use a cheaper model.",
	too_many_jobs: "Wait for a running job to finish.",
	unsupported_media_type: "Convert the input file to a common image, video, audio or 3D format.",
	upstream_busy: "Try again later.",
	upstream_unavailable: "Try again later.",
	product_unavailable: "Media generation is switched off on Stencil Cloud.",
	billing_outcome_unknown: "The job may still run and be billed. Do not send this request again.",
};

/** How to come back to a job this session no longer follows. */
export function jobFollowUp(id: string): string {
	return `Fetch its result with media.job.get("${id}") in eval.`;
}

/** A request Stencil Cloud answered with an error. */
export class MediaRefusal extends ToolError {
	constructor(
		message: string,
		readonly status: number,
		/** Cloud's error type; absent when the answer was not Cloud's own (a proxy's page). */
		readonly code: string | undefined,
	) {
		super(message);
		this.name = "MediaRefusal";
	}
}

/** The account or key that started a job is gone, so nobody here can ask about it. */
export class JobAccountGoneError extends ToolError {
	constructor(provider: string, jobId: string, gone: "account" | "key" = "account", followUp = jobFollowUp(jobId)) {
		const [reason, advice] =
			gone === "account"
				? ["is no longer logged in", "Log in to that account again."]
				: ["was replaced or removed, and the provider refuses it", "Set that key again."];
		super(
			`The ${provider} ${gone} that started job ${jobId} ${reason}. The job may still run and be billed. ${advice} ${followUp}`.trimEnd(),
		);
		this.name = "JobAccountGoneError";
	}
}

async function refusalOf(response: Response): Promise<MediaRefusal> {
	const text = await response.text();
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {}
	const error = isRecord(body) && isRecord(body.error) ? body.error : undefined;
	const code = typeof error?.type === "string" ? error.type : undefined;
	const message =
		typeof error?.message === "string" && error.message
			? error.message
			: `Stencil Cloud answered HTTP ${response.status}.`;
	const resetsAt = typeof error?.resetsAt === "string" ? Date.parse(error.resetsAt) : Number.NaN;
	const hint =
		code === "plan_limit"
			? Number.isNaN(resetsAt)
				? "The omp pass media budget is used up for now."
				: `The omp pass media budget resets at ${new Date(resetsAt).toISOString().slice(0, 16).replace("T", " ")} UTC.`
			: code && REFUSAL_HINTS[code];
	const followUp = typeof error?.jobId === "string" && error.jobId ? jobFollowUp(error.jobId) : undefined;
	return new MediaRefusal([message, hint, followUp].filter(Boolean).join(" "), response.status, code);
}

interface MediaRequest {
	method?: "GET" | "POST";
	body?: unknown;
	headers?: Record<string, string>;
	signal?: AbortSignal;
	timeoutMs?: number;
}

/** Poll `job` until it ends; gives up after a refusal or too many failures in a row. */
export async function followJob(
	job: MediaJob,
	poll: () => Promise<MediaJob>,
	signal: AbortSignal | undefined,
): Promise<MediaJob> {
	let current = job;
	let delay = POLL_FIRST_MS;
	let failures = 0;
	while (current.status === "queued" || current.status === "running") {
		await scheduler.wait(delay, { signal });
		delay = Math.min(delay * POLL_GROWTH, POLL_MAX_MS);
		try {
			current = await poll();
		} catch (error) {
			if (signal?.aborted || error instanceof JobAccountGoneError) throw error;
			const permanent =
				error instanceof MediaRefusal && error.status >= 400 && error.status < 500 && error.status !== 429;
			if (permanent || ++failures === POLL_FAILURES_MAX) {
				throw new ToolError(
					`Lost track of job ${job.id}, which may still run and be billed: ${errorText(error)} ${jobFollowUp(job.id)}`,
				);
			}
			logger.debug("media job poll failed", { job: job.id, failures, error: errorText(error) });
			continue;
		}
		failures = 0;
	}
	return current;
}

/** What a {@link MediaClient} needs of the session it runs in. */
export interface MediaClientOptions {
	authStorage: AuthStorage;
	sessionId: string | undefined;
	fetch?: FetchImpl;
}

/** Talks to Cloud's media routes. One bearer serves a client until Cloud rejects it, so a job is polled by its owner. */
export class MediaClient implements MediaJobClient {
	/** The caller's fetch, for the uploads and downloads that go to file hosts instead of Cloud. */
	readonly fetch: FetchImpl;
	readonly provider = "fal";
	readonly #authStorage: AuthStorage;
	readonly #sessionId: string | undefined;
	readonly #resolveKey: ApiKeyResolver;
	#bearer: string | undefined;

	constructor(options: MediaClientOptions) {
		this.fetch = options.fetch ?? fetch;
		this.#authStorage = options.authStorage;
		this.#sessionId = options.sessionId;
		this.#resolveKey = options.authStorage.keys.resolver(STREAM_AUTH_PROVIDER, { sessionId: options.sessionId });
	}

	/** One page of the models matching `filter`. */
	async listModels(
		filter: { query?: string; kind?: string; category?: string; cursor?: string; limit: number },
		signal?: AbortSignal,
	): Promise<{ models: MediaModel[]; nextCursor: string | undefined }> {
		const query = new URLSearchParams({ limit: String(filter.limit) });
		if (filter.query) query.set("q", filter.query);
		if (filter.kind) query.set("kind", filter.kind);
		if (filter.category) query.set("category", filter.category);
		if (filter.cursor) query.set("cursor", filter.cursor);
		const page = mediaModelPageSchema(await this.#request(`/v1/media/models?${query}`, { signal }));
		if (page instanceof type.errors) throw malformed("model listing", page.summary);
		return { models: page.data, nextCursor: page.next_cursor || undefined };
	}

	/** `model`'s listing metadata and input JSON Schema. */
	async modelDetail(model: string, signal?: AbortSignal): Promise<MediaModelDetail> {
		const id = model.split("/").map(encodeURIComponent).join("/");
		const detail = mediaModelDetailSchema(await this.#request(`/v1/media/models/${id}`, { signal }));
		if (detail instanceof type.errors) throw malformed("model", detail.summary);
		return {
			id: detail.id,
			name: detail.name ?? detail.id,
			kind: detail.kind ?? "",
			category: detail.category ?? "",
			description: detail.description ?? "",
			inputSchema: detail.input_schema,
		};
	}

	/**
	 * Upload the `size` bytes of a local file straight to storage and return the URL a job input names it
	 * by. That URL grants read access for a day: it goes into the job and nowhere else (no log, no output).
	 */
	async upload(file: string, contentType: string, size: number, signal?: AbortSignal): Promise<string> {
		const ticket = mediaUploadSchema(
			await this.#request("/v1/media/uploads", {
				method: "POST",
				body: { content_type: contentType, size },
				signal,
			}),
		);
		if (ticket instanceof type.errors) throw malformed("upload", ticket.summary);
		// The signature covers exactly these headers and this length; the login never goes to the file host.
		// The body's own type matches, since fetch sends that when the ticket names none.
		const response = await this.fetch(ticket.upload_url, {
			method: "PUT",
			headers: ticket.headers,
			body: Bun.file(file, { type: contentType }).slice(0, size, contentType),
			signal,
		});
		if (!response.ok) throw new ToolError(`Uploading the input file failed (HTTP ${response.status}).`);
		return ticket.url;
	}

	/**
	 * Submit a job. Takes no abort signal: an answer lost to an abort would leave a billed job nobody can
	 * cancel, so the caller lets this finish and cancels the job it names. A failed attempt whose outcome
	 * is unknown is sent again under the same idempotency key.
	 */
	async submit(model: string, input: Record<string, unknown>): Promise<MediaJob> {
		const idempotencyKey = crypto.randomUUID();
		for (let attempt = 1; ; attempt++) {
			try {
				return parseJob(
					await this.#request("/v1/media/jobs", {
						method: "POST",
						body: { model, input },
						headers: { "Idempotency-Key": idempotencyKey },
						timeoutMs: SUBMIT_TIMEOUT_MS,
					}),
				);
			} catch (error) {
				const unknownOutcome =
					error instanceof MediaRefusal
						? error.code === "idempotency_conflict" || (error.code === undefined && error.status >= 500)
						: !(error instanceof ToolError);
				if (!unknownOutcome) throw error;
				if (attempt === SUBMIT_ATTEMPTS) {
					throw new ToolError(
						`Stencil Cloud did not confirm the job, which may still run and be billed: ${errorText(error)}`,
					);
				}
				await scheduler.wait(SUBMIT_RETRY_MS * attempt);
			}
		}
	}

	/**
	 * Job `id` as it stands. A job belongs to the login that started it, which an account switch may have
	 * changed since, so every stored Stencil login is asked before the job counts as unknown.
	 */
	async findJob(id: string, signal?: AbortSignal): Promise<MediaJob> {
		return this.#acrossLogins(signal, () => this.#request(`/v1/media/jobs/${encodeURIComponent(id)}`, { signal }));
	}

	/** Poll `job` until it ends. */
	wait(job: MediaJob, signal: AbortSignal | undefined): Promise<MediaJob> {
		return followJob(
			job,
			async () => parseJob(await this.#request(`/v1/media/jobs/${encodeURIComponent(job.id)}`, { signal })),
			signal,
		);
	}

	/** Ask Cloud to stop job `id`; a finished job is left as it is. */
	async cancel(id: string, signal?: AbortSignal): Promise<MediaJob> {
		return this.#acrossLogins(signal, () =>
			this.#request(`/v1/media/jobs/${encodeURIComponent(id)}/cancel`, { method: "POST", signal }),
		);
	}

	/** A 404 can mean a job belongs to another stored login after an account switch. */
	async #acrossLogins(signal: AbortSignal | undefined, request: () => Promise<unknown>): Promise<MediaJob> {
		const read = async () => parseJob(await request());
		try {
			return await read();
		} catch (error) {
			if (!(error instanceof MediaRefusal && error.status === 404)) throw error;
			const own = this.#bearer;
			const logins = await this.#authStorage.oauth.accessAll(STREAM_AUTH_PROVIDER, { signal });
			const bearers = logins.flatMap(login => (login.ok ? [login.apiKey] : []));
			for (const { credential } of this.#authStorage.credentials.list(STREAM_AUTH_PROVIDER)) {
				if (credential.type === "api_key") bearers.push(credential.key);
			}
			for (const bearer of new Set(bearers)) {
				if (bearer === own) continue;
				this.#bearer = bearer;
				try {
					return await read();
				} catch (other) {
					// One broken login must not hide the job from the rest.
					if (signal?.aborted) throw other;
				}
			}
			throw error;
		}
	}

	async #request(path: `/v1/${string}`, request: MediaRequest): Promise<unknown> {
		const timeout = AbortSignal.timeout(request.timeoutMs ?? REQUEST_TIMEOUT_MS);
		const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
		this.#bearer ??= await this.#resolveBearer(signal);
		let response = await this.#send(path, request, this.#bearer, signal);
		if (response.status === 401) {
			const refusal = await refusalOf(response);
			this.#bearer = await this.#resolveBearer(signal, refusal);
			response = await this.#send(path, request, this.#bearer, signal);
		}
		if (!response.ok) throw await refusalOf(response);
		return response.json();
	}

	#send(path: `/v1/${string}`, request: MediaRequest, bearer: string, signal: AbortSignal): Promise<Response> {
		return this.fetch(stencilCloudUrl(path), {
			method: request.method ?? "GET",
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${bearer}`,
				"User-Agent": USER_AGENT,
				[STENCIL_CLIENT_HEADER]: CLIENT_IDENTITY,
				...(this.#sessionId && { [STENCIL_SESSION_HEADER]: this.#sessionId }),
				...(request.body !== undefined && { "Content-Type": "application/json" }),
				...request.headers,
			},
			...(request.body !== undefined && { body: JSON.stringify(request.body) }),
			signal,
		});
	}

	/** The session's Stencil bearer; after a 401 (`rejected`), the same login's refreshed one. */
	async #resolveBearer(signal: AbortSignal, rejected?: MediaRefusal): Promise<string> {
		const resolved = await this.#resolveKey({
			lastChance: false,
			error: rejected,
			signal,
			...(rejected && { previousKey: this.#bearer }),
		});
		const key = typeof resolved === "string" ? resolved : resolved?.apiKey;
		const bearer = key?.trim() || (await ternStencilToken());
		if (!bearer) throw rejected ?? new ToolError(`No Stencil credential: ${StencilCredential.missingMessage}.`);
		return bearer;
	}
}

function parseJob(value: unknown): MediaJob {
	const job = mediaJobSchema(value);
	if (job instanceof type.errors) throw malformed("job", job.summary);
	return job;
}

function malformed(what: string, summary: string): ToolError {
	return new ToolError(`Stencil Cloud sent a malformed ${what}: ${summary}`);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
