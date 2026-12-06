import { describe, expect, it } from "bun:test";
import { BoundedJsonReadError, readBoundedBody, readBoundedJson } from "@oh-my-pi/pi-utils/bounded-json";

function chunked(chunks: string[], { close = true } = {}): Response {
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
			if (close) controller.close();
		},
	});
	return new Response(body);
}

describe("bounded body reads", () => {
	it("keeps exactly the head up to the cap and reports whether the body continued", async () => {
		const head = await readBoundedBody(chunked(["abc", "", "defg", "hij"]), 5);
		expect(new TextDecoder().decode(head?.bytes)).toBe("abcde");
		expect(head?.truncated).toBe(true);
		const whole = await readBoundedBody(chunked(["abc", "de"]), 5);
		expect(new TextDecoder().decode(whole?.bytes)).toBe("abcde");
		expect(whole?.truncated).toBe(false);
	});

	it.each(["streamed", "declared"])("reports %s JSON overflow without waiting for cancellation", async overflow => {
		const cancellation = Promise.withResolvers<void>();
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				if (overflow === "streamed") controller.enqueue(new TextEncoder().encode("0 "));
			},
			cancel() {
				cancelled = true;
				return cancellation.promise;
			},
		});
		const headers = overflow === "declared" ? { "content-length": "2" } : undefined;
		const result = readBoundedJson(new Response(body, { headers }), 1).catch((error: unknown) => error);
		const nextTurn = Promise.withResolvers<"pending">();
		setImmediate(() => nextTurn.resolve("pending"));
		try {
			const error = await Promise.race([result, nextTurn.promise]);
			expect(error).toBeInstanceOf(BoundedJsonReadError);
			expect((error as BoundedJsonReadError).kind).toBe("size");
			expect(cancelled).toBe(true);
			expect(body.locked).toBe(false);
		} finally {
			cancellation.resolve();
			await result;
		}
	});

	it("stops waiting on a stalled body once the signal aborts", async () => {
		const controller = new AbortController();
		const read = readBoundedBody(chunked(["partial"], { close: false }), 64, { signal: controller.signal });
		controller.abort(new Error("deadline"));
		await expect(read).rejects.toThrow("deadline");
	});

	it("returns the bytes read so far when the stop signal aborts", async () => {
		const controller = new AbortController();
		const read = readBoundedBody(chunked(["partial"], { close: false }), 64, { stopSignal: controller.signal });
		await Bun.sleep(0);
		controller.abort();
		const body = await read;
		expect(new TextDecoder().decode(body?.bytes)).toBe("partial");
		expect(body?.truncated).toBe(false);
	});
});
