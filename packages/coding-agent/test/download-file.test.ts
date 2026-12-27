import { afterEach, describe, expect, it, vi } from "bun:test";
import { downloadFile } from "@oh-my-pi/pi-coding-agent/downloads/file";
import { TempDir } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "./helpers/fetch-mock";

function mockDownloadResponse(response: Response): void {
	vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(() => response));
}

describe("tool asset downloads", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("writes a completed response body to disk", async () => {
		using tempDir = TempDir.createSync("omp-tool-download-");
		const dest = tempDir.join("tool.bin");
		mockDownloadResponse(new Response("tool-bytes"));

		await downloadFile("https://example.test/tool.bin", dest);

		expect(await Bun.file(dest).text()).toBe("tool-bytes");
	});

	it("aborts a stalled response body and removes the partial file", async () => {
		using tempDir = TempDir.createSync("omp-tool-download-stall-");
		const dest = tempDir.join("tool.bin");
		const stalled = Promise.withResolvers<void>();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("partial"));
			},
			pull() {
				stalled.resolve();
			},
		});
		mockDownloadResponse(new Response(body));
		const controller = new AbortController();

		const download = downloadFile("https://example.test/tool.bin", dest, { signal: controller.signal });
		await stalled.promise;
		controller.abort(new DOMException("The operation timed out.", "TimeoutError"));

		await expect(download).rejects.toThrow("Download timed out: https://example.test/tool.bin");
		expect(await Bun.file(dest).exists()).toBe(false);
	});

	it("reads only a bounded prefix of a retryable error body under a size cap", async () => {
		using tempDir = TempDir.createSync("@omp-tool-download-retry-");
		const chunk = new Uint8Array(1024 * 1024);
		let pulled = 0;
		const fetch = async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					pull(controller) {
						if (pulled >= 64 * chunk.length) return controller.close();
						pulled += chunk.length;
						controller.enqueue(chunk);
					},
				}),
				{ status: 503, headers: { "retry-after": "0" } },
			);

		await expect(
			downloadFile("https://example.test/tool.bin", tempDir.join("tool.bin"), { maxBytes: 1024, fetch }),
		).rejects.toThrow("Failed to download: 503");
		// Four attempts, each cut after its first chunk instead of buffering the 64 MiB page.
		expect(pulled).toBeLessThan(16 * chunk.length);
	});

	it("cuts a capped retryable error body without awaiting a cancellation that never settles", async () => {
		using tempDir = TempDir.createSync("@omp-tool-download-retry-cancel-");
		const fetch = async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new Uint8Array(64 * 1024 + 1));
					},
					cancel: () => Promise.withResolvers<void>().promise,
				}),
				{ status: 503, headers: { "retry-after": "0" } },
			);

		await expect(
			downloadFile("https://example.test/tool.bin", tempDir.join("tool.bin"), { maxBytes: 1024, fetch }),
		).rejects.toThrow("Failed to download: 503");
	});

	it("refuses an oversized body and removes the partial file without awaiting a cancellation that never settles", async () => {
		using tempDir = TempDir.createSync("@omp-tool-download-cap-cancel-");
		const dest = tempDir.join("tool.bin");
		const fetch = async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new Uint8Array(2));
					},
					cancel: () => Promise.withResolvers<void>().promise,
				}),
			);

		await expect(downloadFile("https://example.test/tool.bin", dest, { maxBytes: 1, fetch })).rejects.toThrow(
			"Download exceeds 1 bytes: https://example.test/tool.bin",
		);
		expect(await Bun.file(dest).exists()).toBe(false);
	});
});
