/**
 * Worker-thread halves of the auth bridge: an {@link AuthStorageBackend} whose
 * every namespace call runs on the main thread's `AuthStorage`, and proxies of
 * the main thread's Anthropic slow-mode lanes.
 *
 * Synchronous API methods block on the main thread (`callSync`), async ones
 * `call`, and fire-and-forget mutators `notify` (ordered before any later call
 * on the link). Sync callbacks the main thread would have to invoke are
 * evaluated here first and sent as data (see `./auth-protocol`).
 */
import type {
	AnthropicSlowModeFailure,
	AnthropicSlowModeRetry,
	AnthropicSlowModeSignal,
	AuthCredentialStore,
	AuthSource,
	AuthSourceOptions,
	AuthStorage,
	AuthStorageBackend,
	BlocksApi,
	CheckCredentialsOptions,
	CredentialDisabledEvent,
	CredentialHealthResult,
	CredentialsApi,
	HealthApi,
	KeysApi,
	LimitsApi,
	ListResetCreditsOptions,
	OAuthAccountIdentity,
	OAuthApi,
	OAuthCredential,
	OAuthLoginController,
	OAuthLoginIdentity,
	OAuthProviderId,
	Provider,
	RedeemResetCreditOptions,
	ResetCreditAccountStatus,
	ResetCreditRedeemOutcome,
	ResetsApi,
	SessionRestrictionLease,
	SessionsApi,
	StoredOAuthRefreshOptions,
	StoredOAuthRefreshResult,
	UsageApi,
	UsageProvider,
	UsageReport,
} from "@oh-my-pi/pi-ai";
import { DEFAULT_USAGE_PROVIDERS } from "@oh-my-pi/pi-ai/usage/registry";
import {
	type AnthropicSlowModeAvailability,
	type AnthropicSlowModeEndReason,
	type AnthropicSlowModeHookOptions,
	type AnthropicSlowModeLane,
	type AnthropicSlowModeLanes,
	usageLimitStateExpiresAtMs,
} from "../../session/anthropic-slow-mode";
import type { UsageLimitState } from "../../session/usage-limit";
import { type RemoteObject, remoteClass, RpcClosedError } from "../rpc";
import type {
	AuthStorageProtocol,
	BaseUrlTable,
	InheritTable,
	ProviderAuthAvailability,
	SlowModeLaneProtocol,
	SlowModeLanesProtocol,
	WireSlowModeHookOptions,
} from "./auth-protocol";

type AuthRemote = RemoteObject<AuthStorageProtocol>;

/**
 * Wrap a main-thread unsubscribe (sync via `rpcSync`): idempotent, and a no-op
 * once the link is closed, because closing dropped the subscription with it.
 */
function remoteUnsubscribe(unsubscribe: () => void): () => void {
	let active = true;
	return () => {
		if (!active) return;
		active = false;
		try {
			unsubscribe();
		} catch (error) {
			if (!(error instanceof RpcClosedError)) throw error;
		}
	};
}

/**
 * Main's auth state of every provider it reports (bundled ones, stored ones, and those asked
 * about here), fetched in one blocking call on first use and kept until it may have changed:
 * a credential generation bump on main, an override set through this worker, a model
 * registry mirror batch, or a new run here ({@link invalidateRemoteAuthAvailability}).
 * Catalog availability asks `keys.source`/`keys.keyless` for every provider of the catalog,
 * and sync callbacks need a provider domain, so one call each would cost a round trip apiece.
 * A provider the table lacks costs one small call for its own entry, kept with the table.
 */
class RemoteAuthAvailability {
	readonly #remote: AuthRemote;
	#table: Map<string, ProviderAuthAvailability> | undefined;
	/** `keys.source` answers for the non-default `env` modes, by `${env}:${provider}`, dropped with the table. */
	readonly #otherSources = new Map<string, AuthSource | undefined>();
	/** Providers that missed the table here; every fetch includes them. */
	readonly #askedProviders = new Set<string>();
	#watchingGenerations = false;

	constructor(remote: AuthRemote) {
		this.#remote = remote;
	}

	/** Drop the table; the next read refetches it. */
	invalidate(): void {
		this.#table = undefined;
		this.#otherSources.clear();
	}

