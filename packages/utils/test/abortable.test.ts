import { afterEach, describe, expect, test } from "bun:test";
import { AbortError, abortableSource, untilAborted } from "@oh-my-pi/pi-utils/abortable";
import { readSseEvents } from "@oh-my-pi/pi-utils/stream";

describe("abortableSource with an already-aborted signal", () => {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown): void => {
		unhandled.push(reason);
	};

	afterEach(() => {
		process.off("unhandledRejection", onUnhandled);
		unhandled.length = 0;
	});

	test("cancels the source stream with the abort reason before throwing AbortError", async () => {
		const cancelled: unknown[] = [];
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([1, 2, 3]));
			},
			cancel(reason) {
				cancelled.push(reason);
			},
		});
		const reason = new Error("stop");
		const iter = abortableSource(stream, AbortSignal.abort(reason))[Symbol.asyncIterator]();

		await expect(iter.next()).rejects.toThrow(AbortError);
		expect(cancelled).toEqual([reason]);
	});

	test("observes a rejecting stream.cancel without surfacing an unhandled rejection", async () => {
		process.on("unhandledRejection", onUnhandled);
		let cancelled = false;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([1]));
			},
			cancel() {
				cancelled = true;
				return Promise.reject(new Error("cancel failed"));
			},
		});
		const iter = abortableSource(stream, AbortSignal.abort(new Error("stop")))[Symbol.asyncIterator]();

		await expect(iter.next()).rejects.toThrow("Aborted: stop");
		expect(cancelled).toBe(true);
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		expect(unhandled).toEqual([]);
	});

	test("does not hang when stream.cancel never settles", async () => {
		let cancelled = false;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([1]));
			},
			cancel() {
				cancelled = true;
				return Promise.withResolvers<void>().promise;
			},
		});
		const iter = abortableSource(stream, AbortSignal.abort(new Error("stop")))[Symbol.asyncIterator]();

		await expect(iter.next()).rejects.toThrow("Aborted: stop");
		expect(cancelled).toBe(true);
	});

	test("propagates cancellation through readSseEvents when the signal is already aborted", async () => {
		const cancelled: unknown[] = [];
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("data: hello\n\n"));
			},
			cancel(reason) {
				cancelled.push(reason);
			},
		});
		const events: unknown[] = [];
		for await (const event of readSseEvents(stream, AbortSignal.abort("timeout"))) {
			events.push(event);
		}
		expect(events).toEqual([]);
		expect(cancelled).toEqual(["timeout"]);
	});
});

describe("untilAborted with an already-aborted signal", () => {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown): void => {
		unhandled.push(reason);
	};

	afterEach(() => {
		process.off("unhandledRejection", onUnhandled);
		unhandled.length = 0;
	});

	test("keeps observing a passed promise that rejects after the caller left", async () => {
		process.on("unhandledRejection", onUnhandled);
		const work = Promise.withResolvers<never>();
		const raced = untilAborted(AbortSignal.abort(new Error("stop")), work.promise);
		work.reject(new Error("late failure"));
		await expect(raced).rejects.toThrow("Aborted: stop");
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		expect(unhandled).toEqual([]);
	});

	test("never starts work passed as a function", async () => {
		let started = false;
		const raced = untilAborted(AbortSignal.abort(new Error("stop")), async () => {
			started = true;
		});
		await expect(raced).rejects.toThrow("Aborted: stop");
		expect(started).toBe(false);
	});
});
