import type { initWasm } from "./wasm.js";

export * from "./index.js";
export * from "./wasm.js";

/** Alias of `initWasm` for callers that distinguish the browser initialization path. */
export declare const initNativeWasm: typeof initWasm;

/** Identity of the WebAssembly native implementation behind the browser entrypoint. */
export interface BrowserNativeAddonStatus {
	path: "wasm32-wasip1";
	version: string;
	packageVersion: string;
	stale: false;
	target: "wasm32-wasip1";
}

/** Identity of the WebAssembly native implementation behind the browser entrypoint. */
export declare function nativeAddonStatus(): BrowserNativeAddonStatus;
