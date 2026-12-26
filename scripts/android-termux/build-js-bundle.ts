#!/usr/bin/env bun
/**
 * Build the split ESM JS/TS runtime bundle for running `oh-my-pi` on Android Termux
 * under a Bionic-native Bun runtime (without `--compile`).
 *
 * Usage:
 *   OUT_DIR=/content/omp_transfer bun scripts/android-termux/build-js-bundle.ts [--compress]
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { embeddedRelayExtensionFiles } from "../../packages/coding-agent/scripts/embed-relay-extension";
import { buildDocsIndexPayload } from "../../packages/coding-agent/scripts/generate-docs-index";
import { createJsonParsePlugin } from "../../packages/coding-agent/scripts/json-parse-plugin";
import { createLegacyPiVirtualModulePlugin } from "../../packages/coding-agent/scripts/legacy-pi-virtual-module";
import { createNativeNoticesPlugin } from "../../packages/coding-agent/scripts/native-notices-plugin";
import { runCommand } from "../../packages/coding-agent/scripts/run-command";
import { updateReleaseChecksums } from "../ci-release-checksums";

function parsePackageVersion(value: unknown, filePath: string): string {
	if (!isRecord(value) || typeof value.version !== "string" || value.version.trim().length === 0) {
		throw new Error(`Invalid package manifest (missing non-empty version): ${filePath}`);
	}
	return value.version.trim();
}

const compress = process.argv.includes("--compress");
const repoRoot = path.resolve(import.meta.dir, "..", "..");
const codingAgentDir = path.join(repoRoot, "packages", "coding-agent");
const statsDir = path.join(repoRoot, "packages", "stats");
const outDir = path.resolve(Bun.env.OUT_DIR ?? path.join(repoRoot, "dist", "android-termux"));
const stageRoot = path.resolve(Bun.env.BUNDLE_STAGE_DIR ?? "/tmp/omp_js_bundle_stage");
const bundleDir = path.join(stageRoot, "omp_js_bundle");

const pkgPath = path.join(codingAgentDir, "package.json");
const version = parsePackageVersion(await Bun.file(pkgPath).json(), pkgPath);

await fs.rm(bundleDir, { recursive: true, force: true });
await fs.mkdir(bundleDir, { recursive: true });
await fs.mkdir(outDir, { recursive: true });

console.log(`=== Building oh-my-pi v${version} JS/TS bundle ===`);
await runCommand(["bun", "run", "gen:stats"], statsDir);
let output: Bun.BuildOutput;
try {
	const docsPayload = await buildDocsIndexPayload();
	output = await Bun.build({
		entrypoints: [path.join(codingAgentDir, "src", "cli.ts")],
		outdir: bundleDir,
		root: repoRoot,
		target: "bun",
		format: "esm",
		splitting: true,
		external: ["@huggingface/transformers", "fastembed", "onnxruntime-node"],
		naming: { chunk: "chunks/[dir]/[name]-[hash].[ext]" },
		minify: { identifiers: false, keepNames: true },
		define: {
			"process.env.PI_BUNDLED": JSON.stringify("true"),
			"process.env.PI_DOCS_EMBED": JSON.stringify(docsPayload.payload),
		},
		files: {
			...(await embeddedRelayExtensionFiles()),
		},
		plugins: [createJsonParsePlugin(), await createLegacyPiVirtualModulePlugin(), createNativeNoticesPlugin()],
	});
} finally {
	await runCommand(["bun", "run", "gen:stats:reset"], statsDir);
}

if (!output.success) {
	console.error("BUILD FAILED:", output.logs);
	process.exit(1);
}

// Emit the canonical launch-CWD preload (`packages/coding-agent/scripts/omp.ts`)
// as a standalone module inside the bundle so `install-termux.sh` never maintains
// a duplicate preload copy.
const preloadOutput: Bun.BuildOutput = await Bun.build({
	entrypoints: [path.join(codingAgentDir, "scripts", "omp.ts")],
	outdir: bundleDir,
	root: repoRoot,
	target: "bun",
	format: "esm",
});
if (!preloadOutput.success) {
	console.error("PRELOAD BUILD FAILED:", preloadOutput.logs);
	process.exit(1);
}

// Record the emitted loader chunk's resolved `nativeDir` (`path.join(chunkDir, "..", "native")`)
// so `install-termux.sh` does not rely on a fragile hard-coded chunk path.
let nativeDirRel: string | null = null;
for (const artifact of output.outputs) {
	if (!artifact.path.endsWith(".js")) continue;
	const text = await Bun.file(artifact.path).text();
	if (text.includes("resolveLoaderCandidates") && text.includes("pi_natives.")) {
		const resolvedNativeDir = path.resolve(path.dirname(artifact.path), "..", "native");
		nativeDirRel = path.relative(bundleDir, resolvedNativeDir).split(path.sep).join("/");
		break;
	}
}
if (!nativeDirRel || nativeDirRel.startsWith("..")) {
	throw new Error("Could not determine emitted native loader chunk directory inside omp_js_bundle");
}
await Bun.write(path.join(bundleDir, ".termux-native-dir"), `${nativeDirRel}\n`);
console.log(`BUNDLE_OK outputs=${output.outputs.length + preloadOutput.outputs.length} dir=${bundleDir} nativeDir=${nativeDirRel}`);

if (compress) {
	const archiveName = `omp-js-bundle-${version}.tar.xz`;
	const archivePath = path.join(outDir, archiveName);
	const tmpTar = path.join(stageRoot, `omp-js-bundle-${version}.tar`);

	await runCommand(["tar", "-C", stageRoot, "-cf", tmpTar, "omp_js_bundle"], stageRoot);
	try {
		await runCommand(["sh", "-c", `xz -T0 -6 -f -c "$1" > "$2" && xz -t "$2"`, "_", tmpTar, archivePath], stageRoot);
	} finally {
		await fs.rm(tmpTar, { force: true });
	}

	const entries = await updateReleaseChecksums(
		path.join(outDir, "SHA256SUMS.txt"),
		[archivePath],
		["omp-js-bundle-*.tar.xz"],
	);
	const entry = entries.find(item => item.name === archiveName);
	if (!entry) {
		throw new Error(`Expected checksum entry for ${archiveName}`);
	}
	const bytes = Bun.file(archivePath).size;
	console.log(`ARCHIVE=${archivePath} bytes=${bytes} sha256=${entry.sha256}`);
}
