import { afterAll, describe, expect, it } from "bun:test";
import { cachingByteSource, encodeArchive, httpByteSource, openArchive } from "@oh-my-pi/pi-utils/ar";

// The remote-source contract: an archive served over HTTP with Range support is listable and member-readable through
// ranged requests only, servers without Range support fall back to one bounded buffered download, and the block cache
// coalesces small header reads.

const zipBytes = await encodeArchive("zip", [
	["docs/readme.md", "# remote readme\n"],
	["docs/data.bin", "0123456789".repeat(64)],
	// Incompressible padding so the archive spans many 256-byte cache blocks.
	["docs/pad.bin", crypto.getRandomValues(new Uint8Array(4096))],
]);

let rangeRequests = 0;
let fullRequests = 0;
const rangedServer = Bun.serve({
	port: 0,
	fetch(request) {
		const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range") ?? "");
		if (!match) {
			fullRequests++;
			return new Response(zipBytes);
		}
		rangeRequests++;
		const start = Number(match[1]);
		const end = Math.min(Number(match[2]), zipBytes.byteLength - 1);
		return new Response(zipBytes.subarray(start, end + 1), {
			status: 206,
			headers: { "content-range": `bytes ${start}-${end}/${zipBytes.byteLength}` },
		});
	},
});
const ignoringServer = Bun.serve({ port: 0, fetch: () => new Response(zipBytes) });

afterAll(() => {
	rangedServer.stop(true);
	ignoringServer.stop(true);
});

describe("ar remote sources", () => {
	it("lists and reads a remote zip via ranged requests without a full download", async () => {
		const source = await httpByteSource(String(rangedServer.url));
		expect(source.size).toBe(zipBytes.byteLength);
		const archive = await openArchive({ source, format: "zip", path: "remote.zip" });
		expect(archive.listDirectory("docs").map(entry => entry.name)).toEqual(["data.bin", "pad.bin", "readme.md"]);
		expect(new TextDecoder().decode((await archive.readFile("docs/readme.md")).bytes)).toBe("# remote readme\n");
		expect(fullRequests).toBe(0);
		expect(rangeRequests).toBeGreaterThan(0);
	});

	it("falls back to one bounded buffered download when Range is ignored, within the fallback cap", async () => {
		const source = await httpByteSource(String(ignoringServer.url));
		expect(source.size).toBe(zipBytes.byteLength);
		const archive = await openArchive({ source, format: "zip" });
		expect((await archive.readFile("docs/data.bin")).bytes.byteLength).toBe(640);
		await expect(httpByteSource(String(ignoringServer.url), { maxFallbackBytes: 8 })).rejects.toThrow(
			/too large to buffer/,
		);
	});

	it("coalesces small reads into shared cached block fetches", async () => {
		let reads = 0;
		const cached = cachingByteSource(
			{
				size: zipBytes.byteLength,
				async read(start: number, end: number) {
					reads++;
					return zipBytes.subarray(start, end);
				},
			},
			{ blockSize: 256, maxBlocks: 8 },
		);
		// Two overlapping small reads inside one block: one upstream fetch.
		expect(await cached.read(0, 16)).toEqual(zipBytes.subarray(0, 16));
		expect(await cached.read(4, 30)).toEqual(zipBytes.subarray(4, 30));
		expect(reads).toBe(1);
		// A read spanning two blocks fetches only the missing one.
		await cached.read(200, 300);
		expect(reads).toBe(2);
		// Huge reads bypass the cache with one direct fetch.
		await cached.read(0, zipBytes.byteLength);
		expect(reads).toBe(3);
	});
});
