/**
 * Per-request plumbing shared by every auth-gateway route.
 *
 * A route module (`server.ts` chat/pi-native handlers, `routes/*.ts` for
 * judgments, images, speech, transcription, …) owns only its wire format:
 * parse the body, pick a model, call the pi-ai client, encode the reply.
 * Everything credential-shaped lives here so each route drives the same
 * broker-backed rotation policy and the same usage ledger.
 */
import { logger } from "@oh-my-pi/pi-utils";
import {
	type ApiKeyResolver,
	createOAuthProvenance,
	NO_AUTH_SENTINEL,
	type ResolvedApiKey,
	refreshReasonFor,
	resolveAfterRotation,
} from "../auth-retry";
import type { AuthApiKeyOptions, AuthStorage } from "../auth-storage";
import { classifyGatewayError, type GatewayErrorClassification } from "../error/gateway";
import { getProviderDefinition } from "../registry";
import {
	type Api,
	type AssistantMessageEventStream,
	type FetchImpl,
	type Model,
	type ServiceTier,
	serviceTierOffersByAccount,
	type Usage,
} from "../types";
import type { ClientUsageIdentity } from "../usage";
import type { AuthGatewayClientScope } from "./clients";
import type { AuthGatewayServerOptions } from "./types";

/** What a route knows about a request beyond the model id it names. */
export interface ModelResolveOptions {
	/**
	 * The api the route's wire format speaks natively (`anthropic-messages` for
	 * `/v1/messages`). A bare id served by several equally ranked providers
	 * prefers a model on this api.
	 */
	api?: Api;
	/**
	 * Models the caller may use. A bare id resolves to its best candidate this
	 * admits; a refused `provider/id` resolves to nothing, never to another
	 * provider's bare id spelled the same way.
	 */
	accepts?: (model: Model<Api>) => boolean;
}

/** Resolves a client-requested model id, `provider/id` or bare `id`, to the model a route dispatches to. */
export type ModelResolver = (modelId: string, options?: ModelResolveOptions) => Model<Api> | undefined;

/** What the gateway's routes need, whatever transport carries the requests. */
export interface AuthGatewayRouteOptions {
	/** Source of credentials: broker-backed for `serve`, the CLI's own for `stdio`. */
	storage: AuthStorage;
	/**
	 * Resolve a client-requested model id to a pi-ai Model. Caller supplies
	 * this from a ModelRegistry (lives in `coding-agent` to avoid an inverse
	 * dependency in `pi-ai`).
	 */
	resolveModel: ModelResolver;
	/** Optional supplier for the `/v1/models` and `/v1/pi/models` listings. Returns the full model array. */
	listModels?: () => Iterable<Model<Api>>;
	/** Providers the host does not serve; `/v1/usage` and `/v1/credentials/check` leave their accounts out. */
	excludeProviders?: ReadonlySet<string>;
	/** Upstream transport for every provider call; defaults to global `fetch`. Test seam. */
	fetch?: FetchImpl;
	/**
	 * Name the stored credential that served a translated inference response in
	 * `x-omp-credential-id`; on a stream, the one that produced the first output
	 * (see {@link ServedCredential}). It tells every client which account
	 * answered, so it is off by default. It controls only the header: pi-native
	 * bodies carry `credentialId` either way.
	 */
	exposeCredentialId?: boolean;
	/**
	 * The scoped client that sent this request, set per request by the HTTP
	 * server: it narrows `resolveModel` / `listModels`, and every credential
	 * lookup below resolves under its {@link AuthGatewayClientScope.credentialSessionId}.
	 */
	client?: AuthGatewayClientScope;
}

/** The route options a request's credential lookups read. */
export type AuthGatewayCredentialOptions = Pick<AuthGatewayRouteOptions, "storage" | "client">;

/** The HTTP server's options: the routes' plus its listener and inbound auth. */
export interface AuthGatewayBootOptions extends AuthGatewayServerOptions, AuthGatewayRouteOptions {}

/**
 * The client's own session key, or `undefined` when it sent none. A blank key
 * counts as none: honouring it would collapse every caller that sends an empty
 * key into one shared credential-sticky, prefix-cache and provider-session
 * bucket.
 */
export function normalizeClientSessionKey(clientKey: string | undefined): string | undefined {
	return clientKey !== undefined && clientKey.trim().length > 0 ? clientKey : undefined;
}

