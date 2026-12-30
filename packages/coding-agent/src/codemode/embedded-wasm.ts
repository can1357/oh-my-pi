// Always null on disk. Compiled-binary and npm-bundle builds replace this module in memory with a
// `$bunfs`/asset path to the embedded `quickjs.wasm` (scripts/embed-codemode-wasm.ts); a source
// checkout reads the wasm from the installed `quickjs-wasi` package instead.

/** Path to the QuickJS wasm embedded in this build; null when running from source. */
export const embeddedQuickJSWasmPath: string | null = null;
