/** Runs the generation jobs of extension providers, in the shape `media.job` uses for Stencil Cloud's. */
import { type ApiKey, type FetchImpl, type Model, withAuth } from "@oh-my-pi/pi-ai";
import { isRecord, untilAborted } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../../config/auxiliary-model-policy";
import { isAuthenticated, type ModelRegistry } from "../../config/model-registry";
import { settings as globalSettings, type Settings } from "../../config/settings";
import {
	followJob,
	type MediaJob,
	type MediaJobClient,
	type MediaModel,
	type MediaModelDetail,
	type MediaOutput,
	MediaRefusal,
	SUBMIT_TIMEOUT_MS,
} from "../../stencil/media-client";
import { MEDIA_KINDS, type MediaKind } from "../../stencil/media-roster";
import type { MediaContext } from "../media-context";
import { renderError, ToolError } from "../tool-errors";
import {
	type ExtensionMediaModel,
	type ExtensionTarget,
	type MediaHookOptions,
	type MediaJobsDefinition,
} from "./extension-definition";
import { SchemaCache } from "./schema-cache";

/** Bound on one hook call; a `get` may download the finished files. */
const HOOK_TIMEOUT_MS = 5 * 60_000;

const JOB_STATUSES: Readonly<Record<MediaJob["status"], true>> = {
	queued: true,
	running: true,
	succeeded: true,
	failed: true,
	cancelled: true,
};

