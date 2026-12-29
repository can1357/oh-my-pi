/**
 * Minimal zero-fallback lazy accessors for `bun:sqlite` and `bun:ffi`.
 *
 * Used by `@oh-my-pi/pi-utils` modules so importing the package never pulls
 * pure-JS polyfill code into Bun clients while still avoiding static `bun:*`
 * imports on Node or browser runtimes.
 */
import type { BrowserSqliteAdapter, SqliteDatabase } from "./types";

const SQLITE_ADAPTER_SYMBOL = Symbol.for("@oh-my-pi/pi-utils/bun.sqliteAdapter");

type SqliteDatabaseConstructor = new (filename?: string, options?: Record<string, unknown>) => SqliteDatabase;

interface BunSqliteModule {
	Database: SqliteDatabaseConstructor;
}

interface BunFfiModule {
	dlopen: (...args: unknown[]) => unknown;
	FFIType: Record<string, number>;
	ptr: (...args: unknown[]) => unknown;
	CString: (...args: unknown[]) => unknown;
	toArrayBuffer: (...args: unknown[]) => unknown;
}

const isBunRuntime = typeof Reflect.get(globalThis, "Bun") === "object" && Reflect.get(globalThis, "Bun") !== null;

function loadBuiltin<T>(specifier: string): T {
	const proc: unknown = Reflect.get(globalThis, "process");
	const getBuiltin: unknown =
		proc !== null && typeof proc === "object" ? Reflect.get(proc, "getBuiltinModule") : undefined;
	if (typeof getBuiltin === "function") {
		const mod = (getBuiltin as (id: string) => unknown).call(proc, specifier);
		if (mod !== undefined) return mod as T;
	}
	throw new Error(`"${specifier}" is not available in this runtime.`);
}

/** Read the process-wide injectable SQLite adapter, when registered by a web/non-Bun host. */
export function getRegisteredSqliteAdapter(): BrowserSqliteAdapter | null {
	const adapter: unknown = Reflect.get(globalThis, SQLITE_ADAPTER_SYMBOL);
	return adapter !== null && typeof adapter === "object" ? (adapter as BrowserSqliteAdapter) : null;
}

/** Set the process-wide injectable SQLite adapter and return the previous value. */
export function setRegisteredSqliteAdapter(adapter: BrowserSqliteAdapter | null): BrowserSqliteAdapter | null {
	const previous = getRegisteredSqliteAdapter();
	Reflect.set(globalThis, SQLITE_ADAPTER_SYMBOL, adapter);
	return previous;
}

function adapterConstructor(adapter: BrowserSqliteAdapter): SqliteDatabaseConstructor {
	const target = function SqliteDatabaseAdapter(): void {};
	return new Proxy(target, {
		construct(_target, args): object {
			const filename = typeof args[0] === "string" ? args[0] : ":memory:";
			const rawOpts = args[1];
			const options =
				rawOpts !== null && typeof rawOpts === "object" ? (rawOpts as Record<string, unknown>) : undefined;
			if (adapter.Database) return new adapter.Database(filename, options);
			return adapter.openDatabase(filename, options);
		},
	}) as unknown as SqliteDatabaseConstructor;
}

/** Lightweight lazy `bun:sqlite` accessor with zero polyfill bundle overhead. */
export const sqlite = {
	get isAvailable(): boolean {
		return isBunRuntime || getRegisteredSqliteAdapter() !== null;
	},
	get Database(): SqliteDatabaseConstructor {
		const adapter = getRegisteredSqliteAdapter();
		if (adapter) return adapterConstructor(adapter);
		return loadBuiltin<BunSqliteModule>("bun:sqlite").Database;
	},
	openDatabase(filename = ":memory:", options?: Record<string, unknown>): SqliteDatabase {
		const adapter = getRegisteredSqliteAdapter();
		if (adapter) return adapter.openDatabase(filename, options);
		const DatabaseCtor = loadBuiltin<BunSqliteModule>("bun:sqlite").Database;
		return new DatabaseCtor(filename, options);
	},
};

/** Lightweight lazy `bun:ffi` accessor with zero polyfill bundle overhead. */
export const ffi = {
	isAvailable: isBunRuntime,
	get dlopen(): (...args: unknown[]) => unknown {
		return loadBuiltin<BunFfiModule>("bun:ffi").dlopen;
	},
	get FFIType(): Record<string, number> {
		return loadBuiltin<BunFfiModule>("bun:ffi").FFIType;
	},
	get ptr(): (...args: unknown[]) => unknown {
		return loadBuiltin<BunFfiModule>("bun:ffi").ptr;
	},
	get CString(): (...args: unknown[]) => unknown {
		return loadBuiltin<BunFfiModule>("bun:ffi").CString;
	},
	get toArrayBuffer(): (...args: unknown[]) => unknown {
		return loadBuiltin<BunFfiModule>("bun:ffi").toArrayBuffer;
	},
};
