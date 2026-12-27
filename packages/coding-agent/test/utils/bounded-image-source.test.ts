import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	decodeBoundedImageDataUrl,
	readBoundedImageFile,
	readBoundedImageResponse,
} from "../../src/utils/bounded-image-source";
import { MAX_IMAGE_INPUT_BYTES } from "../../src/utils/image-input";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bounded-image-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("readBoundedImageFile", () => {
	it("reads a regular file of exactly 20 MiB and rejects one byte more", async () => {
		const dir = await makeTempDir();
		const exact = path.join(dir, "exact.bin");
		const over = path.join(dir, "over.bin");
		await fs.writeFile(exact, "");
		await fs.truncate(exact, MAX_IMAGE_INPUT_BYTES);
		await fs.writeFile(over, "");
		await fs.truncate(over, MAX_IMAGE_INPUT_BYTES + 1);

		const bytes = await readBoundedImageFile(exact);
		expect(bytes.byteLength).toBe(MAX_IMAGE_INPUT_BYTES);
		await expect(readBoundedImageFile(over)).rejects.toThrow("Image exceeds the 20 MiB display limit");
	});

	it("rejects non-regular files without hanging", async () => {
		const dir = await makeTempDir();
		await expect(readBoundedImageFile(dir)).rejects.toThrow("Image source is not a regular file");
		if (process.platform === "win32") return;
		const fifo = path.join(dir, "image.fifo");
		expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
		await expect(readBoundedImageFile(fifo)).rejects.toThrow("Image source is not a regular file");
	});
});

describe("readBoundedImageResponse", () => {
	it("rejects a chunked body without Content-Length once it passes 20 MiB", async () => {
		const chunk = new Uint8Array(1024 * 1024);
		const totalChunks = Math.floor(MAX_IMAGE_INPUT_BYTES / chunk.byteLength) + 1;
		const server = Bun.serve({
			port: 0,
			fetch() {
				let sent = 0;
				const stream = new ReadableStream<Uint8Array>({
					pull(controller) {
						if (sent >= totalChunks) {
							controller.close();
							return;
						}
						sent++;
						controller.enqueue(chunk);
					},
				});
				return new Response(stream, { headers: { "content-type": "image/png" } });
			},
		});
		try {
			const response = await fetch(server.url);
			expect(response.headers.get("content-length")).toBeNull();
			await expect(readBoundedImageResponse(response)).rejects.toThrow("Image exceeds the 20 MiB display limit");
		} finally {
			server.stop(true);
		}
	});
});

describe("decodeBoundedImageDataUrl", () => {
	it("decodes data URLs with media-type parameters", () => {
		const svg = "<svg/>";
		const plain = decodeBoundedImageDataUrl(`data:image/svg+xml;charset=utf-8,${svg}`);
		expect(plain).toBeDefined();
		expect(plain!.mime).toBe("image/svg+xml;charset=utf-8");
		expect(new TextDecoder().decode(plain!.bytes)).toBe(svg);

		const b64 = decodeBoundedImageDataUrl(
			`data:image/svg+xml;charset=utf-8;base64,${Buffer.from(svg).toString("base64")}`,
		);
		expect(b64).toBeDefined();
		expect(b64!.mime).toBe("image/svg+xml;charset=utf-8");
		expect(new TextDecoder().decode(b64!.bytes)).toBe(svg);
	});

	it("rejects oversized base64 and non-base64 data URLs", () => {
		const oversizedBase64 = `data:image/png;base64,${"A".repeat(Math.ceil((MAX_IMAGE_INPUT_BYTES + 1) / 3) * 4)}`;
		expect(() => decodeBoundedImageDataUrl(oversizedBase64)).toThrow("Image exceeds the 20 MiB display limit");

		const oversizedPlain = `data:image/svg+xml;charset=utf-8,${"a".repeat(MAX_IMAGE_INPUT_BYTES + 1)}`;
		expect(() => decodeBoundedImageDataUrl(oversizedPlain)).toThrow("Image exceeds the 20 MiB display limit");
	});
});
