/**
 * Lent credentials: OAuth logins a {@link CredentialSource} lends a provider's
 * pool for this process only.
 *
 * {@link CredentialSources} keeps every source's logins in memory and re-lists
 * them on a timer. {@link SourcedCredentialStore} overlays them on the store
 * `AuthStorage` composes over, so selection, rotation, blocks, and usage treat
 * a lent login like a stored one while nothing about it reaches that store:
 * - Ids sit in [2^52, 2^53): above every SQLite or broker row id and apart from
 *   the hybrid store's negated ones. Calls for them never reach the base store.
 * - Rows hold {@link REMOTE_REFRESH_SENTINEL}, never a refresh token. A refresh
 *   asks the source for its current token ({@link CredentialSources.refetch});
 *   every failure there is transient, so it blocks the login for a while
 *   instead of disabling it.
 * - Writes, disables, and rate-limit blocks stay in memory. A disabled login
 *   stays hidden until its source lends a different access token.
 * - A source registered again for a provider, which session setup does when a
 *   subagent starts, takes over the logins its predecessor lent until its own
 *   first successful listing.
 * - A lent login for an account the store already holds is left out, so the
 *   pool's duplicate pruning never deletes the stored row.
 * - `coversUsage` is false for lent logins, so their usage is probed and cached
 *   on this machine, never matched against a broker's reports.
 * - Every optional store hook exists exactly when the base store has it, except
 *   `coversUsage` and the refresh hooks lent rows need; `refreshMintsLocally` keeps base rows'
 *   refresh bookkeeping as it was.
 *
 * @example
 * auth.credentials.setSource("openai-codex", {
 * 	list: async () => [{ key: "team.json", credential: { access, expires, email } }],
 * 	fetch: async key => ({ access, expires, email }),
 * });
 */
import { logger } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { refreshProviderOAuthToken } from "../registry/oauth";
import type { OAuthCredentials } from "../registry/oauth/types";
import type { Provider } from "../types";
import { authCredentialEquals } from "./pool";
import { credentialDataMatches, resolveCredentialIdentityKey, USAGE_REPORT_TTL_MS } from "./sqlite-credential-store";
import type {
	AuthCredentialStore,
	CredentialBlockStore,
	CredentialCacheStore,
	CredentialRefreshLeaseFence,
	CredentialRefreshLeaseStore,
	CredentialRowStore,
	CredentialUpstream,
	UsageLedgerStore,
} from "./store";
import {
	type AuthCredential,
	type CredentialSource,
	type OAuthCredential,
	type OAuthRefreshReason,
	REMOTE_REFRESH_SENTINEL,
	type SourcedCredential,
	type SourcedOAuthCredential,
	type StoredAuthCredential,
	type StoredCredentialBlock,
} from "./types";

const DEFAULT_POLL_MS = 60_000;
const LENT_ID_BASE = 2 ** 52;
const LENT_ID_MASK = (1n << 52n) - 1n;

/** Whether `id` names a lent login rather than a row of the base store. */
export function isLentId(id: number): boolean {
	return id >= LENT_ID_BASE;
}

/** Stable row id of `key` within `provider`'s source, the same in every process. */
function lentId(provider: string, key: string): number {
	return LENT_ID_BASE + Number(BigInt(Bun.hash(`${provider}\0${key}`)) & LENT_ID_MASK);
}

/** The row a source's credential becomes, or `undefined` when it carries no usable token. */
function lend(credential: SourcedOAuthCredential): OAuthCredential | undefined {
	if (!credential.access || !Number.isFinite(credential.expires)) return undefined;
	return { ...credential, type: "oauth", refresh: REMOTE_REFRESH_SENTINEL };
}

/** Whether `store` implements the optional hook `key`. */
function has<K extends keyof AuthCredentialStore>(
	store: AuthCredentialStore,
	key: K,
): store is AuthCredentialStore & Required<Pick<AuthCredentialStore, K>> {
	return typeof store[key] === "function";
}

/** A transient failure: the source, not this process, decides when a lent login is dead. */
function unavailable(provider: string, reason: string, cause?: unknown): AIError.OAuthError {
	return new AIError.OAuthError(`Lent ${provider} login unavailable: ${reason}`, {
		provider,
		kind: "token-refresh",
		definitive: false,
		cause,
	});
}

