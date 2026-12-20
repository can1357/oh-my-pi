#!/usr/bin/env bun
/**
 * Generate or update a `sha256sum`-compatible checksums file for release assets.
 *
 * Usage:
 *   bun scripts/ci-release-checksums.ts <out-file> <asset>...
 *   bun scripts/ci-release-checksums.ts --update [--replace-glob <pattern>]... <out-file> <asset>...
 *
 * Each `<asset>` is hashed and written as a `<sha256>  <basename>` line,
 * sorted by basename, so the result can be verified after download with
 * `sha256sum -c SHA256SUMS.txt` (or `shasum -a 256 -c` on macOS).
 *
 * With `--update`, existing entries in `<out-file>` whose files still exist
 * alongside `<out-file>` are preserved unless replaced by a new `<asset>` or
 * matched by `--replace-glob`, preventing duplicate or stale entries across
 * repeated builds into the same output directory.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";

export interface ChecksumEntry {
	name: string;
	sha256: string;
}

const SHA256_LINE_RE = /^([0-9a-fA-F]{64})  \*?([^\s/]+)$/;

export function formatChecksums(entries: readonly ChecksumEntry[]): string {
	return entries
		.slice()
		.sort((a, b) => a.name.localeCompare(b.name))
		.map(({ sha256, name }) => `${sha256}  ${name}\n`)
		.join("");
}

export async function hashAsset(assetPath: string): Promise<ChecksumEntry> {
	const hasher = new Bun.CryptoHasher("sha256");
	for await (const chunk of Bun.file(assetPath).stream()) {
		hasher.update(chunk);
	}
	return { name: path.basename(assetPath), sha256: hasher.digest("hex") };
}

async function writeAtomic(outFile: string, content: string): Promise<void> {
	const tmpFile = `${outFile}.tmp.${process.pid}.${Date.now()}`;
	try {
		await Bun.write(tmpFile, content);
		await fs.rename(tmpFile, outFile);
	} catch (err) {
		await fs.rm(tmpFile, { force: true }).catch(() => {});
		throw err;
	}
}

export async function writeReleaseChecksums(outFile: string, assetPaths: readonly string[]): Promise<ChecksumEntry[]> {
	const entries = await Promise.all(assetPaths.map(hashAsset));
	await writeAtomic(outFile, formatChecksums(entries));
	return entries;
}

export async function updateReleaseChecksums(
	outFile: string,
	assetPaths: readonly string[],
	replaceGlobs: readonly string[] = [],
): Promise<ChecksumEntry[]> {
	const outDir = path.dirname(path.resolve(outFile));
	const newEntries = await Promise.all(assetPaths.map(hashAsset));
	const replacedNames = new Set(newEntries.map(entry => entry.name));
	const matchers = replaceGlobs.map(pattern => new Bun.Glob(pattern));

	const merged = new Map<string, ChecksumEntry>();
	const existingFile = Bun.file(outFile);
	if (await existingFile.exists()) {
		const text = await existingFile.text();
		for (const rawLine of text.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line || line.startsWith("#")) continue;
			const match = SHA256_LINE_RE.exec(line);
			if (!match) continue;
			const [, sha256, name] = match;
			if (!sha256 || !name) continue;
			if (replacedNames.has(name)) continue;
			if (matchers.some(glob => glob.match(name))) continue;
			if (!(await Bun.file(path.join(outDir, name)).exists())) continue;
			merged.set(name, { name, sha256: sha256.toLowerCase() });
		}
	}

	for (const entry of newEntries) {
		merged.set(entry.name, entry);
	}

	const finalEntries = [...merged.values()];
	await writeAtomic(outFile, formatChecksums(finalEntries));
	return finalEntries;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	let update = false;
	const replaceGlobs: string[] = [];
	const positional: string[] = [];

	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--update") {
			update = true;
		} else if (arg === "--replace-glob") {
			const pattern = args[++i];
			if (!pattern) {
				throw new Error("--replace-glob requires a glob pattern argument");
			}
			replaceGlobs.push(pattern);
		} else if (arg === "--") {
			positional.push(...args.slice(i + 1));
			break;
		} else {
			positional.push(arg);
		}
	}

	const [outFile, ...assetPaths] = positional;
	if (!outFile || assetPaths.length === 0) {
		throw new Error("usage: ci-release-checksums.ts [--update [--replace-glob <pattern>]...] <out-file> <asset>...");
	}

	const entries = update
		? await updateReleaseChecksums(outFile, assetPaths, replaceGlobs)
		: await writeReleaseChecksums(outFile, assetPaths);
	console.log(`Wrote ${entries.length} checksum(s) to ${outFile}`);
}

if (import.meta.main) {
	await main();
}