	/** `keys.source(provider, { env })`: the table answers the default mode, other modes cost one call each. */
	source(provider: string, env: NonNullable<AuthSourceOptions["env"]>): AuthSource | undefined {
		if (env === "dedicated") return this.of(provider).source;
		const key = `${env}:${provider}`;
		if (this.#otherSources.has(key)) return this.#otherSources.get(key);
		this.#watchGenerations();
		const source = this.#remote.callSync("keys.source", provider, { env });
		this.#otherSources.set(key, source);
		return source;
	}

	/** `provider`'s entry, asking main about it when the table lacks it. */
	of(provider: string): ProviderAuthAvailability {
		const table = this.#table;
		const cached = table?.get(provider);
		if (cached) return cached;
		this.#askedProviders.add(provider);
		if (table) {
			// A catalog pass meets the providers missing from the table one by one; rebuilding the
			// whole table for each cost main a pass over every provider apiece.
			const entry = this.#remote.callSync("keys.availabilityOf", provider);
			table.set(provider, entry);
			return entry;
		}
		const entry = this.#fetch().get(provider);
		if (!entry) throw new Error(`keys.availability omitted the requested provider ${provider}`);
		return entry;
	}

	/** Every provider in the table: a superset of those with stored credentials. */
	providers(): Iterable<string> {
		return (this.#table ?? this.#fetch()).keys();
	}

	#watchGenerations(): void {
		if (this.#watchingGenerations) return;
		this.#watchingGenerations = true;
		// Lives as long as the worker's view of this storage; the link closing drops it.
		this.#remote.callSync("credentials.onGeneration", () => this.invalidate());
	}

	#fetch(): Map<string, ProviderAuthAvailability> {
		this.#watchGenerations();
		const wire = this.#remote.callSync("keys.availability", [...this.#askedProviders]);
		const table = new Map<string, ProviderAuthAvailability>();
		for (const name in wire) table.set(name, wire[name]);
		this.#table = table;
		return table;
	}
}

/** Providers a main-thread pass may ask a `baseUrlResolver` about: stored ones, built-in usage endpoints, `extra`. */
function resolverDomain(availability: RemoteAuthAvailability, extra?: string): Set<string> {
	const providers = new Set(availability.providers());
	for (const usageProvider of DEFAULT_USAGE_PROVIDERS) providers.add(usageProvider.id);
	if (extra !== undefined) providers.add(extra);
	return providers;
}

/** Evaluate a sync `baseUrlResolver` here so the main thread reads data instead of calling back. */
function baseUrlTable(
	availability: RemoteAuthAvailability,
	resolver: ((provider: Provider) => string | undefined) | undefined,
	extra?: string,
): BaseUrlTable | undefined {
	if (!resolver) return undefined;
	const table: BaseUrlTable = {};
	for (const provider of resolverDomain(availability, extra)) {
		const baseUrl = resolver(provider);
		if (baseUrl !== undefined) table[provider] = baseUrl;
	}
	return table;
}

class RemoteCredentials
	extends remoteClass<AuthStorageProtocol>()(
		{
			generation: "get",
			reload: "call",
			poll: "call",
			revalidate: "call",
			get: "callSync",
			all: "callSync",
			list: "callSync",
			has: "callSync",
			hasOAuth: "callSync",
			hasSubscription: "callSync",
			getOAuth: "callSync",
			set: "call",
			upsert: "call",
			remove: "call",
			removeById: "call",
			disable: "call",
			disableIfWireMatches: "callSync",
			listDisabled: "call",
			snapshot: "callSync",
		},
		"credentials.",
	)
	implements CredentialsApi
{
	readonly #remote: AuthRemote;

	constructor(remote: AuthRemote) {
		super(remote);
		this.#remote = remote;
	}

	onGeneration(listener: (generation: number) => void): () => void {
		return remoteUnsubscribe(this.#remote.callSync("credentials.onGeneration", listener));
	}
	onDisabled(listener: (event: CredentialDisabledEvent) => void | Promise<void>): () => void {
		return remoteUnsubscribe(this.#remote.callSync("credentials.onDisabled", listener));
	}
	/** A source polls on its own timers; only main's `AuthStorage`, which workers resolve keys through, holds one. */
	setSource(provider: string): void {
		throw new Error(`Credential source for ${provider} must be registered on the main thread, not a subagent worker`);
	}
	removeSource(provider: string): void {
		throw new Error(`Credential source for ${provider} lives on the main thread, not a subagent worker`);
	}
}

/** Keys namespace of a worker `AuthStorage`; `source` and `keyless` read {@link RemoteAuthAvailability}. */
class RemoteKeys
	extends remoteClass<AuthStorageProtocol>()(
		{
			get: "call",
			prefetchUsage: "call",
			getWithCredential: "call",
			peek: "call",
			describe: "callSync",
			setResolver: "notify",
			resolver: "callSync",
		},
		"keys.",
	)
	implements KeysApi
{
	readonly #remote: AuthRemote;
	readonly #availability: RemoteAuthAvailability;

	constructor(remote: AuthRemote, availability: RemoteAuthAvailability) {
		super(remote);
		this.#remote = remote;
		this.#availability = availability;
	}

	/** Drop the cached auth availability; the next read refetches it from main. */
	invalidate(): void {
		this.#availability.invalidate();
	}

	source(provider: string, options?: AuthSourceOptions): AuthSource | undefined {
		return this.#availability.source(provider, options?.env ?? "dedicated");
	}
	/**
	 * The owner's own `keys.currentSource` kind, read fresh on every call. The availability table
	 * stays stale after an owner-side `setRuntime`, and a worker that classified the table's
	 * `source` itself would also count an empty override as a runtime key, so neither is read here.
	 */
	currentSource(provider: string, options?: AuthSourceOptions): AuthSource | undefined {
		const kind = this.#remote.callSync("keys.availabilityOf", provider).currentSourceKind;
		if (kind === undefined) return undefined;
		if (kind === "env") return this.#availability.source(provider, options?.env ?? "dedicated");
		return { kind, concrete: true };
	}
	keyless(provider: string): boolean {
		return this.#availability.of(provider).keyless;
	}
	setRuntime(provider: string, apiKey: string): void {
		this.invalidate();
		this.#remote.notify("keys.setRuntime", provider, apiKey);
	}
	removeRuntime(provider: string): void {
		this.invalidate();
		this.#remote.notify("keys.removeRuntime", provider);
	}
	setConfig(provider: string, apiKeyConfig: string, options?: { fallback?: boolean }): void {
		this.invalidate();
		this.#remote.notify("keys.setConfig", provider, apiKeyConfig, options);
	}
	removeConfig(provider: string): void {
		this.invalidate();
		this.#remote.notify("keys.removeConfig", provider);
	}
	clearConfig(): void {
		this.invalidate();
		this.#remote.notify("keys.clearConfig");
	}
}

class RemoteOAuth
	extends remoteClass<AuthStorageProtocol>()(
		{
			access: "call",
			accessAll: "call",
			accessById: "call",
			accounts: "callSync",
			policy: "callSync",
			refresh: "call",
			signOut: "call",
		},
		"oauth.",
	)
	implements OAuthApi
{
	readonly #remote: AuthRemote;
	readonly #availability: RemoteAuthAvailability;

	constructor(remote: AuthRemote, availability: RemoteAuthAvailability) {
		super(remote);
		this.#remote = remote;
		this.#availability = availability;
	}

	async login(provider: OAuthProviderId, ctrl: OAuthLoginController): Promise<OAuthLoginIdentity | undefined> {
		// A fetch override answers with `Response` objects, which cannot cross threads.
		if (ctrl.fetch) throw new Error("OAuth login with a custom fetch must run on the main thread");
		return this.#remote.call("oauth.login", provider, ctrl);
	}
	identity(provider: string, sessionId?: string): OAuthAccountIdentity | undefined {
		// Read once per assistant turn; without a stored OAuth credential main answers `undefined`.
		if (!this.#availability.of(provider).oauth) return undefined;
		return this.#remote.callSync("oauth.identity", provider, sessionId);
	}
	/**
	 * Refused: the refresher calls `credentialFromRow`, `canRefresh`, and the other
	 * hooks synchronously on the thread that owns the store, and a worker's
	 * functions answer the main thread only asynchronously.
	 */
	async refreshStored<T extends OAuthCredential = OAuthCredential>(
		provider: string,
		_options: StoredOAuthRefreshOptions<T>,
	): Promise<StoredOAuthRefreshResult<T>> {
		throw new Error(
			`oauth.refreshStored(${provider}) takes synchronous hooks and must run on the main thread, not a subagent worker`,
		);
	}
}

/** Worker-side record of one `sessions.restrict` lease; the main thread holds the real lease. */
interface RemoteLease {
	readonly id: number;
	readonly provider: string;
	readonly sessionId: string;
}

class RemoteSessions
	extends remoteClass<AuthStorageProtocol>()(
		{ pin: "callSync", permits: "callSync", release: "callSync" },
		"sessions.",
	)
	implements SessionsApi
{
	readonly #remote: AuthRemote;
	readonly #availability: RemoteAuthAvailability;
	readonly #leases = new Map<SessionRestrictionLease, RemoteLease>();

	constructor(remote: AuthRemote, availability: RemoteAuthAvailability) {
		super(remote);
		this.#remote = remote;
		this.#availability = availability;
	}

	inherit(
		sourceSessionId: string,
		targetSessionId: string,
		include?: (provider: string, explicit: boolean) => boolean,
	): number {
		let table: InheritTable | undefined;
		if (include) {
			table = {};
			// Main consults the table for stored providers only; the availability domain covers them.
			for (const provider of this.#availability.providers()) {
				table[provider] = [include(provider, false), include(provider, true)];
			}
		}
		return this.#remote.callSync("sessions.inherit", sourceSessionId, targetSessionId, table);
	}
	restrict(provider: string, sessionId: string, identityKeys: readonly string[]): SessionRestrictionLease {
		const id = this.#remote.callSync("sessions.restrict", provider, sessionId, identityKeys);
		const lease: SessionRestrictionLease = Symbol(`restrict:${provider}:${sessionId}`);
		this.#leases.set(lease, { id, provider, sessionId });
		return lease;
	}
	unrestrict(provider: string, sessionId: string, lease: SessionRestrictionLease): void {
		const entry = this.#leases.get(lease);
		if (!entry) return;
		// Mirrors the main side: a call naming another session leaves the lease usable.
		if (entry.provider === provider && entry.sessionId === sessionId) this.#leases.delete(lease);
		this.#remote.notify("sessions.unrestrict", provider, sessionId, entry.id);
	}
}

/** Main-owned usage accounting, including ordered writes that don't need a reply. */
export class RemoteUsage
	extends remoteClass<AuthStorageProtocol>()(
		{
			invalidate: "call",
			history: "callSync",
			observe: "notify",
			recordClient: "callSync",
			clientSummary: "callSync",
			providerFor: "callSync",
			authRejection: "callSync",
			reportingModelIds: "callSync",
			setRefreshInterval: "notify",
			removeProvider: "notify",
		},
		"usage.",
	)
	implements UsageApi
{
	readonly #remote: AuthRemote;
	readonly #availability: RemoteAuthAvailability;

	constructor(remote: AuthRemote, availability: RemoteAuthAvailability) {
		super(remote);
		this.#remote = remote;
		this.#availability = availability;
	}

	reports(options?: Parameters<UsageApi["reports"]>[0]): Promise<UsageReport[] | null> {
		return this.#remote.call("usage.reports", {
			provider: options?.provider,
			background: options?.background,
			signal: options?.signal,
			baseUrls: baseUrlTable(this.#availability, options?.baseUrlResolver, options?.provider),
		});
	}
	ingestHeaders(
		provider: Provider,
		headers: Record<string, string>,
		options?: { sessionId?: string; baseUrl?: string; responseStatus?: number },
	): boolean {
		// Once per response; without a stored OAuth credential main ingests nothing.
		if (!this.#availability.of(provider).oauth) return false;
		return this.#remote.callSync("usage.ingestHeaders", provider, headers, options);
	}

	/** Record response limits before later calls on this link, without blocking on the write. */
	recordHeaders(
		provider: Provider,
		headers: Record<string, string>,
		options: { sessionId?: string; baseUrl?: string; responseStatus: number },
	): void {
		if (this.#availability.of(provider).oauth) this.#remote.notify("usage.ingestHeaders", provider, headers, options);
	}
	setProvider(provider: Provider, usageProvider: UsageProvider, apiKey?: string): void {
		assertWorkerUsageProvider(provider, usageProvider);
		this.#remote.notify("usage.setProvider", provider, usageProvider, apiKey);
	}
	replaceConfiguredProviders(providers: ReadonlyMap<Provider, UsageProvider>): void {
		for (const [provider, usageProvider] of providers) assertWorkerUsageProvider(provider, usageProvider);
		this.#remote.notify("usage.replaceConfiguredProviders", [...providers]);
	}
}

/** The main thread calls these hooks synchronously while ranking and ingesting headers. */
function assertWorkerUsageProvider(provider: Provider, usageProvider: UsageProvider): void {
	if (usageProvider.parseRateLimitHeaders || usageProvider.supports) {
		throw new Error(
			`Usage provider ${provider} has synchronous hooks and must be registered on the main thread, not a subagent worker`,
		);
	}
}

class RemoteHealth extends remoteClass<AuthStorageProtocol>()({ model: "call" }, "health.") implements HealthApi {
	readonly #remote: AuthRemote;
	readonly #availability: RemoteAuthAvailability;

	constructor(remote: AuthRemote, availability: RemoteAuthAvailability) {
		super(remote);
		this.#remote = remote;
		this.#availability = availability;
	}

	check(options?: CheckCredentialsOptions): Promise<CredentialHealthResult[]> {
		if (!options) return this.#remote.call("health.check", undefined);
		const { baseUrlResolver, ...rest } = options;
		return this.#remote.call("health.check", {
			...rest,
			baseUrls: baseUrlTable(this.#availability, baseUrlResolver),
		});
	}
}

class RemoteLimits
	extends remoteClass<AuthStorageProtocol>()(
		{
			credentialBlocks: "callSync",
			markReached: "call",
			rotate: "call",
			markServiceTierUnavailable: "call",
			rearmServiceTier: "call",
			invalidateMatching: "call",
		},
		"limits.",
	)
	implements LimitsApi {}

class RemoteResets implements ResetsApi {
	readonly #remote: AuthRemote;
	readonly #availability: RemoteAuthAvailability;

	constructor(remote: AuthRemote, availability: RemoteAuthAvailability) {
		this.#remote = remote;
		this.#availability = availability;
	}

	list(options?: ListResetCreditsOptions): Promise<ResetCreditAccountStatus[]> {
		if (!options) return this.#remote.call("resets.list", undefined);
		const { baseUrlResolver, ...rest } = options;
		return this.#remote.call("resets.list", {
			...rest,
			baseUrls: baseUrlTable(this.#availability, baseUrlResolver, options.provider),
		});
	}
	redeem(options: RedeemResetCreditOptions): Promise<ResetCreditRedeemOutcome> {
		const { baseUrlResolver, ...rest } = options;
		return this.#remote.call("resets.redeem", {
			...rest,
			baseUrls: baseUrlTable(this.#availability, baseUrlResolver, options.target.provider),
		});
	}
}

class RemoteBlocks
	extends remoteClass<AuthStorageProtocol>()(
		{ list: "callSync", upsert: "notify", delete: "notify", deleteAll: "notify" },
		"blocks.",
	)
	implements BlocksApi {}

/**
 * Backend of a worker thread's `AuthStorage`: every namespace runs on the main
 * thread's instance, so pins, restrictions, refresh single-flight, round-robin,
 * and block/usage caches have one owner. The store's lifetime belongs to the
 * main thread: {@link replaceStore} is refused and {@link close} is a no-op.
 */
export class RemoteAuthStorageBackend
	extends remoteClass<AuthStorageProtocol>()({ setAccountPolicies: "callSync" })
	implements AuthStorageBackend
{
	readonly credentials: CredentialsApi;
	readonly keys: KeysApi;
	readonly oauth: OAuthApi;
	readonly sessions: SessionsApi;
	readonly usage: UsageApi;
	readonly health: HealthApi;
	readonly limits: LimitsApi;
	readonly resets: ResetsApi;
	readonly blocks: BlocksApi;

	constructor(remote: AuthRemote) {
		super(remote);
		const availability = new RemoteAuthAvailability(remote);
		this.credentials = new RemoteCredentials(remote);
		this.keys = new RemoteKeys(remote, availability);
		this.oauth = new RemoteOAuth(remote, availability);
		this.sessions = new RemoteSessions(remote, availability);
		this.usage = new RemoteUsage(remote, availability);
		this.health = new RemoteHealth(remote, availability);
		this.limits = new RemoteLimits(remote);
		this.resets = new RemoteResets(remote, availability);
		this.blocks = new RemoteBlocks(remote);
	}

	async replaceStore(store: AuthCredentialStore): Promise<void> {
		// Contract on failure: the offered store is closed, the current one stays active.
		store.close();
		throw new Error("AuthStorage.replaceStore must run on the main thread, which owns the credential store");
	}

	close(): void {
		// The main thread owns the store; a worker dropping its view must not close it.
	}
}

/**
 * Drop the worker-side auth availability table of `storage` (a worker `AuthStorage`; any other
 * is left alone), so its next `keys.source`/`keys.keyless` reads main's current state.
 */
export function invalidateRemoteAuthAvailability(storage: AuthStorage): void {
	const keys = storage.keys;
	if (keys instanceof RemoteKeys) keys.invalidate();
}

/** Worker proxy of the main thread's lane registry. */
export class RemoteSlowModeLanes
	extends remoteClass<SlowModeLanesProtocol>()({
		/** The main thread's lane for `key` (a {@link RemoteSlowModeLane}). */
		lane: "callSync",
	})
	implements Pick<AnthropicSlowModeLanes, "lane"> {}

/** Read the per-call `lowPriority()` here: the main thread cannot call back synchronously. */
function wireHookOptions(options: AnthropicSlowModeHookOptions): WireSlowModeHookOptions {
	return {
		lowPriority: options.lowPriority?.() ?? true,
		canAutoAccept: options.canAutoAccept,
		notify: options.notify,
	};
}

/**
 * Worker proxy of one main-thread slow-mode lane controller.
 *
 * {@link status} (read on every session publish for the status-line label) answers
 * from its last main read until main reports a change (`onStatusChange`, subscribed on
 * the first read), this thread changes the lane, or the answer lapses by time
 * ({@link usageLimitStateExpiresAtMs}). Main's notice arrives asynchronously, so a change
 * another thread makes shows here one message later.
 */
export class RemoteSlowModeLane
	extends remoteClass<SlowModeLaneProtocol>()({
		isActive: "callSync",
		activeResetsAtSec: "callSync",
		allowanceLeftPercent: "callSync",
		wrapUpHintKey: "callSync",
		availability: "callSync",
	})
	implements AnthropicSlowModeLane
{
	readonly #remote: RemoteObject<SlowModeLaneProtocol>;
	/** Last `status()` main answered per `lowPriority` flag, with when it lapses. */
	readonly #status = new Map<boolean, { state: UsageLimitState | undefined; expiresAtMs: number }>();
	#watching = false;

	constructor(remote: RemoteObject<SlowModeLaneProtocol>) {
		super(remote);
		this.#remote = remote;
	}

	status(now?: number, lowPriority = true): UsageLimitState | undefined {
		if (now !== undefined) return this.#remote.callSync("status", now, lowPriority);
		if (!this.#watching) {
			this.#watching = true;
			// Lanes live as long as the worker; main drops the subscription when it exits.
			this.#remote.callSync("onStatusChange", () => this.#status.clear());
		}
		const cached = this.#status.get(lowPriority);
		if (cached && Date.now() < cached.expiresAtMs) return cached.state;
		const state = this.#remote.callSync("status", undefined, lowPriority);
		this.#status.set(lowPriority, { state, expiresAtMs: usageLimitStateExpiresAtMs(state) });
		return state;
	}

	// Changes made from this thread drop the cached status first: the next read, ordered
	// after the change on the link, sees it without waiting for main's notice.
	accept(now?: number): AnthropicSlowModeAvailability {
		this.#status.clear();
		return this.#remote.callSync("accept", now);
	}
	stop(reason: AnthropicSlowModeEndReason, now?: number): boolean {
		this.#status.clear();
		return this.#remote.callSync("stop", reason, now);
	}
	reset(): void {
		this.#status.clear();
		this.#remote.callSync("reset");
	}
	observe(signal: AnthropicSlowModeSignal, options: AnthropicSlowModeHookOptions): void {
		this.#status.clear();
		this.#remote.notify("observe", signal, wireHookOptions(options));
	}
	async onFailure(
		failure: AnthropicSlowModeFailure,
		options: AnthropicSlowModeHookOptions,
	): Promise<AnthropicSlowModeRetry | undefined> {
		this.#status.clear();
		try {
			return await this.#remote.call("onFailure", failure, wireHookOptions(options));
		} finally {
			this.#status.clear();
		}
	}
}