/** `signal` that also fires when a hook takes too long. */
export function hookSignal(signal: AbortSignal | undefined): AbortSignal {
	const timeout = AbortSignal.timeout(HOOK_TIMEOUT_MS);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Numeric HTTP `status` an extension put on its error. */
export function hookErrorStatus(error: unknown): number | undefined {
	const status = error instanceof Error && "status" in error ? error.status : undefined;
	return typeof status === "number" ? status : undefined;
}

/** Call an extension's hook with the provider's key, refreshing or rotating it on an auth error; no `key`: without one. */
export async function callMediaHook<T>(
	ctx: MediaContext,
	key: ApiKey | undefined,
	attempt: (options: MediaHookOptions) => Promise<T>,
	{ signal, isAuthError }: { signal?: AbortSignal; isAuthError?: (error: unknown) => boolean } = {},
): Promise<T> {
	const options: MediaHookOptions = {
		fetch: ctx.fetch ?? fetch,
		sessionId: ctx.sessionManager.getSessionId(),
		...(signal && { signal }),
	};
	if (key === undefined) return untilAborted(signal, () => attempt(options));
	return withAuth(
		key,
		apiKey => untilAborted(signal, () => attempt(isAuthenticated(apiKey) ? { ...options, apiKey } : options)),
		{ ...(signal && { signal }), ...(isAuthError && { isAuthError }) },
	);
}

/** Why the session cannot use `provider`'s jobs now, if it cannot. */
function unavailableReason(
	provider: string,
	jobs: MediaJobsDefinition,
	settings: Settings,
	registry: ModelRegistry,
	sessionModel: Model | undefined,
): string | undefined {
	if (!registry.getMediaJobProviders().includes(provider)) return `Provider ${provider} is disabled.`;
	if (cfgOffline.get(settings) && provider !== sessionModel?.provider) {
		return `${provider} is not the active session provider in offline mode.`;
	}
	if (!jobs.keyless && !registry.hasConcreteAuth(provider)) {
		return `${provider} has no credential; log in to it or set its API key.`;
	}
	return undefined;
}

function* usableModels(
	settings: Settings,
	registry: ModelRegistry,
	sessionModel: Model | undefined,
): Generator<{ provider: string; model: ExtensionMediaModel }> {
	for (const provider of registry.getMediaJobProviders()) {
		const jobs = registry.getProviderMediaJobs(provider);
		if (!jobs || unavailableReason(provider, jobs, settings, registry, sessionModel)) continue;
		for (const model of jobs.models) yield { provider, model };
	}
}

/** Kinds of the extension models the session can run now, without contacting anyone. */
export function extensionJobKinds(
	settings: Settings,
	registry: ModelRegistry,
	sessionModel: Model | undefined,
): MediaKind[] {
	const found = new Set<MediaKind>();
	for (const { model } of usableModels(settings, registry, sessionModel)) found.add(model.kind);
	return MEDIA_KINDS.filter(kind => found.has(kind));
}

const publicModel = (provider: string, model: ExtensionMediaModel): MediaModel => ({
	id: `${provider}/${model.id}`,
	name: model.name,
	kind: model.kind,
	category: model.category ?? "",
	description: model.description ?? "",
});

/** Extension models the session can run now that match `filter`, in registration order. */
export function listExtensionModels(
	filter: { query?: string; kind?: string; category?: string },
	ctx: MediaContext,
): MediaModel[] {
	const words = filter.query?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
	const found: MediaModel[] = [];
	for (const { provider, model } of usableModels(ctx.settings ?? globalSettings, ctx.modelRegistry, ctx.model)) {
		const row = publicModel(provider, model);
		if (filter.kind && row.kind !== filter.kind) continue;
		if (filter.category && row.category.toLowerCase().replace(/[\s_]+/g, "-") !== filter.category) continue;
		const text = `${row.id} ${row.name} ${row.category} ${row.description}`.toLowerCase();
		if (words.every(word => text.includes(word))) found.push(row);
	}
	return found;
}

/** One schema cache per registration, so a provider that registers anew starts afresh. */
const schemaCaches = new WeakMap<MediaJobsDefinition, SchemaCache>();

function schemasOf(jobs: MediaJobsDefinition): SchemaCache {
	let schemas = schemaCaches.get(jobs);
	if (!schemas) schemaCaches.set(jobs, (schemas = new SchemaCache()));
	return schemas;
}

/** The jobs of one extension provider. Takes and returns public ids; the hooks see the provider's own. */
export class ExtensionMediaClient implements MediaJobClient {
	readonly fetch: FetchImpl;
	readonly provider: string;
	readonly schemas: SchemaCache;
	readonly #jobs: MediaJobsDefinition;
	readonly #ctx: MediaContext;
	readonly #key: ApiKey | undefined;

	constructor({ provider, jobs }: Pick<ExtensionTarget, "provider" | "jobs">, ctx: MediaContext) {
		const registry = ctx.modelRegistry;
		this.fetch = ctx.fetch ?? fetch;
		this.provider = provider;
		this.schemas = schemasOf(jobs);
		this.#jobs = jobs;
		this.#ctx = ctx;
		// Only a keyless provider gets here without a credential.
		this.#key = registry.hasConcreteAuth(provider)
			? registry.resolver(provider, { sessionId: ctx.sessionManager.getSessionId() })
			: undefined;
	}

	async modelDetail(model: string, signal?: AbortSignal): Promise<MediaModelDetail> {
		const jobs = this.#jobs;
		const id = this.#ownId(model);
		const listed = jobs.models.find(candidate => candidate.id === id);
		let inputSchema = listed?.inputSchema;
		if (!inputSchema) {
			if (!jobs.schema) {
				const names = jobs.models.slice(0, 12).map(candidate => `${this.provider}/${candidate.id}`);
				throw new ToolError(`Unknown media model '${model}'. Available: ${names.join(", ")}.`);
			}
			inputSchema = await this.#call(options => jobs.schema!(id, options), signal);
			if (!isRecord(inputSchema) || Array.isArray(inputSchema)) {
				throw new ToolError(`${this.provider} returned no JSON Schema object for ${model}.`);
			}
		}
		// A model the provider did not list has no known name or kind.
		const row = listed
			? publicModel(this.provider, listed)
			: { id: `${this.provider}/${id}`, name: id, kind: "", category: "", description: "" };
		return { ...row, inputSchema };
	}

	async upload(file: string, contentType: string, size: number, signal?: AbortSignal): Promise<string> {
		const jobs = this.#jobs;
		if (!jobs.upload) throw new ToolError(`${this.provider} takes no local files; pass an https:// URL instead.`);
		const url = await this.#call(options => jobs.upload!({ path: file, contentType, size }, options), signal);
		if (typeof url !== "string" || !url) throw new ToolError(`${this.provider} returned no address for ${file}.`);
		return url;
	}

	/**
	 * As with Stencil Cloud, takes no signal: the caller lets this finish and cancels the job it names. A hook that
	 * does not answer in time counts as unconfirmed.
	 */
	async submit(model: string, input: Record<string, unknown>): Promise<MediaJob> {
		let sent = false as boolean;
		try {
			const job = await callMediaHook(
				this.#ctx,
				this.#key,
				async options => {
					sent = true;
					const expired = Promise.withResolvers<never>();
					const timer = setTimeout(
						() => expired.reject(new Error(`no answer within ${SUBMIT_TIMEOUT_MS / 1000} s`)),
						SUBMIT_TIMEOUT_MS,
					);
					try {
						const request = { model: this.#ownId(model), input };
						return await Promise.race([this.#jobs.submit(request, options), expired.promise]);
					} finally {
						clearTimeout(timer);
					}
				},
				// Any other failure may have started a job, which another try would pay for twice.
				{ isAuthError: error => hookErrorStatus(error) === 401 },
			);
			return this.#publicJob(job);
		} catch (error) {
			const status = hookErrorStatus(error);
			const refused = status !== undefined && status >= 400 && status < 500 && status !== 408;
			if (!sent || refused) throw this.#failure(error);
			throw new ToolError(
				`${this.provider} did not confirm the job, which may still run and be billed: ${renderError(error)}`,
			);
		}
	}

	async findJob(id: string, signal?: AbortSignal): Promise<MediaJob> {
		return this.#publicJob(await this.#call(options => this.#jobs.get(this.#ownId(id), options), signal));
	}

	wait(job: MediaJob, signal: AbortSignal | undefined): Promise<MediaJob> {
		return followJob(job, () => this.findJob(job.id, signal), signal);
	}

	async cancel(id: string, signal?: AbortSignal): Promise<MediaJob> {
		const jobs = this.#jobs;
		if (!jobs.cancel) throw new ToolError(`${this.provider} cannot cancel media jobs.`);
		return this.#publicJob(await this.#call(options => jobs.cancel!(this.#ownId(id), options), signal));
	}

	#ownId(publicId: string): string {
		return publicId.trim().slice(this.provider.length + 1);
	}

	async #call<T>(attempt: (options: MediaHookOptions) => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
		try {
			return await callMediaHook(this.#ctx, this.#key, attempt, { signal: hookSignal(signal) });
		} catch (error) {
			if (signal?.aborted) throw error;
			throw this.#failure(error);
		}
	}

	#failure(error: unknown): ToolError {
		const message = `${this.provider}: ${renderError(error)}`;
		const status = hookErrorStatus(error);
		return status === undefined ? new ToolError(message) : new MediaRefusal(message, status, undefined);
	}

	#publicJob(job: unknown): MediaJob {
		const malformed = (reason: string): ToolError =>
			new ToolError(`${this.provider} returned a malformed media job: ${reason}`);
		if (!isRecord(job)) throw malformed("expected an object.");
		const { id, model, status, queuePosition, outputs, result, error } = job;
		if (typeof id !== "string" || !id || typeof model !== "string" || !model) {
			throw malformed('"id" and "model" are required.');
		}
		if (typeof status !== "string" || !Object.hasOwn(JOB_STATUSES, status)) {
			throw malformed(`"status" must be one of ${Object.keys(JOB_STATUSES).join(", ")}.`);
		}
		if (outputs !== undefined && !Array.isArray(outputs)) throw malformed('"outputs" must be a list.');
		return {
			id: `${this.provider}/${id}`,
			model: `${this.provider}/${model}`,
			status: status as MediaJob["status"],
			...(typeof queuePosition === "number" && { queue_position: queuePosition }),
			...(outputs && {
				outputs: outputs.map((output: unknown): MediaOutput => {
					const fields: Record<string, unknown> = isRecord(output) ? output : {};
					const { url, data, contentType, fileName, field } = fields;
					const linked = typeof url === "string" && /^https?:\/\//i.test(url);
					if (!linked && !(data instanceof Uint8Array)) {
						throw malformed('every output needs an http(s) "url" or "data" bytes.');
					}
					return {
						url: linked ? url : "",
						...(data instanceof Uint8Array && { data }),
						...(typeof contentType === "string" && { content_type: contentType }),
						...(typeof fileName === "string" && { file_name: fileName }),
						...(typeof field === "string" && { field }),
					};
				}),
			}),
			...(result !== undefined && { result }),
			...(typeof error === "string" && { error: { type: "failed", message: error } }),
		};
	}
}

/**
 * Client for the extension provider of a model or job id.
 * @throws When that provider cannot run now: its ids never go to another service.
 */
export function extensionClient(target: ExtensionTarget, ctx: MediaContext): ExtensionMediaClient {
	const reason = unavailableReason(
		target.provider,
		target.jobs,
		ctx.settings ?? globalSettings,
		ctx.modelRegistry,
		ctx.model,
	);
	if (reason) throw new ToolError(reason);
	return new ExtensionMediaClient(target, ctx);
}
