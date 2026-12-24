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

	it("counts an idle limit from the last received bytes, not from the start", async () => {
		using tempDir = TempDir.createSync("omp-tool-download-idle-");
		const dest = tempDir.join("tool.bin");
		vi.useFakeTimers();
		try {
			let body!: ReadableStreamDefaultController<Uint8Array>;
			mockDownloadResponse(
				new Response(new ReadableStream<Uint8Array>({ start: controller => void (body = controller) })),
			);
			let received = Promise.withResolvers<void>();
			const download = downloadFile("https://example.test/tool.bin", dest, {
				idleTimeoutMs: 1000,
				onProgress: () => received.resolve(),
			});
			for (let i = 0; i < 4; i++) {
				received = Promise.withResolvers<void>();
				body.enqueue(new TextEncoder().encode("part"));
				await received.promise;
				vi.advanceTimersByTime(800);
			}
			vi.advanceTimersByTime(300);
			await expect(download).rejects.toThrow("Download timed out");
		} finally {
			vi.useRealTimers();
		}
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
});
