/**
 * The skill and rule lists of a top-level session that is still starting. A session publishes its lists for callers
 * that name no session only once it holds its agent id (`holdProcessSnapshots`); its own extension and custom-tool
 * factories run before that. While one of those factories runs ({@link runStartupFactory} inside
 * {@link withStartupSnapshots}), `skill://` and `rule://` without a context resolve against the starting session's
 * lists; the loader code around the factories, every other reader, and the process-wide lists themselves are
 * untouched.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { types } from "node:util";
import type { Rule } from "../capability/rule";
import type { Skill } from "../extensibility/skills";

/** The lists a starting session's own factories read. */
export interface StartupSnapshots {
	readonly skills: readonly Skill[];
	readonly rules: readonly Rule[];
}

interface StartupScope {
	/** The starting session's lists, for each factory it runs through {@link runStartupFactory}. */
	pending: StartupSnapshots | undefined;
	/** The lists `skill://` and `rule://` read without a context, while one of those factories runs. */
	active: StartupSnapshots | undefined;
	/** An asynchronous factory's promise: once it settles, `active` no longer counts, even before its cleanup runs. */
	factory?: Promise<unknown>;
}

const startupScope = new AsyncLocalStorage<StartupScope>();

/**
 * Runs `load` (a session's factory loading) so that each factory it runs through {@link runStartupFactory} reads
 * `snapshots`. Nothing else in `load` reads them, and they are gone once `load` settles.
 */
export async function withStartupSnapshots<T>(snapshots: StartupSnapshots, load: () => Promise<T>): Promise<T> {
	const scope: StartupScope = { pending: snapshots, active: undefined };
	try {
		return await startupScope.run(scope, load);
	} finally {
		scope.pending = undefined;
	}
}

/**
 * Runs one extension or custom-tool factory with the starting session's lists active, when a session is starting.
 * They stop being active as soon as the factory returns or throws, or, for a factory that returns a promise or another
 * promise-like object, as soon as that settles, so work the factory leaves running reads the published lists. A native
 * promise comes back as it is; any other return comes back adopted once, as `await` adopts it.
 */
export function runStartupFactory<T>(factory: () => T): T {
	const snapshots = startupScope.getStore()?.pending;
	if (!snapshots) return factory();
	const scope: StartupScope = { pending: undefined, active: snapshots };
	const expire = () => {
		scope.active = undefined;
	};
	// On a side branch, so what the loader awaits is untouched; `Promise.prototype.then` reads nothing off `promise`.
	const expireOnSettle = (promise: Promise<unknown>) => {
		scope.factory = promise;
		void Promise.prototype.then.call(promise, expire, expire);
	};
	try {
		const result = startupScope.run(scope, factory);
		// `types.isPromise` also recognises a promise from another realm, such as a factory run in `node:vm`.
		if (types.isPromise(result)) {
			expireOnSettle(result);
			return result;
		}
		// Any other return is adopted once, inside the scope, as `await` adopts it: `Promise.resolve` reads `then` a
		// single time, and a promise-like return's `then` then runs with the lists active. A plain value, or a `then`
		// getter that throws, settles the adopted promise at once.
		const adopted = startupScope.run(scope, () => Promise.resolve(result));
		if (Bun.peek.status(adopted) === "pending") expireOnSettle(adopted);
		else expire();
		return adopted as T;
	} catch (error) {
		expire();
		throw error;
	}
}

/** Runs `start` with no starting session's lists, so a session created inside another session's factory starts clean. */
export function withoutStartupSnapshots<T>(start: () => T): T {
	return startupScope.run({ pending: undefined, active: undefined }, start);
}

/** The starting session's lists while one of its own factories runs; undefined everywhere else. */
export function startupSnapshots(): StartupSnapshots | undefined {
	const scope = startupScope.getStore();
	// A callback the factory queued as it returned can run before the cleanup reaction does.
	if (scope?.factory && Bun.peek.status(scope.factory) !== "pending") return undefined;
	return scope?.active;
}
