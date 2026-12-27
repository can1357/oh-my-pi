/**
 * Backend registry and selection for the `lookup` tool. `auto` tries the backends that serve a kind in {@link LOOKUP_DEFAULT_ORDER},
 * skipping unconfigured ones and falling through on failure. A query only some backends can interpret goes to those alone.
 */
import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import { ParallelLookupBackend } from "./providers/parallel";
import { SerpApiLookupBackend } from "./providers/serpapi";
import {
	type LookupBackend,
	LookupError,
	type LookupKind,
	type LookupProviderId,
	type LookupQuery,
	type LookupResponse,
} from "./types";

export * from "./types";

export const LOOKUP_BACKENDS: Readonly<Record<LookupProviderId, LookupBackend>> = {
	parallel: new ParallelLookupBackend(),
	serpapi: new SerpApiLookupBackend(),
};

/** Backends `auto` tries for each kind, in order. */
export const LOOKUP_DEFAULT_ORDER: Readonly<Record<LookupKind, readonly LookupProviderId[]>> = {
	places: ["parallel", "serpapi"],
	shopping: ["parallel", "serpapi"],
	flights: ["parallel", "serpapi"],
	hotels: ["parallel", "serpapi"],
	images: ["parallel", "serpapi"],
	entities: ["parallel"],
	jobs: ["serpapi"],
	events: ["serpapi"],
	news: ["serpapi"],
	trends: ["serpapi"],
};

/** Hard timeout for one backend call. Advanced flight and hotel searches gather live fares. */
export const LOOKUP_TIMEOUT_MS = 90_000;

export interface LookupFailure {
	provider: LookupProviderId;
	message: string;
}

export interface LookupRunOptions {
	authStorage: AuthStorage;
	/** `providers.lookup`: a backend to try first for the kinds it serves. */
	preference?: "auto" | LookupProviderId;
	sessionId?: string;
	signal?: AbortSignal;
	fetch?: FetchImpl;
	timeoutMs?: number;
}

export interface LookupOutcome {
	response: LookupResponse;
	/** Backends that failed before `response.provider` answered. */
	failures: LookupFailure[];
}

/**
 * Run `query` on the backend it names, or on the first configured backend that serves its kind.
 * A named backend that does not serve the kind or has no credential fails instead of substituting another.
 */
export async function runLookup(
	query: LookupQuery & { provider?: "auto" | LookupProviderId },
	options: LookupRunOptions,
): Promise<LookupOutcome> {
	const { kind } = query;
	const request = {
		...query,
		authStorage: options.authStorage,
		sessionId: options.sessionId,
		signal: options.signal,
		fetch: options.fetch,
		timeoutMs: options.timeoutMs ?? LOOKUP_TIMEOUT_MS,
	};

	if (query.provider !== undefined && query.provider !== "auto") {
		const backend = LOOKUP_BACKENDS[query.provider];
		if (!backend.kinds.includes(kind)) {
			const others = LOOKUP_DEFAULT_ORDER[kind];
			throw new LookupError(
				`${backend.label} does not serve lookup kind "${kind}"; it serves ${backend.kinds.join(", ")}.` +
					(others.length > 0 ? ` For ${kind} use provider ${others.join(" or ")}.` : ""),
				backend.id,
			);
		}
		if (!(await backend.isAvailable(options.authStorage))) {
			throw new LookupError(`${backend.label} is not configured: set ${backend.credentialHint}.`, backend.id);
		}
		try {
			return { response: await backend.lookup(request), failures: [] };
		} catch (error) {
			if (options.signal?.aborted || error instanceof LookupError) throw error;
			throw new LookupError(error instanceof Error ? error.message : String(error), backend.id);
		}
	}

	const order = LOOKUP_DEFAULT_ORDER[kind];
	const preferred = options.preference;
	const preferredOrder =
		preferred !== undefined && preferred !== "auto" && order.includes(preferred)
			? [preferred, ...order.filter(id => id !== preferred)]
			: order;
	// Backends that own the query's syntax answer it alone: the others would search its literal text and succeed.
	const owners = preferredOrder.filter(id => LOOKUP_BACKENDS[id].ownsQuery?.(query) === true);
	const ids = owners.length > 0 ? owners : preferredOrder;

	const backends = ids.map(id => LOOKUP_BACKENDS[id]);
	const available: LookupBackend[] = [];
	for (const backend of backends) {
		if (await backend.isAvailable(options.authStorage)) available.push(backend);
	}
	if (available.length === 0) {
		const hints = backends.map(backend => `${backend.credentialHint} (${backend.label})`).join(" or ");
		throw new LookupError(
			owners.length > 0
				? `This ${kind} query needs ${backends.map(backend => backend.label).join(" or ")}, which is not configured: set ${hints}.`
				: `No lookup backend for "${kind}" is configured: set ${hints}.`,
			owners.length === 1 ? owners[0] : undefined,
		);
	}

	const failures: LookupFailure[] = [];
	const errors: unknown[] = [];
	for (const backend of available) {
		try {
			return { response: await backend.lookup(request), failures };
		} catch (error) {
			if (options.signal?.aborted) throw error;
			failures.push({ provider: backend.id, message: error instanceof Error ? error.message : String(error) });
			errors.push(error);
		}
	}
	if (failures.length === 1) {
		const [error] = errors;
		if (error instanceof LookupError) throw error;
		throw new LookupError(failures[0]!.message, failures[0]!.provider);
	}
	throw new LookupError(
		`Every lookup backend for "${kind}" failed: ${failures.map(f => `${f.provider}: ${f.message}`).join("; ")}`,
	);
}
