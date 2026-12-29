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

	it("rejects immediately and cancels a stalled body when the signal is already aborted", async () => {
		const cancellation = Promise.withResolvers<void>();
		let cancelled = false;
		let pulled = false;
		const body = new ReadableStream<Uint8Array>({
			pull() {
				pulled = true;
			},
			cancel() {
				cancelled = true;
				return cancellation.promise;
			},
		});
		const reason = new Error("deadline");
		const controller = new AbortController();
		controller.abort(reason);

		const read = readBoundedBody(new Response(body), 64, { signal: controller.signal }).catch(
			(error: unknown) => error,
		);
		const nextTurn = Promise.withResolvers<"pending">();
		setImmediate(() => nextTurn.resolve("pending"));
		try {
			const result = await Promise.race([read, nextTurn.promise]);
			expect(result).toBe(reason);
			expect(cancelled).toBe(true);
			expect(pulled).toBe(false);
			expect(body.locked).toBe(false);
		} finally {
			cancellation.resolve();
		}
	});

	it("rejects immediately when the signal is already aborted even if the response has no body", async () => {
		const reason = new Error("deadline");
		const controller = new AbortController();
		controller.abort(reason);

		await expect(readBoundedBody(new Response(null), 64, { signal: controller.signal })).rejects.toBe(reason);
	});
});