/** A login a source lends. */
interface LentRow {
	readonly id: number;
	readonly provider: string;
	readonly key: string;
	credential: OAuthCredential;
	/** Access token a disable retired; the row stays hidden until the source lends another. */
	retired: string | undefined;
}

/** One provider's source and the logins it lends, keyed by source key in listing order. */
interface Lender {
	readonly provider: string;
	readonly source: CredentialSource;
	readonly abort: AbortController;
	readonly rows: Map<string, LentRow>;
	/**
	 * Keys whose rows came from the predecessor. The lender's first successful listing replaces
	 * them whatever their expiry: the predecessor's token lasts only until that listing.
	 */
	adopted: Set<string>;
	/** Registration order; a refresh asked a lender registered before the provider's last reconciled one gets that one's answer. */
	readonly seq: number;
	timer: Timer | undefined;
	listing: Promise<void> | undefined;
}

/** In-memory rate-limit block of a lent login. */
interface LentBlock {
	providerKey: string;
	blockScope: string;
	blockedUntilMs: number;
	/** Earliest time live usage may lift the block, as the SQLite store tracks it. */
	reconcileAfterMs: number;
}

/**
 * Every provider's {@link CredentialSource} and the logins it lends, shared by
 * the {@link SourcedCredentialStore} of each store `AuthStorage` composes
 * over, so registrations outlive `AuthStorage.replaceStore`.
 */
export class CredentialSources {
	readonly #lenders = new Map<string, Lender>();
	/** Sources withdrawn this turn whose logins a `set` that follows can lend on; dropped otherwise. */
	readonly #parked = new Map<string, Lender>();
	readonly #rows = new Map<number, LentRow>();
	readonly #blocks = new Map<number, Map<string, LentBlock>>();
	readonly #listeners = new Set<() => void>();
	/** Highest {@link Lender.seq} of each provider whose first successful listing has adopted its rows. */
	readonly #reconciled = new Map<string, number>();
	#seq = 0;
	#closed = false;

