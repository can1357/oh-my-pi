#!/usr/bin/env bun

import * as fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import * as path from "node:path";

const packageDir = path.join(import.meta.dir, "..");
const repoRoot = path.join(packageDir, "..", "..");

const outputPath = path.join(packageDir, "dist", "omp-android-arm64");
const packagedBinaryPath = path.join(packageDir, "binaries", "omp-android-arm64");

async function runCommand(command: string[]): Promise<void> {
	const proc = Bun.spawn(command, {
		cwd: packageDir,
		stdout: "inherit",
		stderr: "inherit",
	});
	const exitCode = await proc.exited;
	if (exitCode !== 0) {
		throw new Error(`Command failed with exit code ${exitCode}: ${command.join(" ")}`);
	}
}

async function stageAndroidBinary(): Promise<void> {
	const outputDir = path.dirname(outputPath);
	await fs.mkdir(outputDir, { recursive: true });
	const stagedBinaryPath = path.join(outputDir, `.omp-android-arm64-${randomUUID()}`);
	let committed = false;
	try {
		await fs.copyFile(packagedBinaryPath, stagedBinaryPath);
		await fs.rename(stagedBinaryPath, outputPath);
		committed = true;
	} finally {
		if (!committed) await fs.rm(stagedBinaryPath, { force: true });
	}
}

async function buildAndroidBinary(): Promise<void> {
	if (process.platform !== "linux") {
		throw new Error("Android cross-build requires a Linux build host");
	}

	if (!process.argv.includes("--use-staged-addon")) {
		await runCommand(["bun", "../../scripts/bazel-natives.ts", "android-arm64", "--dest", "../natives/native"]);
	}
	await runCommand(["bun", path.join(repoRoot, "scripts", "ci-release-build-binaries.ts"), "--targets=android-arm64"]);
	await stageAndroidBinary();
}

if (import.meta.main) await buildAndroidBinary();
