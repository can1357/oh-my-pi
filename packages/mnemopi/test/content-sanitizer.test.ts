import { expect, it } from "bun:test";
import {
	computeSha256,
	isDataUri,
	looksLikeBase64Blob,
	parseDataUri,
	sanitizeContent,
	shannonEntropy,
	storeBlob,
} from "@oh-my-pi/pi-mnemopi/core/content-sanitizer";
import { TempDir } from "@oh-my-pi/pi-utils";
import { env } from "./helpers/Umnemopi2";

const encoded = Buffer.from(Uint8Array.from({ length: 150_000 }, (_, i) => i & 0xff)).toString("base64");
const prose = "This is a normal paragraph of English text with recognizable letter patterns. ".repeat(3000);
const dataUri = "data:text/plain;base64,SGVsbG8=";

it("recognizes data URIs and parses explicit and default MIME types while rejecting invalid data", () => {
	expect(isDataUri(dataUri)).toBe(true);
	expect(isDataUri("Hello world")).toBe(false);
	for (const [mime, expected] of [
		["text/plain", "text/plain"],
		["", "application/octet-stream"],
	]) {
		expect(parseDataUri(`data:${mime};base64,SGVsbG8=`)).toEqual([expected, Buffer.from("Hello")]);
	}
	expect(parseDataUri("data:text/plain;base64,!!!not-valid!!!")).toBeNull();
	expect(parseDataUri("just text")).toBeNull();
});

it("isolates encoded blobs from code, large prose, and repeated characters", () => {
	expect(looksLikeBase64Blob(encoded)).toBe(true);
	expect(shannonEntropy(encoded)).toBeGreaterThan(5.5);
	expect(shannonEntropy(prose)).toBeLessThan(5);
	expect(shannonEntropy("a".repeat(500))).toBe(0);
	expect(shannonEntropy("")).toBe(0);
	expect(looksLikeBase64Blob("def foo():\n    return 42\n".repeat(20_000))).toBe(false);
	expect(sanitizeContent(prose)).toEqual([prose, {}]);
});

it.each([
	{ input: dataUri, reason: "data_uri", label: "Binary", details: { mime: "text/plain", original_size: 5 } },
	{ input: "x".repeat(1_000_001), reason: "size_cap", label: "Large", details: {} },
	{ input: encoded, reason: "high_entropy", label: "Encoded", details: { entropy: expect.any(Number) } },
])("extracts $reason content with a content-addressed placeholder", ({ input, reason, label, details }) => {
	using root = TempDir.createSync();
	using _settings = env({ MNEMOPI_BLOB_DIR: root.path() });
	const [text, metadata] = sanitizeContent(input);
	expect(text).toContain(`${label} content extracted`);
	expect(text).toMatch(/blob:\/\/sha256\/[a-f0-9]{64}/);
	expect(metadata).toMatchObject({ extraction_reason: reason, ...details });
});

it("stores content by SHA256 without rewriting existing blobs", async () => {
	using root = TempDir.createSync();
	using _settings = env({ MNEMOPI_BLOB_DIR: root.path() });
	const data = Buffer.from("binary blob content for testing");
	const sha = storeBlob(data);
	expect(sha).toBe(computeSha256(data));
	const file = Bun.file(root.join(sha.slice(0, 2), sha.slice(0, 4), sha));
	const mtime = file.lastModified;
	expect(await file.bytes()).toEqual(new Uint8Array(data));
	expect(storeBlob(data)).toBe(sha);
	expect(Bun.file(file.name ?? "").lastModified).toBe(mtime);
});
