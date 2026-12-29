import assert from "node:assert/strict";
import { readImageFromClipboard, readTextFromClipboard } from "../../native/clipboard.js";

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
	"base64",
);
const text = "clipboard café";

for (const [mime, bytes] of [
	["image/png", png],
	["UTF8_STRING", Buffer.from(text)],
] as const) {
	const owner = Bun.spawnSync(["xclip", "-selection", "clipboard", "-t", mime, "-i"], {
		stdin: bytes,
		stdout: "ignore",
		stderr: "ignore",
		timeout: 2_000,
	});
	assert.equal(owner.exitCode, 0, `xclip could not offer ${mime}`);

	// Exercise both launch orders; either read can get to the native worker first.
	for (let i = 0; i < 8; i++) {
		const textFirst = i % 2 === 0 ? undefined : readTextFromClipboard();
		const [image, plain] = await Promise.all([
			readImageFromClipboard({ preserveEncoding: false }),
			textFirst ?? readTextFromClipboard(),
		]);
		if (mime === "image/png") {
			assert.ok(image);
			assert.equal(image.mimeType, mime);
			assert.deepEqual(Buffer.from(image.data), bytes);
			assert.equal(plain ?? null, null);
		} else {
			assert.equal(image ?? null, null);
			assert.equal(plain, text);
		}
	}
}
