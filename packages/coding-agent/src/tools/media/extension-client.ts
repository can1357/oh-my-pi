/** Runs the generation jobs of extension providers, in the shape `media.job` uses for Stencil Cloud's. */
import { type ApiKey, type ApiKeyResolver, type FetchImpl, getEnvApiKey, type Model, withAuth } from "@oh-my-pi/pi-ai";
import { MissingApiKeyError } from "@oh-my-pi/pi-ai/error";
import { isRecord, untilAborted } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../../config/auxiliary-model-policy";
import { isAuthenticated, kNoAuth, type ModelRegistry } from "../../config/model-registry";
import { settings as globalSettings, type Settings } from "../../config/settings";
import {
	followJob,
	type MediaJob,
	type MediaJobClient,
	type MediaModel,
	type MediaModelDetail,
	type MediaOutput,
	JobAccountGoneError,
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
import { accountResolver, type JobAccount, jobAccounts, trackAccount } from "./job-account";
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

type HookAttempt<T> = (options: MediaHookOptions) => Promise<T>;

interface HookCallOptions {
	signal?: AbortSignal;
	isAuthError?: (error: unknown) => boolean;
}

/** Only a refused key is worth another try with the same account, or proves that a submit started nothing. */
const isKeyRefusal = (error: unknown): boolean => hookErrorStatus(error) === 401;

const isSameAccount = (one: JobAccount, other: JobAccount): boolean =>
	"apiKey" in one
		? "apiKey" in other && one.apiKey === other.apiKey
		: "credentialId" in other && one.credentialId === other.credentialId;

/** Call an extension's hook with the provider's key, refreshing or rotating it on an auth error; no `key`: without one. */
export async function callMediaHook<T>(
	ctx: MediaContext,
	key: ApiKey | undefined,
	attempt: HookAttempt<T>,
	{ signal, isAuthError }: HookCallOptions = {},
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
	hasCredential = jobs.keyless || registry.hasConcreteAuth(provider),
): string | undefined {
	if (!registry.getMediaJobProviders().includes(provider)) return `Provider ${provider} is disabled.`;
	if (cfgOffline.get(settings) && provider !== sessionModel?.provider) {
		return `${provider} is not the active session provider in offline mode.`;
	}
	if (!hasCredential) {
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
	readonly #key: ApiKeyResolver;
	/** Took the first upload, or else the submit: a file can be private to the account that sent it. */
	#account: JobAccount | undefined;

	constructor({ provider, jobs }: Pick<ExtensionTarget, "provider" | "jobs">, ctx: MediaContext) {
		const registry = ctx.modelRegistry;
		this.fetch = ctx.fetch ?? fetch;
		this.provider = provider;
		this.schemas = schemasOf(jobs);
		this.#jobs = jobs;
		this.#ctx = ctx;
		this.#key = registry.hasConcreteAuth(provider)
			? registry.resolver(provider, { sessionId: ctx.sessionManager.getSessionId() })
			: async () => (jobs.keyless ? kNoAuth : undefined);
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
		const url = await this.#settle(signal, hookOptions =>
			this.#start(options => jobs.upload!({ path: file, contentType, size }, options), hookOptions),
		);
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
			const started = await this.#start(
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
				{ isAuthError: isKeyRefusal },
			);
			const job = this.#publicJob(started);
			if (this.#account) this.#owners.set(job.id, this.#account);
			return job;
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
		return this.#publicJob(await this.#asOwner(id, options => this.#jobs.get(this.#ownId(id), options), signal));
	}

	wait(job: MediaJob, signal: AbortSignal | undefined): Promise<MediaJob> {
		const poll = async (): Promise<MediaJob> => {
			try {
				return await this.findJob(job.id, signal);
			} catch (error) {
				// The account did start this job, so a refusal of it can pass, as a failed token refresh can.
				const passing = error instanceof MediaRefusal && (error.status === 401 || error.status === 403);
				throw passing ? new ToolError(error.message) : error;
			}
		};
		return followJob(job, poll, signal);
	}

	async cancel(id: string, signal?: AbortSignal): Promise<MediaJob> {
		const jobs = this.#jobs;
		if (!jobs.cancel) throw new ToolError(`${this.provider} cannot cancel media jobs.`);
		return this.#publicJob(await this.#asOwner(id, options => jobs.cancel!(this.#ownId(id), options), signal));
	}

	#ownId(publicId: string): string {
		return publicId.trim().slice(this.provider.length + 1);
	}

	get #owners() {
		return jobAccounts(this.#ctx.modelRegistry.authStorage);
	}

	#call<T>(attempt: HookAttempt<T>, signal: AbortSignal | undefined): Promise<T> {
		return this.#settle(signal, options => callMediaHook(this.#ctx, this.#key, attempt, options));
	}

	/** Runs `attempt` with `account` only. */
	#as<T>(account: JobAccount, attempt: HookAttempt<T>, signal?: AbortSignal): Promise<T> {
		const key = accountResolver(this.#ctx.modelRegistry, this.provider, account);
		return callMediaHook(this.#ctx, key, attempt, { signal, isAuthError: isKeyRefusal });
	}

	/** Runs a step towards a new job with the account of the steps before, or any account when it is the first. */
	async #start<T>(attempt: HookAttempt<T>, options: HookCallOptions): Promise<T> {
		if (this.#account) return this.#as(this.#account, attempt, options.signal);
		const tracked = trackAccount(this.#ctx.modelRegistry, this.provider, this.#key);
		const result = await callMediaHook(this.#ctx, tracked.key, attempt, options);
		this.#account = tracked.account;
		return result;
	}

	/**
	 * Runs `attempt` with the account that started job `id`. When that is unknown, as after a restart, or gone, asks
	 * every account the session may use, without blocking one that does not know the job.
	 */
	#asOwner<T>(id: string, attempt: HookAttempt<T>, callerSignal: AbortSignal | undefined): Promise<T> {
		return this.#settle(callerSignal, async ({ signal }) => {
			const jobId = `${this.provider}/${this.#ownId(id)}`;
			const owner = this.#owners.get(jobId);
			let gone: "account" | "key" | undefined;
			if (owner) {
				try {
					return await this.#as(owner, attempt, signal);
				} catch (error) {
					if (error instanceof MissingApiKeyError) gone = "account";
					else if ("apiKey" in owner && !owner.command && isKeyRefusal(error)) gone = "key";
					else throw error;
					if (signal?.aborted) throw error;
				}
			}
			const { accounts, problem } = await this.#accounts(signal);
			let failure = problem;
			let unknown: unknown;
			for (const account of accounts) {
				try {
					const result = await this.#as(account, attempt, signal);
					this.#owners.set(jobId, account);
					return result;
				} catch (error) {
					if (signal?.aborted) throw error;
					// A key that is still set is only refused for now.
					if (gone === "key" && isSameAccount(account, owner!)) throw error;
					const status = hookErrorStatus(error);
					if (status === 401 || status === 403 || status === 404) unknown ??= error;
					else failure ??= error;
				}
			}
			if (failure !== undefined) throw failure;
			if (gone) throw new JobAccountGoneError(this.provider, jobId, gone);
			if (unknown === undefined) throw new MissingApiKeyError(this.provider);
			throw new MediaRefusal(
				`${this.provider}: ${renderError(unknown)} No account logged in here can reach job ${jobId}. If the account that started it was logged out, log in to it again.`,
				hookErrorStatus(unknown)!,
				undefined,
			);
		});
	}

	/**
	 * Everything that may have started a job of this provider, the credential of new requests first; `problem` says why
	 * that one cannot be had.
	 */
	async #accounts(signal: AbortSignal | undefined): Promise<{ accounts: JobAccount[]; problem?: unknown }> {
		const { modelRegistry: registry, sessionManager } = this.#ctx;
		const { credentials, sessions } = registry.authStorage;
		const sessionId = sessionManager.getSessionId();
		const accounts: JobAccount[] = [];
		const add = (account: JobAccount): void => {
			if (!accounts.some(known => isSameAccount(known, account))) accounts.push(account);
		};
		let problem: unknown;
		const current = trackAccount(registry, this.provider, this.#key);
		try {
			await current.key({ lastChance: false, error: undefined, signal });
			if (current.account) add(current.account);
		} catch (error) {
			if (signal?.aborted) throw error;
			if (!(error instanceof MissingApiKeyError)) problem = error;
		}
		for (const { id } of credentials.list(this.provider)) {
			if (sessions.permits(this.provider, sessionId, id)) add({ credentialId: id });
		}
		// A session limited to some logins permits no row that does not exist, and may use no other key.
		if (sessions.permits(this.provider, sessionId, -1)) {
			const configured = await registry.getConfiguredApiKey(this.provider);
			if (configured) add({ apiKey: configured, command: registry.hasCommandBackedApiKey(this.provider) });
			const env = getEnvApiKey(this.provider);
			if (env) add({ apiKey: env });
		}
		if (this.#jobs.keyless) add({ apiKey: kNoAuth });
		return { accounts, problem };
	}

	async #settle<T>(signal: AbortSignal | undefined, run: (options: HookCallOptions) => Promise<T>): Promise<T> {
		try {
			return await run({ signal: hookSignal(signal) });
		} catch (error) {
			if (signal?.aborted || error instanceof ToolError) throw error;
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
export function extensionClient(target: ExtensionTarget, ctx: MediaContext, jobId?: string): ExtensionMediaClient {
	const { provider, jobs } = target;
	const registry = ctx.modelRegistry;
	// The account that started a job can follow it, or say that it is gone, when nothing could start a new one.
	const started = jobId !== undefined && jobAccounts(registry.authStorage).has(jobId.trim());
	const reason = unavailableReason(
		provider,
		jobs,
		ctx.settings ?? globalSettings,
		registry,
		ctx.model,
		started || undefined,
	);
	if (reason) throw new ToolError(reason);
	return new ExtensionMediaClient(target, ctx);
}
