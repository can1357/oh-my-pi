import * as path from "node:path";
import { createRequire } from "node:module";

/** The module builds replace; null on disk. */
const PLACEHOLDER = path.resolve(import.meta.dir, "../src/codemode/embedded-wasm.ts");
const EMBEDDED_WASM = path.resolve(import.meta.dir, "../src/codemode/quickjs.wasm");

/**
 * Bun.build `files` that compile `quickjs-wasi/quickjs.wasm` into a binary or npm bundle as a file
 * asset and swap the checked-in null placeholder for its path. A compiled binary has no
 * node_modules for `loadQuickJSWasm()` to read the wasm from.
 */
export async function embeddedCodemodeFiles(): Promise<Record<string, string | Uint8Array>> {
	const wasmSource = createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm");
	const bytes = await Bun.file(wasmSource).bytes();
	return {
		[EMBEDDED_WASM]: bytes,
		[PLACEHOLDER]:
			'import wasmPath from "./quickjs.wasm" with { type: "file" };\n' +
			'import * as path from "node:path";\n' +
			"export const embeddedQuickJSWasmPath: string | null = path.resolve(import.meta.dir, wasmPath);\n",
	};
}
