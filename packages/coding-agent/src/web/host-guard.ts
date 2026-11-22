/**
 * The host guard of a URL read: every host a request in its scope is about to contact, the URL's own and
 * each redirect hop's, is asked about first. {@link HttpSession} asks before each hop it sends; the read
 * pump marks the page's own requests {@link primaryRequest}, whose refusal fails the read, while a refused
 * optional request (a site API, a remote reader, an alternate, llms.txt, …) is skipped with a note.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { canonicalHost } from "../sandbox/policy";

/**
 * Asked about each host a request in its scope is about to contact, in {@link canonicalHost} form
 * (punycode, lowercase, no port, no IPv6 brackets); throws to refuse the host, or a {@link HostUndecided}
 * when it could not decide.
 */
export type RequestHostGuard = (host: string) => Promise<void> | void;

/** The guard's verdict on a host: `undefined` admits, `{ denial }` refuses, `{ failure }` could not decide. */
type HostVerdict = { denial: unknown } | { failure: Error } | undefined;

interface RequestHostScope {
	readonly guard: RequestHostGuard;
	/** The guard's verdict per host, asked once; a `failure` is dropped, so the next request asks again. */
	readonly decisions: Map<string, Promise<HostVerdict>>;
	/** Notes on the requests the scope refused outside the primary chain. */
	readonly skipped: string[];
	/** Inside {@link primaryRequest}: a refused host fails the read instead of being skipped. */
	readonly primary: boolean;
}

const requestHostScopes = new AsyncLocalStorage<RequestHostScope>();

/**
 * Runs `run` with `guard` asked about every host the requests inside it contact through an `HttpSession`:
 * the first request's host and each redirect's. A refused host fails a {@link primaryRequest} and skips any
 * other request, with a note in `skipped`. Without a guard, `run` runs as is.
 */
export async function withRequestHostGuard<T>(
	guard: RequestHostGuard | undefined,
	run: () => Promise<T>,
): Promise<{ result: T; skipped: string[] }> {
	if (!guard) return { result: await run(), skipped: [] };
	const scope: RequestHostScope = { guard, decisions: new Map(), skipped: [], primary: false };
	return { result: await requestHostScopes.run(scope, run), skipped: scope.skipped };
}

/** Runs `run` as the read's primary chain: a host the guard refuses there fails the read with its denial. */
export function primaryRequest<T>(run: () => Promise<T>): Promise<T> {
	const scope = requestHostScopes.getStore();
	return scope ? requestHostScopes.run({ ...scope, primary: true }, run) : run();
}

/**
 * True while a guard is in scope: a process that fetches on its own (the headless browser, with its
 * redirects and subresources) would contact hosts the guard never sees, so it must not run.
 */
export function requestHostGuarded(): boolean {
	return requestHostScopes.getStore() !== undefined;
}

/** A request to a host the guard refused, never sent. {@link rethrowOnPrimary} turns it into the read's failure. */
export class HostRefusal extends Error {
	constructor(
		readonly host: string,
		readonly denial: unknown,
	) {
		super(`${host} is not allowed by the sandbox's network policy`);
		this.name = "HostRefusal";
	}
}

/**
 * Thrown by a {@link RequestHostGuard} that could not decide a host (its name did not resolve, the read was
 * cancelled): not a refusal. The request fails with `failure` as a transport error does, unrecorded, and the
 * next request to the host asks again.
 */
export class HostUndecided extends Error {
	constructor(readonly failure: Error) {
		super(failure.message, { cause: failure });
		this.name = "HostUndecided";
	}
}

/** Throws the guard's denial when `refusal` happened on the primary chain; an optional request just failed. */
export function rethrowOnPrimary(refusal: HostRefusal): void {
	if (requestHostScopes.getStore()?.primary) throw refusal.denial;
}

/** The host of `url` as the sandbox compares hosts; `undefined` for a URL that does not parse. */
export function requestHost(url: string | URL): string | undefined {
	try {
		return canonicalHost(new URL(url).hostname);
	} catch {
		return undefined;
	}
}

/**
 * Waits for the guard in scope to admit the host of `url` before a request contacts it; resolves at once
 * without a guard. The verdict is shared by every request to the host, and waited for at most until
 * `signal` (the request's own limit) aborts. Rejects with a {@link HostRefusal} for a refused host and a
 * {@link HostUndecided} when the guard could not decide or the wait ran out: the shared decision runs on
 * within the read's limit.
 */
export async function admitRequestHost(url: URL, signal?: AbortSignal | null): Promise<void> {
	const scope = requestHostScopes.getStore();
	if (!scope) return;
	const host = requestHost(url) ?? url.hostname;
	let decision = scope.decisions.get(host);
	if (!decision) {
		decision = (async (): Promise<HostVerdict> => {
			try {
				await scope.guard(host);
				return undefined;
			} catch (error) {
				return error instanceof HostUndecided ? { failure: error.failure } : { denial: error };
			}
		})();
		scope.decisions.set(host, decision);
		// A failure is not cached: it is dropped when it settles, even when every request gave up waiting.
		const settled = decision;
		void settled.then(verdict => {
			if (verdict && "failure" in verdict && scope.decisions.get(host) === settled) scope.decisions.delete(host);
		});
	}
	// The decision never rejects: a rejection is `signal` aborting.
	const verdict = await untilAborted(signal, decision).catch((error: unknown) => {
		throw new HostUndecided(new Error(`checking ${host} timed out`, { cause: error }));
	});
	if (!verdict) return;
	if ("failure" in verdict) throw new HostUndecided(verdict.failure);
	if (!scope.primary) {
		const note = `Skipped requests to ${host}: not allowed by the sandbox's network policy`;
		if (!scope.skipped.includes(note)) scope.skipped.push(note);
	}
	throw new HostRefusal(host, verdict.denial);
}
