import type { FetchImpl } from "@oh-my-pi/pi-utils";

/**
 * Fetches the current upstream client version. `signal` carries the lookup's
 * own timeout. Returns null (or throws) when no usable version is available.
 */
export type VersionResolver = (fetcher: FetchImpl, signal: AbortSignal) => Promise<string | null>;

/** Options for {@link createVersionLookup}; every tuning field has a production default. */
export interface VersionLookupOptions {
	resolve: VersionResolver;
	/** A resolved version is re-checked in the background after this long. Default: 1 hour. */
	ttlMs?: number;
	/** A failed lookup is not retried before this delay. Default: 10 minutes. */
	retryMs?: number;
	/** Bound on a single lookup. Default: 5 seconds. */
	timeoutMs?: number;
}

/** Process-wide tracker for one upstream client version. */
export interface VersionLookup {
	/**
	 * Makes a version available when possible. Never rejects.
	 *
	 * Only the first lookup is awaited: it is bounded by its timeout, concurrent
	 * callers share it, and `signal` ends this caller's wait without cancelling
	 * it. Once that lookup has settled, the call returns at once and any due
	 * lookup (a stale version's re-check, or a retry after a failure) runs in
	 * the background. Failures keep the last good version (or none) and
	 * suppress lookups for the retry window. An already-aborted `signal`
	 * starts no lookup.
	 */
	ensure(fetcher?: FetchImpl, signal?: AbortSignal): Promise<void>;
	/** Last version resolved, if any. */
	current(): string | undefined;
	/** Drops the cached version and back-off; tests only. */
	resetForTest(): void;
}

const DEFAULT_TTL_MS = 60 * 60_000;
const DEFAULT_RETRY_MS = 10 * 60_000;
const DEFAULT_TIMEOUT_MS = 5_000;
const RELEASE_VERSION = /^\d+\.\d+\.\d+$/;

/**
 * Tracks an upstream client version for spoofed client headers, whose backend
 * gates features on the reported version: a pinned version drifts behind every
 * release until bumped by hand.
 */
export function createVersionLookup(options: VersionLookupOptions): VersionLookup {
	const { resolve } = options;
	const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
	const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

	let version: string | undefined;
	let resolvedAt = 0;
	let failedAt: number | undefined;
	let inflight: Promise<void> | null = null;

	const lookup = async (fetcher: FetchImpl): Promise<void> => {
		let resolved: string | null = null;
		try {
			resolved = await resolve(fetcher, AbortSignal.timeout(timeoutMs));
		} catch {
			// Silent: the last good (or pinned) version stays valid when the source is unreachable.
		}
		if (resolved) {
			version = resolved;
			resolvedAt = Date.now();
			failedAt = undefined;
		} else {
			failedAt = Date.now();
		}
	};

	const start = (fetcher: FetchImpl): Promise<void> => {
		if (inflight) return inflight;
		// The flight is registered before it can settle, so a resolver that throws
		// synchronously still clears it.
		const flight = lookup(fetcher).finally(() => {
			if (inflight === flight) inflight = null;
		});
		inflight = flight;
		return flight;
	};

	return {
		ensure(fetcher: FetchImpl = fetch, signal?: AbortSignal): Promise<void> {
			if (signal?.aborted) return Promise.resolve();
			const now = Date.now();
			if (version !== undefined || failedAt !== undefined) {
				// Stale-while-revalidate: the known version (or the caller's fallback) is good enough to send.
				const stale = version === undefined || now - resolvedAt >= ttlMs;
				const backingOff = failedAt !== undefined && now - failedAt < retryMs;
				if (stale && !backingOff) start(fetcher);
				return Promise.resolve();
			}
			const pending = start(fetcher);
			if (!signal) return pending;
			const { promise: aborted, resolve: release } = Promise.withResolvers<void>();
			const onAbort = () => release();
			signal.addEventListener("abort", onAbort, { once: true });
			return Promise.race([pending, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
		},
		current: () => version,
		resetForTest() {
			version = undefined;
			resolvedAt = 0;
			failedAt = undefined;
			inflight = null;
		},
	};
}

/**
 * Resolves the `latest` npm dist-tag of `pkg`. Only plain `MAJOR.MINOR.PATCH`
 * values count; prereleases and malformed tags resolve to null.
 */
export function npmLatestVersion(pkg: string): VersionResolver {
	const url = `https://registry.npmjs.org/-/package/${pkg}/dist-tags`;
	return async (fetcher, signal) => {
		const response = await fetcher(url, { headers: { Accept: "application/json" }, signal });
		if (!response.ok) return null;
		const tags: unknown = await response.json();
		const latest = typeof tags === "object" && tags !== null && "latest" in tags ? tags.latest : undefined;
		return typeof latest === "string" && RELEASE_VERSION.test(latest) ? latest : null;
	};
}
