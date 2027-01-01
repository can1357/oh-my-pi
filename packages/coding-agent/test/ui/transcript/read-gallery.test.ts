import { expect, test } from "bun:test";

const readGalleryModule = new URL("../../../src/ui/transcript/messages/read-gallery.tsx", import.meta.url).href;

test("readPeek rebuilds its card after cache pressure evicts the picture", () => {
	const script = `
		import { readPeek } from ${JSON.stringify(readGalleryModule)};
		import { cacheBlob, getBlob } from "@oh-my-pi/pi-tui/native/blobs";
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		const result = { content: [{ type: "image", data: png, mimeType: "image/png" }] };
		const first = readPeek(result);
		const id = first?.c?.[0]?.p?.blob;
		if (!id || !getBlob(id)) throw new Error("the initial card has no live picture");
		for (let i = 0; i < 35; i++) cacheBlob(Buffer.alloc(8 * 1024 * 1024, i + 1), "image/png");
		if (getBlob(id)) throw new Error("the fixture did not evict the picture");
		const second = readPeek(result);
		const next = second?.c?.[0]?.p?.blob;
		if (!next || !getBlob(next)) throw new Error("readPeek returned a card with an evicted picture");
		console.log("ok");
	`;
	const proc = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", "--eval", script], {
		cwd: import.meta.dir,
	});
	expect(proc.exitCode, proc.stderr.toString()).toBe(0);
	expect(proc.stdout.toString().trim()).toBe("ok");
}, 30_000);
