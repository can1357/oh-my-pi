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
import { buildDocsIndexPayload } from "../../packages/coding-agent/scripts/generate-docs-index.ts";
import { embeddedRelayExtensionFiles } from "../../packages/coding-agent/scripts/embed-relay-extension.ts";
import { createJsonParsePlugin } from "../../packages/coding-agent/scripts/json-parse-plugin.ts";
import { createLegacyPiVirtualModulePlugin } from "../../packages/coding-agent/scripts/legacy-pi-virtual-module.ts";

const compress = process.argv.includes("--compress");
const repoRoot = path.resolve(import.meta.dir, "..", "..");
const outDir = path.resolve(Bun.env.OUT_DIR ?? path.join(repoRoot, "dist", "android-termux"));
const stageRoot = path.resolve(Bun.env.BUNDLE_STAGE_DIR ?? "/tmp/omp_js_bundle_stage");
const bundleDir = path.join(stageRoot, "omp_js_bundle");

const pkgJson = JSON.parse(
	await fs.readFile(path.join(repoRoot, "packages", "coding-agent", "package.json"), "utf8"),
) as { version: string };
const version = pkgJson.version;

await fs.rm(bundleDir, { recursive: true, force: true });
await fs.mkdir(bundleDir, { recursive: true });
await fs.mkdir(outDir, { recursive: true });

console.log(`=== Building oh-my-pi v${version} JS/TS bundle ===`);
const output = await Bun.build({
	entrypoints: [path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts")],
	outdir: bundleDir,
	root: repoRoot,
	target: "bun",
	format: "esm",
	splitting: true,
	external: ["@huggingface/transformers", "fastembed", "onnxruntime-node"],
	naming: { chunk: "chunks/[dir]/[name]-[hash].[ext]" },
	minify: { identifiers: false, keepNames: true },
	define: {
		"process.env.PI_DOCS_EMBED": JSON.stringify((await buildDocsIndexPayload()).payload),
	},
	files: {
		...(await embeddedRelayExtensionFiles()),
	},
	plugins: [createJsonParsePlugin(), await createLegacyPiVirtualModulePlugin()],
});

if (!output.success) {
	console.error("BUILD FAILED:", output.logs);
	process.exit(1);
}

console.log(`BUNDLE_OK outputs=${output.outputs.length} dir=${bundleDir}`);

if (compress) {
	const archiveName = `omp-js-bundle-${version}.tar.xz`;
	const archivePath = path.join(outDir, archiveName);
	const tmpTar = path.join(stageRoot, `omp-js-bundle-${version}.tar`);

	const tarProc = Bun.spawnSync(["tar", "-C", stageRoot, "-cf", tmpTar, "omp_js_bundle"], {
		stdout: "inherit",
		stderr: "inherit",
	});
	if (tarProc.exitCode !== 0) {
		throw new Error(`tar failed with exit code ${tarProc.exitCode}`);
	}

	const xzProc = Bun.spawnSync(["sh", "-c", `xz -T0 -6 -f -c "$1" > "$2" && xz -t "$2"`, "_", tmpTar, archivePath], {
		stdout: "inherit",
		stderr: "inherit",
	});
	await fs.rm(tmpTar, { force: true });
	if (xzProc.exitCode !== 0) {
		throw new Error(`xz failed with exit code ${xzProc.exitCode}`);
	}

	const shaProc = Bun.spawnSync(["sha256sum", archivePath], { stdout: "pipe", stderr: "inherit" });
	if (shaProc.exitCode !== 0) {
		throw new Error(`sha256sum failed with exit code ${shaProc.exitCode}`);
	}
	const sha = shaProc.stdout.toString().trim().split(/\s+/)[0];
	const stat = await fs.stat(archivePath);
	await fs.appendFile(path.join(outDir, "SHA256SUMS.txt"), `${sha}  ${archiveName}\n`);
	console.log(`ARCHIVE=${archivePath} bytes=${stat.size} sha256=${sha}`);
}
