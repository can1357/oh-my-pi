import { expect, it } from "bun:test";
import { BLOB_PREFIX, isBlobRef, isUnresolvedBlobRef, parseBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";

const hash = "a".repeat(64);
const ref = `${BLOB_PREFIX}${hash}`;

it.each([
	[ref, hash],
	[`${BLOB_PREFIX}${hash.toUpperCase()}`, null],
])("recognizes bare blob refs but only parses lowercase hashes: %s", (input, expected) => {
	expect(isBlobRef(input)).toBe(true);
	expect(parseBlobRef(input)).toBe(expected);
	expect(isUnresolvedBlobRef(input)).toBe(expected !== null);
});

it.each([
	[`data:image/png;base64,${ref}`, true],
	["data:image/png;base64,ZmFrZQ==", false],
	["https://cdn.example/shot.png", false],
	[undefined, false],
] as const)("classifies %s as an unresolved blob=%s", (input, expected) => {
	expect(isUnresolvedBlobRef(input)).toBe(expected);
});
