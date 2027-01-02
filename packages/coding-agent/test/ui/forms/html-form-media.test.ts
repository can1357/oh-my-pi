import { afterEach, describe, expect, it, vi } from "bun:test";
import { getBlob } from "@oh-my-pi/pi-tui/native/blobs";
import type { HtmlForm } from "../../../src/tools/html-form/parse";
import { formMedia } from "../../../src/ui/forms/html-form/media";
import { figureWorkSettled } from "../../../src/ui/transcript/figures/svg";
import { MAX_IMAGE_INPUT_BYTES } from "../../../src/utils/image-input";

function imageForm(src: string): HtmlForm {
	return {
		sections: [{ title: [], fieldset: false, blocks: [{ kind: "image", src, alt: "" }] }],
		fields: [],
		hidden: [],
		cards: [],
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("formMedia", () => {
	it("aborts a stalled HTTP request when disposed", async () => {
		const started = Promise.withResolvers<void>();
		const disconnected = Promise.withResolvers<void>();
		const server = Bun.serve({
			port: 0,
			fetch(req) {
				req.signal.addEventListener("abort", () => disconnected.resolve(), { once: true });
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new Uint8Array([1, 2, 3, 4]));
						started.resolve();
					},
					cancel() {
						disconnected.resolve();
					},
				});
				return new Response(stream, { headers: { "content-type": "image/png" } });
			},
		});
		const media = formMedia(imageForm(server.url.href), process.cwd());
		try {
			await started.promise;
			media.dispose();
			await disconnected.promise;
			await figureWorkSettled();
			expect(media().get("c0.0")).toEqual({ kind: "loading" });
		} finally {
			media.dispose();
			server.stop(true);
		}
	});

	it("handles parameterized and oversized data URLs without calling fetch", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>`;
		const okMedia = formMedia(imageForm(`data:image/svg+xml;charset=utf-8,${svg}`), process.cwd());
		const oversizedMedia = formMedia(
			imageForm(`data:image/png;base64,${"A".repeat(Math.ceil((MAX_IMAGE_INPUT_BYTES + 1) / 3) * 4)}`),
			process.cwd(),
		);
		try {
			await figureWorkSettled();
			expect(fetchSpy).not.toHaveBeenCalled();

			const okState = okMedia().get("c0.0");
			expect(okState?.kind).toBe("ready");
			if (okState?.kind !== "ready") throw new Error("expected ready state");
			expect(okState.mime).toBe("image/svg+xml;charset=utf-8");
			expect(new TextDecoder().decode(getBlob(okState.blob)?.bytes)).toBe(svg);

			expect(oversizedMedia().get("c0.0")).toEqual({
				kind: "failed",
				message: "Image exceeds the 20 MiB display limit",
			});
		} finally {
			okMedia.dispose();
			oversizedMedia.dispose();
		}
	});
});
