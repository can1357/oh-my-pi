/**
 * Runtime detection and lazy builtin loading for the optional Bun layer.
 * No static `bun*` or `node:*` imports appear here so browser bundlers can include this module.
 */

/** Minimal shape of the global Bun object used for feature detection. */
export type RawBun = Record<string, unknown>;

/** Error thrown when a Bun or host-only capability is requested in an unsupported runtime. */
export class UnsupportedRuntimeError extends Error {
	/** Name of the unavailable feature. */
	readonly feature: string;

	constructor(feature: string, message?: string) {
		super(message ?? `${feature} is not supported in this runtime`);
		this.name = "UnsupportedRuntimeError";
		this.feature = feature;
	}
}

/** Symbol storing the native Bun object replaced by `installBunPolyfill` (or `undefined`). */
export const BUN_POLYFILL_ORIGINAL = Symbol.for("@oh-my-pi/pi-utils/bun.polyfill.original");

/** Return the global Bun runtime object when executing under Bun. */
export function getRawBun(): RawBun | undefined {
	const candidate: unknown = Reflect.get(globalThis, "Bun");
	if (candidate === null || (typeof candidate !== "object" && typeof candidate !== "function")) return undefined;
	if (Object.prototype.hasOwnProperty.call(candidate, BUN_POLYFILL_ORIGINAL)) {
		const original: unknown = Reflect.get(candidate, BUN_POLYFILL_ORIGINAL);
		return original !== null && (typeof original === "object" || typeof original === "function")
			? (original as RawBun)
			: undefined;
	}
	return candidate as RawBun;
}

/** True when executing under the Bun runtime (a polyfilled global does not count as native Bun). */
export const isBun: boolean = getRawBun() !== undefined;

function getProcess(): Record<string, unknown> | undefined {
	const candidate: unknown = Reflect.get(globalThis, "process");
	if (candidate !== null && (typeof candidate === "object" || typeof candidate === "function")) {
		return candidate as Record<string, unknown>;
	}
	return undefined;
}

function isNodeRuntime(): boolean {
	if (isBun) return false;
	const proc = getProcess();
	const versions = proc?.versions;
	if (!versions || typeof versions !== "object") return false;
	return typeof (versions as Record<string, unknown>).node === "string";
}

/** True when executing under Node.js (including Node-compatible runtimes without Bun). */
export const isNode: boolean = isNodeRuntime();

/** True when executing in a browser (window/document available and neither Bun nor Node). */
export const isBrowser: boolean =
	!isBun &&
	!isNode &&
	(Reflect.get(globalThis, "window") !== undefined || Reflect.get(globalThis, "document") !== undefined);

const builtinCache = new Map<string, unknown>();

/** Synchronously load a Bun or Node builtin module without any static import. */
export function loadBuiltinSync<T = unknown>(specifier: string): T {
	const cached = builtinCache.get(specifier);
	if (cached !== undefined) return cached as T;
	if (isBrowser && !specifier.startsWith("bun:")) {
		throw new UnsupportedRuntimeError(specifier, `Cannot load builtin "${specifier}" in a browser runtime`);
	}
	const proc = getProcess();
	const getBuiltinModule = proc?.getBuiltinModule;
	if (typeof getBuiltinModule === "function") {
		const mod = (getBuiltinModule as (id: string) => unknown).call(proc, specifier);
		if (mod !== undefined) {
			builtinCache.set(specifier, mod);
			return mod as T;
		}
	}
	const globalRequire: unknown = Reflect.get(globalThis, "require");
	if (typeof globalRequire === "function") {
		const mod = (globalRequire as (id: string) => unknown)(specifier);
		builtinCache.set(specifier, mod);
		return mod as T;
	}
	throw new UnsupportedRuntimeError(specifier, `Unable to load builtin "${specifier}" in this runtime`);
}

function detectMainThread(): boolean {
	const raw = getRawBun();
	if (typeof raw?.isMainThread === "boolean") return raw.isMainThread;
	if (!isNode) return true;
	try {
		const workerThreads = loadBuiltinSync<{ isMainThread?: boolean }>("node:worker_threads");
		return workerThreads.isMainThread !== false;
	} catch {
		return true;
	}
}

/** Bun version string when running under Bun. */
export const bunVersion: string | undefined = (() => {
	const version = getRawBun()?.version;
	return typeof version === "string" ? version : undefined;
})();

function processArgv(): string[] {
	const proc = getProcess();
	const argv = proc?.argv;
	if (Array.isArray(argv)) return argv.filter((item): item is string => typeof item === "string");
	return [];
}

/** Entry script path reported by Bun, or `process.argv[1]` on Node. */
export const bunMain: string = (() => {
	const main = getRawBun()?.main;
	if (typeof main === "string") return main;
	if (isNode) return processArgv()[1] ?? "";
	return "";
})();

/** Process argument vector reported by Bun, or `process.argv` on Node. */
export const bunArgv: readonly string[] = (() => {
	const argv = getRawBun()?.argv;
	if (Array.isArray(argv)) return argv.filter((item): item is string => typeof item === "string");
	return processArgv();
})();

/** Whether execution is on the main thread of the runtime. */
export const isMainThread: boolean = detectMainThread();

const browserEnv: Record<string, string | undefined> = {};

function resolveEnvTarget(): Record<string, string | undefined> {
	const rawEnv = getRawBun()?.env;
	if (rawEnv !== null && typeof rawEnv === "object") return rawEnv as Record<string, string | undefined>;
	const procEnv = getProcess()?.env;
	if (procEnv !== null && typeof procEnv === "object") return procEnv as Record<string, string | undefined>;
	return browserEnv;
}

/** Environment variables from Bun, Node, or an empty browser map. */
export const env: Record<string, string | undefined> = resolveEnvTarget();

/** Runtime version string: Bun version on Bun, Node version on Node, and a placeholder otherwise. */
export function detectRuntimeVersion(): string {
	if (bunVersion) return bunVersion;
	if (isNode) {
		const version = getProcess()?.version;
		if (typeof version === "string") return version;
	}
	return "0.0.0";
}

/** Trigger garbage collection when the runtime exposes it. */
export function gc(force = false): void {
	const raw = getRawBun();
	if (typeof raw?.gc === "function") {
		(raw.gc as (force?: boolean) => void)(force);
		return;
	}
	const globalGc: unknown = Reflect.get(globalThis, "gc");
	if (typeof globalGc === "function") {
		(globalGc as (force?: boolean) => void)(force);
	}
}

/** Return a feature from the global Bun object (supporting dotted paths) or throw `UnsupportedRuntimeError`. */
export function requireBun<T = unknown>(feature: string): T {
	if (feature.startsWith("bun:")) {
		if (!isBun) throw new UnsupportedRuntimeError(feature);
		return loadBuiltinSync<T>(feature);
	}
	const raw = getRawBun();
	if (!raw) throw new UnsupportedRuntimeError(feature);
	let current: unknown = raw;
	for (const part of feature.split(".")) {
		if (current === null || (typeof current !== "object" && typeof current !== "function")) {
			throw new UnsupportedRuntimeError(feature);
		}
		current = Reflect.get(current, part);
		if (current === undefined) throw new UnsupportedRuntimeError(feature);
	}
	return current as T;
}