/**
 * Stable identity of the account a request's credential belongs to.
 *
 * `markUsageLimitReached` and the auth-retry resolver switch a session to a
 * sibling credential, so the provider state retained for that session can
 * outlive the account that taught it. A stored credential keeps its durable
 * row id across token refreshes — fingerprinting the bearer instead would look
 * like a rotation every time a token refreshes and discard the retained
 * lessons for nothing. The id comes from the selection itself, not the
 * session's current pin, which a concurrent request on the same session may
 * have moved. Unstored keys fall back to a hash of the key, never the key
 * itself: this value is held for the lifetime of the entry.
 */
export function resolveGatewayAccount(resolved: ResolvedApiKey): string {
	if (resolved.credentialId !== undefined) return `credential:${resolved.credentialId}`;
	return `key:${Bun.hash(resolved.apiKey).toString(36)}`;
}

/**
 * How long a streaming response holds its headers for the serving credential.
 * Matches the keepalive interval of the SSE encoders that send one: no
 * keepalive can go out until the headers have.
 */
const SERVED_CREDENTIAL_HOLD_MS = 15_000;

/**
 * Follows which credential served one gateway request, for the opt-in
 * `x-omp-credential-id` header. The credential a request starts on is not
 * enough: the retry drivers may rotate to a sibling before one answers.
 *
 * On a streamed response the header names the credential that produced the
 * first output. A turn the gateway continues after cutting a reasoning loop
 * may be finished by another one, after the headers were sent.
 */
export class ServedCredential {
	#served: { credentialId: number | undefined } | undefined;
	#wake: (() => void) | undefined;

	/** `resolver`, reporting here which of its credentials served. */
	track(resolver: ApiKeyResolver): ApiKeyResolver {
		return async ctx => {
			const resolved = await resolver(ctx);
			if (typeof resolved !== "object") return resolved;
			return { ...resolved, onServed: () => this.#record(resolved.credentialId) };
		};
	}

	#record(credentialId: number | undefined): void {
		// Chunks of a split judgment, or a turn continued after a reasoning loop,
		// may be served by different credentials: no single id is true of those.
		const same = this.#served === undefined || this.#served.credentialId === credentialId;
		this.#served = { credentialId: same ? credentialId : undefined };
		this.#wake?.();
	}

	/** The credential that served so far; `undefined` when none did, it has no id, or several did. */
	get credentialId(): number | undefined {
		return this.#served?.credentialId;
	}

