/**
 * The skill and rule lists of a top-level session that is still starting. A session publishes its lists for callers
 * that name no session only once it holds its agent id, and its own extension and custom-tool factories run before
 * that. While its factory loading runs ({@link withStartupLists}), each factory call the loaders make through
 * {@link runStartupFactory}, and work it starts, resolves `skill://` and `rule://` without a context against the
 * starting session's lists. Only those handlers read them; the published lists are untouched.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Rule } from "../capability/rule";
import type { Skill } from "../extensibility/skills";

/** The lists a starting session's own factories read. */
export interface StartupLists {
	readonly skills: readonly Skill[];
	readonly rules: readonly Rule[];
}

/** One run of a session's factory loading; its lists are dropped once the run settles. */
interface Loading {
	lists: StartupLists | undefined;
}

interface Scope {
	readonly loading: Loading;
	/** Set inside a factory call, the only place the lists are read. */
	readonly inFactory: boolean;
}

const startupScope = new AsyncLocalStorage<Scope>();

/** Runs `load`, part of a starting session's factory loading, so that its factory calls read `lists`. */
export async function withStartupLists<T>(lists: StartupLists, load: () => Promise<T>): Promise<T> {
	const loading: Loading = { lists };
	try {
		return await startupScope.run({ loading, inFactory: false }, load);
	} finally {
		loading.lists = undefined;
	}
}

/**
 * Calls one extension or custom-tool factory, so that inside {@link withStartupLists} it reads the starting session's
 * lists. Returns what `factory` returns. The loaders pass `() => Promise.resolve(factoryCall())`, so a promise-like
 * return's `then`, which `Promise.resolve` calls once as `await` would, also runs inside the scope.
 */
export function runStartupFactory<T>(factory: () => T): T {
	const scope = startupScope.getStore();
	return scope ? startupScope.run({ loading: scope.loading, inFactory: true }, factory) : factory();
}

/**
 * Runs `start`, a session's creation, outside any startup scope: a session created inside another session's factory
 * reads its own lists, not that factory's, and its own factory loading opens its own scope.
 */
export function withoutStartupLists<T>(start: () => T): T {
	return startupScope.exit(start);
}

/** The starting session's lists inside one of its factory calls while its factory loading runs; else undefined. */
export function startupLists(): StartupLists | undefined {
	const scope = startupScope.getStore();
	return scope?.inFactory ? scope.loading.lists : undefined;
}
