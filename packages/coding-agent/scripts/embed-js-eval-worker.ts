import * as path from "node:path";

const ENTRYPOINT = path.resolve(import.meta.dir, "../src/eval/js/standalone-process-entry.ts");
/** The module Windows compiled-binary builds replace; null on disk. */
const PLACEHOLDER = path.resolve(import.meta.dir, "../src/eval/js/embedded-standalone-worker.ts");
const EMBEDDED_ZST = path.resolve(import.meta.dir, "../src/eval/js/standalone-worker.generated.mjs.zst");

const EMBEDDED_JS_EVAL_WORKER_ZSTD_LEVEL = 19;

let generated: Promise<{ compressed: Uint8Array; hash: string }> | undefined;

async function buildStandaloneJsEvalWorker(repoRoot: string): Promise<{ compressed: Uint8Array; hash: string }> {
	const result = await Bun.build({
		entrypoints: [ENTRYPOINT],
		root: repoRoot,
		target: "bun",
		format: "esm",
		minify: true,
		throw: false,
	});
	if (!result.success || result.outputs.length === 0) {
		throw new Error(`Standalone JS eval worker bundle failed:\n${result.logs.map(log => log.message).join("\n")}`);
	}
	const bytes = new Uint8Array(await result.outputs[0].arrayBuffer());
	const hash = Bun.hash(bytes).toString(16).padStart(16, "0");
	const compressed = await Bun.zstdCompress(bytes, { level: EMBEDDED_JS_EVAL_WORKER_ZSTD_LEVEL });
	return { compressed, hash };
}

/**
 * Bun.build `files` that embed a standalone JS eval worker bundle into Windows compiled binaries
 * as a zstd-compressed asset. Spawning that extracted script with `BUN_BE_BUN=1` avoids Bun's
 * Windows standalone-executable resolver bug for packages whose entry lives in a subdirectory.
 */
export async function embeddedJsEvalWorkerFiles(repoRoot: string): Promise<Record<string, string | Uint8Array>> {
	generated ??= buildStandaloneJsEvalWorker(repoRoot);
	const { compressed, hash } = await generated;
	return {
		[EMBEDDED_ZST]: compressed,
		[PLACEHOLDER]:
			'import * as path from "node:path";\n' +
			'import zstPath from "./standalone-worker.generated.mjs.zst" with { type: "file" };\n' +
			"export const embeddedJsEvalWorkerZstPath: string | null = path.resolve(import.meta.dir, zstPath);\n" +
			`export const embeddedJsEvalWorkerHash: string | null = ${JSON.stringify(hash)};\n`,
	};
}
