import { expect } from "bun:test";
import { type ArchiveLimits, DEFAULT_ARCHIVE_LIMITS } from "../../src/ar/limits";
import { type ByteSource, memoryByteSource } from "../../src/ar/source";
import type { ArchiveFormat, ArchiveIndexEntry, FormatReader } from "../../src/ar/types";
import { arFixture, extractLargestMember } from "../ar/fixtures";

const decoder = new TextDecoder();

/** Indexes `input` (bytes or an `ar/` fixture name) with `read` under the default limits plus `overrides`. */
export async function indexWith(
	read: FormatReader,
	input: Uint8Array | string,
	overrides: Partial<ArchiveLimits> = {},
): Promise<ArchiveIndexEntry[]> {
	const bytes = typeof input === "string" ? await arFixture(input) : input;
	return read(memoryByteSource(bytes), { limits: { ...DEFAULT_ARCHIVE_LIMITS, ...overrides } });
}

export function findEntry(entries: readonly ArchiveIndexEntry[], memberPath: string): ArchiveIndexEntry {
	const entry = entries.find(candidate => candidate.path === memberPath);
	if (!entry) throw new Error(`Missing test entry ${memberPath}`);
	return entry;
}

/** Reads a member's bytes through its storage source. */
export async function readMember(entry: ArchiveIndexEntry): Promise<Uint8Array> {
	if (entry.storage?.type !== "member") throw new Error(`Test entry ${entry.path} is not a member`);
	return entry.storage.source.read(entry.size, entry.path);
}

export async function memberText(entries: readonly ArchiveIndexEntry[], memberPath: string): Promise<string> {
	return decoder.decode(await readMember(findEntry(entries, memberPath)));
}

export const sha256 = (bytes: Uint8Array): string => Bun.SHA256.hash(bytes, "hex");

export function indexOfBytes(bytes: Uint8Array, needle: string | Uint8Array): number {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).indexOf(needle);
}

/** A source over `bytes` that records every range it serves. */
export function countingSource(
	bytes: Uint8Array,
): ByteSource & { reads: Array<[number, number]>; bytesRead(): number } {
	const reads: Array<[number, number]> = [];
	return {
		size: bytes.byteLength,
		reads,
		bytesRead: () => reads.reduce((sum, [start, end]) => sum + end - start, 0),
		async read(start, end) {
			reads.push([start, end]);
			return bytes.subarray(start, end);
		},
	};
}

/**
 * Each `[overrides, expected]` must fail with `expected` (a message fragment or error class): `maxMemberSize` when
 * extracting the largest member, so an oversized member never blocks the listing; any other limit while indexing.
 */
export async function expectLimitFailures(
	format: ArchiveFormat,
	read: FormatReader,
	input: Uint8Array | string,
	cases: ReadonlyArray<readonly [Partial<ArchiveLimits>, unknown]>,
): Promise<void> {
	for (const [overrides, expected] of cases) {
		const indexed = indexWith(read, input, overrides);
		const run =
			"maxMemberSize" in overrides
				? indexed.then(entries =>
						extractLargestMember(format, entries, { ...DEFAULT_ARCHIVE_LIMITS, ...overrides }),
					)
				: indexed;
		await expect(run).rejects.toThrow(expected);
	}
}