	/**
	 * Lend `source`'s logins to `provider`, replacing its previous source. The logins the
	 * previous source lent stay in the pool until the new source's first successful listing
	 * reconciles them: session setup withdraws a provider's source and lends it again back to
	 * back, and the pool would otherwise have no login for the provider until that listing
	 * answers.
	 */
	set(provider: string, source: CredentialSource): void {
		if (this.#closed) return;
		const previous = this.#parked.get(provider) ?? this.#lenders.get(provider);
		this.#parked.delete(provider);
		if (previous) this.#stop(previous);
		const lender: Lender = {
			provider,
			source,
			abort: new AbortController(),
			rows: previous?.rows ?? new Map(),
			adopted: new Set(previous?.rows.keys() ?? []),
			seq: ++this.#seq,
			timer: undefined,
			listing: undefined,
		};
		this.#lenders.set(provider, lender);
		lender.timer = setInterval(() => void this.#list(lender), source.pollMs ?? DEFAULT_POLL_MS);
		lender.timer.unref();
		void this.#list(lender);
	}

	/**
	 * Withdraw `provider`'s source. Its logins go at the end of this turn, so a `set` that
	 * follows synchronously lends them on and the pool never sees the provider without them.
	 */
	remove(provider: string): void {
		const lender = this.#lenders.get(provider);
		if (!lender) return;
		this.#lenders.delete(provider);
		this.#stop(lender);
		this.#parked.set(provider, lender);
		queueMicrotask(() => {
			if (this.#parked.get(provider) !== lender) return;
			this.#parked.delete(provider);
			if (this.#forget(lender)) this.#emit();
		});
	}

	/** Re-list every source now; resolves once each listing settled. */
	async sync(): Promise<void> {
		await Promise.all(Array.from(this.#lenders.values(), lender => this.#list(lender)));
	}

	/** Subscribe to changes of the lent logins; returns the unsubscribe. */
	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Stop every source; the logins stay readable but never change again. */
	close(): void {
		this.#closed = true;
		for (const lender of this.#lenders.values()) this.#stop(lender);
		this.#listeners.clear();
	}

	/** Providers with a registered source. */
	providers(): IterableIterator<string> {
		return this.#lenders.keys();
	}

	/** `provider`'s lent logins not retired by a disable, in listing order. */
	active(provider: string): LentRow[] {
		const rows: LentRow[] = [];
		for (const row of this.#lenders.get(provider)?.rows.values() ?? []) {
			if (row.retired === undefined) rows.push(row);
		}
		return rows;
	}

	/** Whether `access` is a token one of `provider`'s lent logins holds. */
	lends(provider: string, access: string): boolean {
		for (const row of this.#lenders.get(provider)?.rows.values() ?? []) {
			if (row.credential.access === access) return true;
		}
		return false;
	}

	/** Keep the tokens a refresh of lent login `id` saved; a lent row never holds a refresh token. */
	update(id: number, credential: AuthCredential): void {
		const row = this.#rows.get(id);
		if (row && credential.type === "oauth") row.credential = { ...credential, refresh: REMOTE_REFRESH_SENTINEL };
	}

	/** Compare-and-set {@link update} against the row's serialized `expectedData`. */
	updateIfMatches(id: number, expectedData: string, credential: AuthCredential): boolean {
		const row = this.#rows.get(id);
		if (!row || !credentialDataMatches(row.provider, row.credential, expectedData)) return false;
		this.update(id, credential);
		return true;
	}

	/** Hide lent login `id` until its source lends another token; false when already hidden or gone. */
	retire(id: number): boolean {
		const row = this.#rows.get(id);
		if (!row || row.retired !== undefined) return false;
		row.retired = row.credential.access;
		return true;
	}

	/** Compare-and-set {@link retire} against the row's serialized `expectedData`. */
	retireIfMatches(id: number, expectedData: string): boolean {
		const row = this.#rows.get(id);
		if (!row || !credentialDataMatches(row.provider, row.credential, expectedData)) return false;
		return this.retire(id);
	}

	/** {@link retire} every login lent to `provider` (logout). */
	retireAll(provider: string): void {
		for (const row of this.#lenders.get(provider)?.rows.values() ?? []) row.retired ??= row.credential.access;
	}

	/**
	 * Ask the source for lent login `id`'s current tokens in place of a refresh.
	 * Rejects with a transient {@link AIError.OAuthError} when the source fails,
	 * stopped lending the login, or has nothing newer than `attempted`.
	 */
	async refetch(
		provider: Provider,
		id: number,
		attempted: OAuthCredential,
		signal?: AbortSignal,
	): Promise<OAuthCredentials> {
		const row = this.#rows.get(id);
		let lender = row && this.#lenders.get(row.provider);
		if (!row || !lender || row.provider !== provider) throw unavailable(provider, "it is no longer lent");
		// Whether a lender registered after `of` has listed successfully, which ends `of`'s say over the provider's logins.
		const superseded = (of: Lender): boolean => (this.#reconciled.get(row.provider) ?? 0) > of.seq;
		const ask = async (of: Lender): Promise<SourcedOAuthCredential | null> => {
			try {
				return await of.source.fetch(row.key, signal);
			} catch (error) {
				if (signal?.aborted) throw error;
				throw unavailable(provider, `its source failed: ${String(error)}`, error);
			}
		};
		const current = () => {
			const live = this.#rows.get(id);
			return { live, successor: live && this.#lenders.get(row.provider) };
		};
		let fetched = await ask(lender);
		// A source replaced while this refresh waited speaks for the login only until a later lender's first
		// successful listing; after that the provider's current lender answers instead, whatever the replaced
		// source's answer carried. The same source object lent again in the same turn is not a replacement.
		let { live, successor } = current();
		if (successor && successor !== lender && successor.source !== lender.source && superseded(lender)) {
			fetched = await ask(successor);
			lender = successor;
			({ live, successor } = current());
			if (successor && successor !== lender && successor.source !== lender.source && superseded(lender)) {
				throw unavailable(provider, "its source was replaced while this refresh waited");
			}
		}
		if (fetched === null) {
			// A source replaced while this refresh waited no longer speaks for the provider's logins:
			// its successor's own listing decides whether the login stays.
			if (this.#lenders.get(row.provider) === lender && lender.rows.get(row.key) === row) {
				lender.rows.delete(row.key);
				this.#rows.delete(id);
				this.#emit();
			}
			throw unavailable(provider, "its source no longer lends it");
		}
		// Until a later listing, and for the same source object lent again in the same turn, the answer is
		// compared by access alone: the same token under a later expiry is still the login this refresh
		// attempted, a forced caller hands an `expires: 0` copy of it, and a listing that already lent
		// the token this answer carries leaves nothing to refuse either.
		const credential = lend(fetched);
		if (!credential) throw unavailable(provider, "its source returned no usable token");
		if (
			live &&
			successor &&
			successor !== lender &&
			live.credential.access !== attempted.access &&
			live.credential.access !== credential.access
		) {
			throw unavailable(provider, "its source was replaced while this refresh waited");
		}
		if (credential.access === attempted.access) throw unavailable(provider, "its source holds no newer token");
		if (credential.expires <= Date.now()) throw unavailable(provider, "its source's token has expired");
		return credential;
	}

	/** Unexpired block of lent login `id` for one provider key and scope. */
	block(id: number, providerKey: string, blockScope: string): number | undefined {
		const block = this.#blocks.get(id)?.get(`${providerKey}\0${blockScope}`);
		return block && block.blockedUntilMs > Date.now() ? block.blockedUntilMs : undefined;
	}

	/** Unexpired blocks of lent login `id` for one provider key, by scope. */
	blockScopes(id: number, providerKey: string): Map<string, number> {
		const nowMs = Date.now();
		const scopes = new Map<string, number>();
		for (const block of this.#blocks.get(id)?.values() ?? []) {
			if (block.providerKey === providerKey && block.blockedUntilMs > nowMs) {
				scopes.set(block.blockScope, block.blockedUntilMs);
			}
		}
		return scopes;
	}

	/** When live usage may lift lent login `id`'s block, while it is unexpired. */
	blockReconcileAfter(id: number, providerKey: string, blockScope: string): number | undefined {
		const block = this.#blocks.get(id)?.get(`${providerKey}\0${blockScope}`);
		return block && block.blockedUntilMs > Date.now() ? block.reconcileAfterMs : undefined;
	}

	/** Store a block with the later expiry winning, as the SQLite store does. */
	upsertBlock(block: StoredCredentialBlock): void {
		const nowMs = Date.now();
		let blocks = this.#blocks.get(block.credentialId);
		if (!blocks) {
			blocks = new Map();
			this.#blocks.set(block.credentialId, blocks);
		}
		const key = `${block.providerKey}\0${block.blockScope}`;
		const held = blocks.get(key);
		blocks.set(key, {
			providerKey: block.providerKey,
			blockScope: block.blockScope,
			blockedUntilMs: Math.max(held?.blockedUntilMs ?? 0, block.blockedUntilMs),
			reconcileAfterMs: Math.min(block.blockedUntilMs, nowMs + USAGE_REPORT_TTL_MS),
		});
	}

	deleteBlock(id: number, providerKey: string, blockScope: string): void {
		const blocks = this.#blocks.get(id);
		blocks?.delete(`${providerKey}\0${blockScope}`);
		if (blocks?.size === 0) this.#blocks.delete(id);
	}

	deleteBlocks(id: number): void {
		this.#blocks.delete(id);
	}

	cleanBlocks(nowMs: number): void {
		for (const [id, blocks] of this.#blocks) {
			for (const [key, block] of blocks) if (block.blockedUntilMs <= nowMs) blocks.delete(key);
			if (blocks.size === 0) this.#blocks.delete(id);
		}
	}

	/** Unexpired blocks of the lent logins among `ids`. */
	listBlocks(ids: readonly number[]): StoredCredentialBlock[] {
		const nowMs = Date.now();
		const listed: StoredCredentialBlock[] = [];
		for (const id of ids) {
			for (const block of this.#blocks.get(id)?.values() ?? []) {
				if (block.blockedUntilMs <= nowMs) continue;
				listed.push({
					credentialId: id,
					providerKey: block.providerKey,
					blockScope: block.blockScope,
					blockedUntilMs: block.blockedUntilMs,
				});
			}
		}
		return listed;
	}

	/** Stop `lender`'s polling and any listing in flight. */
	#stop(lender: Lender): void {
		clearInterval(lender.timer);
		lender.abort.abort();
	}

	/** Forget `lender`'s logins; true when any were lent. Blocks outlive them by id. */
	#forget(lender: Lender): boolean {
		for (const row of lender.rows.values()) this.#rows.delete(row.id);
		return lender.rows.size > 0;
	}

	/** List `lender`'s source once at a time; a failed listing keeps the logins it lent before. */
	#list(lender: Lender): Promise<void> {
		lender.listing ??= (async () => {
			let listed: SourcedCredential[];
			try {
				listed = await lender.source.list(lender.abort.signal);
			} catch (error) {
				if (!lender.abort.signal.aborted) {
					logger.warn("Credential source listing failed; keeping the logins it lent", {
						provider: lender.provider,
						error: String(error),
					});
				}
				return;
			}
			if (this.#lenders.get(lender.provider) !== lender) return;
			this.#reconciled.set(lender.provider, Math.max(this.#reconciled.get(lender.provider) ?? 0, lender.seq));
			if (this.#merge(lender, listed)) this.#emit();
		})().finally(() => {
			lender.listing = undefined;
		});
		return lender.listing;
	}

	/** Adopt a listing into `lender`'s rows; true when anything the pool sees changed. */
	#merge(lender: Lender, listed: readonly SourcedCredential[]): boolean {
		// Logins taken over from the predecessor end with this, the lender's first successful listing.
		const adopted = lender.adopted;
		lender.adopted = new Set();
		const seen = new Set<string>();
		let changed = false;
		for (const entry of listed) {
			const credential = lend(entry.credential);
			if (!credential || !entry.key) {
				logger.warn("Credential source lent a login without a key or token; skipping it", {
					provider: lender.provider,
				});
				continue;
			}
			seen.add(entry.key);
			const row = lender.rows.get(entry.key);
			if (!row) {
				const id = lentId(lender.provider, entry.key);
				if (this.#rows.has(id)) {
					logger.error("Lent login id collides with another lent login; skipping it", {
						provider: lender.provider,
					});
					continue;
				}
				const added: LentRow = { id, provider: lender.provider, key: entry.key, credential, retired: undefined };
				lender.rows.set(entry.key, added);
				this.#rows.set(id, added);
				changed = true;
				continue;
			}
			// A listing that raced a refetch may carry the older token; keep the later one. The token a
			// taken-over login still holds is the predecessor's, so this listing replaces it whatever its expiry.
			if (
				(adopted.has(entry.key) || credential.expires >= row.credential.expires) &&
				!authCredentialEquals(row.credential, credential)
			) {
				row.credential = credential;
				changed = true;
			}
			if (row.retired !== undefined && row.retired !== row.credential.access) {
				row.retired = undefined;
				changed = true;
			}
		}
		for (const [key, row] of lender.rows) {
			if (seen.has(key)) continue;
			lender.rows.delete(key);
			this.#rows.delete(row.id);
			changed = true;
		}
		return changed;
	}

	#emit(): void {
		for (const listener of Array.from(this.#listeners)) {
			try {
				listener();
			} catch (error) {
				logger.debug("Lent credential listener failed", { error: String(error) });
			}
		}
	}
}

/**
 * {@link AuthCredentialStore} serving `base`'s rows plus the logins
 * {@link CredentialSources} lends; see the module doc. `AuthStorage` composes
 * every store through one.
 */
export class SourcedCredentialStore implements AuthCredentialStore {
	readonly #base: AuthCredentialStore;
	readonly #sources: CredentialSources;

	readonly pollExternalChanges?: CredentialRowStore["pollExternalChanges"];
	readonly acknowledgeLocalChanges?: CredentialRowStore["acknowledgeLocalChanges"];
	readonly listDisabledCredentials?: CredentialRowStore["listDisabledCredentials"];
	readonly tryUpdateAuthCredentialIfMatches?: CredentialRowStore["tryUpdateAuthCredentialIfMatches"];
	readonly deleteCachePrefix?: CredentialCacheStore["deleteCachePrefix"];

	readonly getCredentialBlock?: CredentialBlockStore["getCredentialBlock"];
	readonly getCredentialBlockScopes?: CredentialBlockStore["getCredentialBlockScopes"];
	readonly getCredentialBlockReconcileAfter?: CredentialBlockStore["getCredentialBlockReconcileAfter"];
	readonly upsertCredentialBlock?: CredentialBlockStore["upsertCredentialBlock"];
	readonly deleteCredentialBlock?: CredentialBlockStore["deleteCredentialBlock"];
	readonly deleteCredentialBlocks?: CredentialBlockStore["deleteCredentialBlocks"];
	readonly cleanExpiredCredentialBlocks?: CredentialBlockStore["cleanExpiredCredentialBlocks"];
	readonly listCredentialBlocks?: CredentialBlockStore["listCredentialBlocks"];

	readonly supportsCredentialRefreshLease?: CredentialRefreshLeaseStore["supportsCredentialRefreshLease"];
	readonly tryAcquireCredentialRefreshLease?: CredentialRefreshLeaseStore["tryAcquireCredentialRefreshLease"];
	readonly getCredentialRefreshLeaseExpiresAt?: CredentialRefreshLeaseStore["getCredentialRefreshLeaseExpiresAt"];
	readonly releaseCredentialRefreshLease?: CredentialRefreshLeaseStore["releaseCredentialRefreshLease"];
	readonly renewCredentialRefreshLease?: CredentialRefreshLeaseStore["renewCredentialRefreshLease"];
	readonly getCredentialRefreshLeaseHolder?: CredentialRefreshLeaseStore["getCredentialRefreshLeaseHolder"];
	readonly handBackCredentialRefreshLease?: CredentialRefreshLeaseStore["handBackCredentialRefreshLease"];

	readonly recordUsageSnapshots?: UsageLedgerStore["recordUsageSnapshots"];
	readonly listUsageHistory?: UsageLedgerStore["listUsageHistory"];
	readonly recordObservedUsage?: UsageLedgerStore["recordObservedUsage"];
	readonly recordClientUsage?: UsageLedgerStore["recordClientUsage"];
	readonly getClientUsageSummary?: UsageLedgerStore["getClientUsageSummary"];

	readonly invalidateUsageCache?: CredentialUpstream["invalidateUsageCache"];
	readonly prepareForRequest?: CredentialUpstream["prepareForRequest"];
	readonly fetchUsageReports?: CredentialUpstream["fetchUsageReports"];
	readonly getUsageReport?: CredentialUpstream["getUsageReport"];
	readonly knownUsageReport?: CredentialUpstream["knownUsageReport"];
	readonly localUsageProviders?: CredentialUpstream["localUsageProviders"];
	readonly ingestUsageReport?: CredentialUpstream["ingestUsageReport"];
	readonly markCredentialSuspect?: CredentialUpstream["markCredentialSuspect"];

	constructor(base: AuthCredentialStore, sources: CredentialSources) {
		this.#base = base;
		this.#sources = sources;
		// Each hook exists when the base has it and calls the base's method as it is at call time.

		// Hooks lent rows never reach pass straight through.
		if (has(base, "pollExternalChanges")) this.pollExternalChanges = () => base.pollExternalChanges();
		if (has(base, "acknowledgeLocalChanges")) this.acknowledgeLocalChanges = () => base.acknowledgeLocalChanges();
		if (has(base, "listDisabledCredentials")) {
			this.listDisabledCredentials = (...args) => base.listDisabledCredentials(...args);
		}
		if (has(base, "deleteCachePrefix")) this.deleteCachePrefix = prefix => base.deleteCachePrefix(prefix);
		if (has(base, "recordUsageSnapshots")) this.recordUsageSnapshots = entries => base.recordUsageSnapshots(entries);
		if (has(base, "listUsageHistory")) this.listUsageHistory = query => base.listUsageHistory(query);
		if (has(base, "recordObservedUsage")) {
			this.recordObservedUsage = (...args) => base.recordObservedUsage(...args);
		}
		if (has(base, "recordClientUsage")) this.recordClientUsage = report => base.recordClientUsage(report);
		if (has(base, "getClientUsageSummary")) this.getClientUsageSummary = since => base.getClientUsageSummary(since);
		if (has(base, "invalidateUsageCache")) {
			this.invalidateUsageCache = (...args) => base.invalidateUsageCache(...args);
		}
		if (has(base, "fetchUsageReports")) this.fetchUsageReports = (...args) => base.fetchUsageReports(...args);
		if (has(base, "localUsageProviders")) this.localUsageProviders = () => base.localUsageProviders();

		// Leases serve base rows only: lent rows never exchange a token.
		if (
			has(base, "tryAcquireCredentialRefreshLease") &&
			has(base, "getCredentialRefreshLeaseExpiresAt") &&
			has(base, "releaseCredentialRefreshLease") &&
			has(base, "renewCredentialRefreshLease")
		) {
			this.supportsCredentialRefreshLease = id =>
				!isLentId(id) && (base.supportsCredentialRefreshLease?.(id) ?? true);
			this.tryAcquireCredentialRefreshLease = (...args) => base.tryAcquireCredentialRefreshLease(...args);
			this.getCredentialRefreshLeaseExpiresAt = id => base.getCredentialRefreshLeaseExpiresAt(id);
			this.releaseCredentialRefreshLease = (...args) => base.releaseCredentialRefreshLease(...args);
			this.renewCredentialRefreshLease = (...args) => base.renewCredentialRefreshLease(...args);
			if (has(base, "getCredentialRefreshLeaseHolder")) {
				this.getCredentialRefreshLeaseHolder = id => base.getCredentialRefreshLeaseHolder(id);
			}
			if (has(base, "handBackCredentialRefreshLease")) {
				this.handBackCredentialRefreshLease = (...args) => base.handBackCredentialRefreshLease(...args);
			}
		}

		if (has(base, "tryUpdateAuthCredentialIfMatches")) {
			this.tryUpdateAuthCredentialIfMatches = (id, expectedData, credential, lease) =>
				isLentId(id)
					? sources.updateIfMatches(id, expectedData, credential)
					: base.tryUpdateAuthCredentialIfMatches(id, expectedData, credential, lease);
		}

		// A store that persists blocks keeps lent logins' blocks in memory instead.
		if (has(base, "getCredentialBlock")) {
			this.getCredentialBlock = (id, providerKey, scope) =>
				isLentId(id) ? sources.block(id, providerKey, scope) : base.getCredentialBlock(id, providerKey, scope);
		}
		if (has(base, "getCredentialBlockScopes")) {
			this.getCredentialBlockScopes = (id, providerKey) =>
				isLentId(id) ? sources.blockScopes(id, providerKey) : base.getCredentialBlockScopes(id, providerKey);
		}
		if (has(base, "getCredentialBlockReconcileAfter")) {
			this.getCredentialBlockReconcileAfter = (id, providerKey, scope) =>
				isLentId(id)
					? sources.blockReconcileAfter(id, providerKey, scope)
					: base.getCredentialBlockReconcileAfter(id, providerKey, scope);
		}
		if (has(base, "upsertCredentialBlock")) {
			this.upsertCredentialBlock = block =>
				isLentId(block.credentialId) ? sources.upsertBlock(block) : base.upsertCredentialBlock(block);
		}
		if (has(base, "deleteCredentialBlock")) {
			this.deleteCredentialBlock = (id, providerKey, scope) =>
				isLentId(id)
					? sources.deleteBlock(id, providerKey, scope)
					: base.deleteCredentialBlock(id, providerKey, scope);
		}
		if (has(base, "deleteCredentialBlocks")) {
			this.deleteCredentialBlocks = id =>
				isLentId(id) ? sources.deleteBlocks(id) : base.deleteCredentialBlocks(id);
		}
		if (has(base, "cleanExpiredCredentialBlocks")) {
			this.cleanExpiredCredentialBlocks = nowMs => {
				base.cleanExpiredCredentialBlocks(nowMs);
				sources.cleanBlocks(nowMs);
			};
		}
		if (has(base, "listCredentialBlocks")) {
			this.listCredentialBlocks = ids => {
				const lent = ids.filter(isLentId);
				if (lent.length === 0) return base.listCredentialBlocks(ids);
				return [...base.listCredentialBlocks(ids.filter(id => !isLentId(id))), ...sources.listBlocks(lent)];
			};
		}

		// The upstream holds no lent login: its hooks answer for base rows only.
		if (has(base, "prepareForRequest")) {
			this.prepareForRequest = (id, opts) =>
				isLentId(id) ? Promise.resolve(false) : base.prepareForRequest(id, opts);
		}
		// `coversUsage` keeps lent logins away from the usage hooks.
		if (has(base, "getUsageReport")) this.getUsageReport = (...args) => base.getUsageReport(...args);
		if (has(base, "knownUsageReport")) this.knownUsageReport = (...args) => base.knownUsageReport(...args);
		if (has(base, "ingestUsageReport")) this.ingestUsageReport = (...args) => base.ingestUsageReport(...args);
		if (has(base, "markCredentialSuspect")) {
			this.markCredentialSuspect = (id, opts) =>
				isLentId(id) ? Promise.resolve() : base.markCredentialSuspect(id, opts);
		}
	}

	close(): void {
		this.#base.close();
	}

	listAuthCredentials(provider?: string): StoredAuthCredential[] {
		return this.#withLent(this.#base.listAuthCredentials(provider), provider);
	}

	/** Re-read the base snapshot and every source together (`credentials.revalidate()`). */
	async refreshSnapshot(): Promise<void> {
		await Promise.all([this.#base.refreshSnapshot?.(), this.#sources.sync()]);
	}

	updateAuthCredential(id: number, credential: AuthCredential): void {
		if (isLentId(id)) this.#sources.update(id, credential);
		else this.#base.updateAuthCredential(id, credential);
	}

	async deleteAuthCredential(id: number, disabledCause: string): Promise<boolean> {
		return isLentId(id) ? this.#sources.retire(id) : this.#base.deleteAuthCredential(id, disabledCause);
	}

	tryDisableAuthCredentialIfMatches(
		id: number,
		expectedData: string,
		disabledCause: string,
		lease?: CredentialRefreshLeaseFence,
	): boolean {
		return isLentId(id)
			? this.#sources.retireIfMatches(id, expectedData)
			: this.#base.tryDisableAuthCredentialIfMatches(id, expectedData, disabledCause, lease);
	}

	async replaceAuthCredentials(provider: string, credentials: AuthCredential[]): Promise<StoredAuthCredential[]> {
		return this.#withLent(await this.#base.replaceAuthCredentials(provider, credentials), provider);
	}

	async upsertAuthCredential(provider: string, credential: AuthCredential): Promise<StoredAuthCredential[]> {
		return this.#withLent(await this.#base.upsertAuthCredential(provider, credential), provider);
	}

	/** Logout disables the stored rows and hides the lent ones until their sources lend new tokens. */
	async deleteAuthCredentials(provider: string, disabledCause: string): Promise<void> {
		await this.#base.deleteAuthCredentials(provider, disabledCause);
		this.#sources.retireAll(provider);
	}

	getCache(key: string, options?: { includeExpired?: boolean }): string | null {
		return this.#base.getCache(key, options);
	}

	setCache(key: string, value: string, expiresAtSec: number): void {
		this.#base.setCache(key, value, expiresAtSec);
	}

	cleanExpiredCache(): void {
		this.#base.cleanExpiredCache();
	}

	/** Lent rows re-read their source; base rows refresh as the base store would without this overlay. */
	refreshOAuthCredential(
		provider: Provider,
		credentialId: number,
		credential: OAuthCredential,
		signal?: AbortSignal,
		reason?: OAuthRefreshReason,
	): Promise<OAuthCredentials> {
		if (isLentId(credentialId)) return this.#sources.refetch(provider, credentialId, credential, signal);
		return this.#base.refreshOAuthCredential
			? this.#base.refreshOAuthCredential(provider, credentialId, credential, signal, reason)
			: refreshProviderOAuthToken(provider, credential, signal, reason);
	}

	/** The upstream's usage hooks answer for base rows only; lent logins are probed on this machine. */
	coversUsage(provider: Provider, credential: OAuthCredential): boolean {
		return (
			!this.#sources.lends(provider, credential.access) && (this.#base.coversUsage?.(provider, credential) ?? true)
		);
	}

	refreshMintsLocally(credentialId: number): boolean {
		if (isLentId(credentialId)) return false;
		const base = this.#base;
		return base.refreshOAuthCredential === undefined || base.refreshMintsLocally?.(credentialId) === true;
	}

	/** `rows` plus the lent logins of `provider` (every source's when omitted) whose accounts `rows` lacks. */
	#withLent(rows: StoredAuthCredential[], provider: string | undefined): StoredAuthCredential[] {
		let lent: StoredAuthCredential[] | undefined;
		for (const lentProvider of provider === undefined ? this.#sources.providers() : [provider]) {
			const active = this.#sources.active(lentProvider);
			if (active.length === 0) continue;
			const held = new Set<string>();
			for (const row of rows) {
				if (row.provider !== lentProvider) continue;
				const identity = resolveCredentialIdentityKey(lentProvider, row.credential);
				if (identity) held.add(identity);
			}
			for (const row of active) {
				const identity = resolveCredentialIdentityKey(lentProvider, row.credential);
				if (identity) {
					if (held.has(identity)) continue;
					held.add(identity);
				}
				(lent ??= []).push({ id: row.id, provider: lentProvider, credential: row.credential, disabledCause: null });
			}
		}
		return lent ? [...rows, ...lent] : rows;
	}
}
