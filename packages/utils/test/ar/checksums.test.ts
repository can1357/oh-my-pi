import { expect, it } from "bun:test";
import { crc16Arc, crc32, crc64 } from "@oh-my-pi/pi-utils/ar/checksums";

// Containers store these exact values on the wire; if any drifts (e.g. Bun.hash.crc32 seed semantics stop matching
// zlib chaining), every archive CRC verification in ar/ starts rejecting valid archives.
const CHECK = new TextEncoder().encode("123456789");

/** Each checksum of `bytes`, seeded with the checksum of `prefix` when given. */
it.each<[string, (bytes: Uint8Array, prefix?: Uint8Array) => number | bigint, number | bigint, number | bigint]>([
	["CRC-32/IEEE", (bytes, prefix) => crc32(bytes, prefix && crc32(prefix)), 0xcbf43926, 0],
	["CRC-64/XZ", (bytes, prefix) => crc64(bytes, prefix && crc64(prefix)), 0x995dc9bbdf1939fan, 0n],
	["CRC-16/ARC", (bytes, prefix) => crc16Arc(bytes, prefix && crc16Arc(prefix)), 0xbb3d, 0],
])("computes the %s check value and chains via seed", (_name, checksum, check, empty) => {
	expect(checksum(CHECK)).toBe(check);
	expect(checksum(CHECK.subarray(4), CHECK.subarray(0, 4))).toBe(check);
	expect(checksum(new Uint8Array(0))).toBe(empty);
});
