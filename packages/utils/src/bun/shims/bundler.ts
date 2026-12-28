/**
 * Bundler helpers that redirect `"bun"` and `"bun:*"` virtual modules to browser-safe shims.
 * Compatible with esbuild, `Bun.build`, and Vite resolve hooks.
 */

/** Virtual module specifiers covered by the browser shims. */
export const BUN_VIRTUAL_MODULES = ["bun", "bun:sqlite", "bun:ffi", "bun:jsc"] as const;

/** Mapping from virtual Bun specifier to its `@oh-my-pi/pi-utils` shim subpath. */
export const bunShimMap: Record<(typeof BUN_VIRTUAL_MODULES)[number], string> = {
	bun: "@oh-my-pi/pi-utils/bun/shims/bun",
	"bun:sqlite": "@oh-my-pi/pi-utils/bun/shims/sqlite",
	"bun:ffi": "@oh-my-pi/pi-utils/bun/shims/ffi",
	"bun:jsc": "@oh-my-pi/pi-utils/bun/shims/jsc",
};

/** Arguments passed to an esbuild/Bun.build `onResolve` callback. */
export interface BunResolveArgs {
	path: string;
	importer?: string;
	[key: string]: unknown;
}

/** Result returned by an esbuild/Bun.build `onResolve` callback. */
export interface BunResolveResult {
	path: string;
	external?: boolean;
	[key: string]: unknown;
}

/** Minimal plugin build API shared by esbuild and `Bun.build`. */
export interface BunWebPluginBuild {
	onResolve(
		options: { filter: RegExp },
		callback: (args: BunResolveArgs) => BunResolveResult | null | undefined,
	): void;
}

/** Resolve plugin compatible with esbuild, `Bun.build`, and Vite. */
export interface BunWebPlugin {
	name: string;
	enforce: "pre";
	setup(build: BunWebPluginBuild): void;
	resolveId(source: string): string | null;
}

function resolveBunShim(specifier: string): string | undefined {
	if (!Object.hasOwn(bunShimMap, specifier)) return undefined;
	return bunShimMap[specifier as (typeof BUN_VIRTUAL_MODULES)[number]];
}

function absoluteShimPath(subpath: string): string {
	const filename = `${subpath.slice(subpath.lastIndexOf("/") + 1)}.ts`;
	const pathname = decodeURIComponent(new URL(`./${filename}`, import.meta.url).pathname);
	return /^\/[A-Za-z]:\//.test(pathname) ? pathname.slice(1) : pathname;
}

function resolveBunShimPath(specifier: string): string | undefined {
	const subpath = resolveBunShim(specifier);
	return subpath ? absoluteShimPath(subpath) : undefined;
}

/** Create a bundler plugin that rewrites `"bun"` and `"bun:*"` imports to the browser shims. */
export function createBunWebPlugin(): BunWebPlugin {
	return {
		name: "pi-utils-bun-web-shim",
		enforce: "pre",
		setup(build) {
			build.onResolve({ filter: /^bun(?::|$)/ }, args => {
				const path = resolveBunShimPath(args.path);
				return path ? { path } : undefined;
			});
		},
		resolveId(source) {
			return resolveBunShimPath(source) ?? null;
		},
	};
}