	/**
	 * Wait until a credential produced the stream's first output, so its headers
	 * can name it. Gives up when the turn ends without any or after
	 * {@link SERVED_CREDENTIAL_HOLD_MS}; the header is then left out.
	 */
	async waitForStream(events: AssistantMessageEventStream): Promise<void> {
		if (this.#served) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#wake = resolve;
		const timer = setTimeout(resolve, SERVED_CREDENTIAL_HOLD_MS);
		events.result().then(
			() => resolve(),
			() => resolve(),
		);
		await promise;
		clearTimeout(timer);
	}
}

/** The request's {@link ServedCredential}, or `undefined` while the header is off. */
export function trackServedCredential(
	opts: Pick<AuthGatewayRouteOptions, "exposeCredentialId">,
): ServedCredential | undefined {
	return opts.exposeCredentialId ? new ServedCredential() : undefined;
}

/** Who sent a request and which stored credential it started on, for the `auth-gateway request` log line. */
export function gatewayRequestLogFields(
	opts: AuthGatewayCredentialOptions,
	resolved: ResolvedApiKey,
): { client?: string; credentialId?: number } {
	const fields: { client?: string; credentialId?: number } = {};
	if (opts.client) fields.client = opts.client.name;
	if (resolved.credentialId !== undefined) fields.credentialId = resolved.credentialId;
	return fields;
}

/**
 * Resolve the credential for one request from broker-backed storage.
 *
 * pi-ai clients never consult `AuthStorage`; the gateway resolves the bearer
 * and its OAuth identity together (refreshing through the broker when needed).
 * Keep this selection snapshot intact even if another request replaces the
 * stored token before dispatch. Storage failures map through
 * {@link classifyGatewayError}; a provider without any credential is a 401
 * unless its catalog policy allows keyless requests. `serviceTier` is the tier
 * the request asks for, so the credential is one that offers it when any does.
 * A scoped client's tier is ignored: it is dropped upstream, so it must not pick
 * who pays either.
 */
export async function resolveGatewayApiKey(
	opts: AuthGatewayCredentialOptions,
	model: Model<Api>,
	sessionId: string,
	signal: AbortSignal,
	peer: string,
	serviceTier?: ServiceTier,
): Promise<ResolvedApiKey | GatewayErrorClassification> {
	const tier = opts.client === undefined ? serviceTier : undefined;
	return resolveGatewayProviderKey(opts, model.provider, sessionId, peer, modelKeyOptions(model, signal, tier));
}

/**
 * {@link resolveGatewayApiKey} for a route that names a provider rather than a
 * model (a service the provider's login authorizes). `keyOptions` carries the
 * request's abort signal.
 */
export async function resolveGatewayProviderKey(
	opts: AuthGatewayCredentialOptions,
	provider: string,
	sessionId: string,
	peer: string,
	keyOptions: AuthApiKeyOptions,
): Promise<ResolvedApiKey | GatewayErrorClassification> {
	let apiKey: ResolvedApiKey | undefined;
	try {
		apiKey = await opts.storage.keys.getWithCredential(
			provider,
			gatewayCredentialSessionId(opts, provider, sessionId),
			keyOptions,
		);
	} catch (error) {
		const classified = classifyGatewayError(error);
		logger.warn("auth-gateway getApiKey threw", { provider, peer, error: classified.message });
		return classified;
	}
	if (apiKey) return apiKey;
	if (getProviderDefinition(provider)?.allowsMissingApiKey) return { apiKey: NO_AUTH_SENTINEL };
	return {
		status: 401,
		type: "authentication_error",
		message: `No credential available for provider ${provider}`,
	};
}

/**
 * Step (c) for a gateway request: hand the failure to
 * {@link AuthStorage.limits.rotate}, the same policy local resolvers use. It
 * blocks a usage-limited credential until its reset, blocks only the requested
 * model after a model-entitlement denial, blocks an account-policy denial
 * without suspecting the credential, and invalidates hard auth failures.
 * The next `getWithCredential` result (sticky on the same `sessionId`) lets the
 * client retry the pre-emit failure; `undefined` surfaces the original error.
 */
async function refreshGatewayApiKeyAfterAuthError(
	storage: AuthStorage,
	model: Model<Api>,
	sessionId: string,
	provider: string,
	oldKey: string,
	error: unknown,
	signal: AbortSignal,
	format: string,
	peer: string,
	serviceTier: ServiceTier | undefined,
	onRotation: ((siblingRetryAtMs: number | undefined) => void) | undefined,
): Promise<ResolvedApiKey | undefined> {
	const rotation = await storage.limits.rotate(provider, sessionId, {
		error,
		modelId: model.id,
		baseUrl: model.baseUrl,
		apiKey: oldKey,
		signal,
	});
	onRotation?.(rotation.retryAtMs);
	logger.debug("auth-gateway rotated credential after provider error", {
		format,
		provider,
		peer,
		modelId: model.id,
		switched: rotation.switched,
		afterSiblingWait: rotation.afterSiblingWait,
		error: error instanceof Error ? error.message : String(error),
	});
	return resolveAfterRotation(rotation, error, () =>
		storage.keys.getWithCredential(provider, sessionId, modelKeyOptions(model, signal, serviceTier)),
	);
}

/**
 * Model-scoped key options: usage ranking by model id, routing to accounts
 * discovery saw serve it, and a preference for those offering `serviceTier`.
 */
function modelKeyOptions(model: Model<Api>, signal: AbortSignal, serviceTier?: ServiceTier): AuthApiKeyOptions {
	return {
		modelId: model.id,
		accountIds: model.accountAccess && Object.keys(model.accountAccess),
		serviceTier,
		serviceTierAccounts: serviceTierOffersByAccount(model, serviceTier),
		signal,
	};
}

/**
 * Build the {@link ApiKeyResolver} handed to a pi-ai client for a gateway
 * request. Drives the central a/b/c auth-retry policy server-side:
 *
 * - initial resolve → the credential already resolved for this request.
 * - step (b) `!lastChance` → force-refresh the SAME session-sticky credential
 *   (a peer/broker may have rotated its token out from under our cached copy).
 * - step (c) `lastChance` → {@link refreshGatewayApiKeyAfterAuthError} rotates
 *   to a sibling through `limits.rotate`.
 *
 * `lastKey` tracks the most recent bearer so the switch step invalidates the
 * credential that actually failed; a retry context's `previousKey` wins, since
 * concurrent operations sharing one resolver (split judgment chunks) each know
 * the bearer they sent. Every step resolves under the scoped client's
 * credential session when `opts.client` binds the provider, so refresh,
 * blocking and sibling rotation stay inside its accounts. `onResolvedKey`
 * observes every rotation; routes that retain provider session state use it
 * to re-key the account lease, one-shot routes omit it. `served` learns which
 * credential answered. `onRotation` receives every step (c)'s
 * `CredentialRotation.retryAtMs`.
 */
export function buildGatewayApiKeyResolver(
	opts: AuthGatewayCredentialOptions,
	model: Model<Api>,
	sessionId: string,
	initialKey: ResolvedApiKey,
	requestSignal: AbortSignal,
	format: string,
	peer: string,
	served?: ServedCredential,
	onResolvedKey?: (resolved: ResolvedApiKey) => void,
	onRotation?: (siblingRetryAtMs: number | undefined) => void,
): ApiKeyResolver {
	const { storage } = opts;
	let lastKey = initialKey.apiKey;
	// One resolver serves many requests, and they fail out of order, so the
	// token a 401 rejected is looked up from the bearer that request sent.
	const provenance = createOAuthProvenance();
	provenance.record(initialKey);
	const resolver: ApiKeyResolver = async ({ lastChance, error, signal, previousKey, serviceTier }) => {
		if (initialKey.apiKey === NO_AUTH_SENTINEL && initialKey.credentialId === undefined) {
			return error === undefined ? initialKey : undefined;
		}
		const sig = signal ?? requestSignal;
		// Only the bearer the failed request actually sent names the rejected
		// token; a caller that cannot report it keeps the previous behaviour.
		const rejectedAccessToken = provenance.accessFor(previousKey);
		if (error === undefined) {
			lastKey = initialKey.apiKey;
			return initialKey;
		}
		if (!lastChance) {
			const refreshed = await storage.keys.getWithCredential(
				model.provider,
				gatewayCredentialSessionId(opts, model.provider, sessionId),
				{
					...modelKeyOptions(model, sig, serviceTier),
					forceRefresh: true,
					refreshReason: refreshReasonFor(error),
					rejectedAccessToken,
				},
			);
			provenance.record(refreshed);
			lastKey = refreshed?.apiKey ?? lastKey;
			if (refreshed) onResolvedKey?.(refreshed);
			return refreshed;
		}
		const next = await refreshGatewayApiKeyAfterAuthError(
			storage,
			model,
			gatewayCredentialSessionId(opts, model.provider, sessionId),
			model.provider,
			previousKey ?? lastKey,
			error,
			sig,
			format,
			peer,
			serviceTier,
			onRotation,
		);
		provenance.record(next);
		lastKey = next?.apiKey ?? lastKey;
		if (next) onResolvedKey?.(next);
		return next;
	};
	return served ? served.track(resolver) : resolver;
}

/**
 * The session a request's credential lookup resolves under: a scoped client's
 * own restricted session for a provider it binds. Asked on every lookup, not
 * once per request, so a retry after the client's restriction is lifted fails
 * instead of resolving unrestricted.
 */
function gatewayCredentialSessionId(opts: AuthGatewayCredentialOptions, provider: string, sessionId: string): string {
	return opts.client?.credentialSessionId(provider, sessionId) ?? sessionId;
}

/**
 * Attribute one settled upstream request to the originating client via the
 * broker's observed-usage channel (`AuthStorage.usage.observe`, batched
 * by the remote store). Error/aborted turns still record — the provider
 * billed whatever tokens the partial turn consumed; zero-usage results
 * (pre-flight failures) are skipped. `at` defaults to now.
 */
export function recordGatewayUsage(
	storage: AuthStorage,
	model: Model<Api>,
	client: ClientUsageIdentity,
	usage: Usage,
	at?: number,
): void {
	if (usage.input + usage.output + usage.cacheRead + usage.cacheWrite === 0) return;
	storage.usage.observe({
		provider: model.provider,
		model: model.id,
		at,
		usage: { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite },
		costUsd: usage.cost.total,
		client,
	});
}
