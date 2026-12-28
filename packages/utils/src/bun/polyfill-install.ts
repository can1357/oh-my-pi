/**
 * Side-effect-free installer for a Bun-compatible `globalThis.Bun` on non-Bun runtimes.
 * The automatic install lives exclusively in `polyfill.ts`; `@oh-my-pi/pi-utils/bun` re-exports this module.
 */
import { BUN_POLYFILL_ORIGINAL } from "./detect";
import { registerFileSystem } from "./fs";
import { bun, env, getShell } from "./index";
import { registerSqlite } from "./process";
import type { BunPolyfillOptions } from "./types";

/** Install a Bun-compatible global object on non-Bun runtimes, returning whether it was installed. */
export function installBunPolyfill(options?: BunPolyfillOptions): boolean {
	if (options?.fs) registerFileSystem(options.fs);
	if (options?.sqlite) registerSqlite(options.sqlite);
	if (options?.env) {
		for (const key in options.env) {
			if (!Object.hasOwn(options.env, key)) continue;
			env[key] = options.env[key];
		}
	}

	const existing: unknown = Reflect.get(globalThis, "Bun");
	if (existing !== undefined && !options?.force) return false;

	let original: unknown = existing;
	if (
		existing !== null &&
		(typeof existing === "object" || typeof existing === "function") &&
		Object.prototype.hasOwnProperty.call(existing, BUN_POLYFILL_ORIGINAL)
	) {
		original = Reflect.get(existing, BUN_POLYFILL_ORIGINAL);
	}

	const polyfill: Record<PropertyKey, unknown> = {};
	Object.defineProperties(polyfill, Object.getOwnPropertyDescriptors(bun));
	Object.defineProperty(polyfill, "$", {
		enumerable: true,
		configurable: true,
		get() {
			return getShell();
		},
	});
	Object.defineProperty(polyfill, BUN_POLYFILL_ORIGINAL, {
		value: original,
		enumerable: false,
		configurable: true,
		writable: true,
	});
	try {
		Object.defineProperty(globalThis, "Bun", {
			value: polyfill,
			configurable: true,
			writable: true,
			enumerable: true,
		});
	} catch (error) {
		// Native Bun exposes `Bun` as a non-configurable, read-only global that cannot be redefined.
		if (existing !== undefined) return true;
		throw error;
	}
	return true;
}
