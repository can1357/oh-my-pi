import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, expect, it, vi } from "bun:test";
import { type IpcConnection, IpcServer } from "@oh-my-pi/pi-natives";
import type { PresentedFrame } from "@oh-my-pi/pi-tui";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { STREAM_FLUSH_INTERVAL_MS, type StreamFrameSource } from "../../src/stream/paint-encoder";
import { streamSocketEndpoint } from "../../src/stream/paths";
import { STREAM_LOCAL_PROTO, type StreamSessionFrame } from "../../src/stream/protocol";
import { StreamPublisher } from "../../src/stream/publisher";
import { StreamRedactor } from "../../src/stream/redactor";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

/** A local streamer endpoint that welcomes each hello and records every frame it receives. */
async function fakeStreamer(prefix: string) {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	const frames: StreamSessionFrame[] = [];
	const waiters: Array<{ count: number; resolve: () => void }> = [];
	let peer: IpcConnection | undefined;
	const closed = Promise.withResolvers<void>();
	const server = await IpcServer.listen(await streamSocketEndpoint(cwd), { framing: "lines" }, conn => {
		peer = conn;
		conn.start(
			line => {
				const frame = JSON.parse(line) as StreamSessionFrame;
				frames.push(frame);
				if (frame.t === "hello") {
					conn.send(JSON.stringify({ t: "welcome", proto: STREAM_LOCAL_PROTO, channel: "test", url: "test" }));
				}
				for (const waiter of waiters.filter(w => frames.length >= w.count)) {
					waiters.splice(waiters.indexOf(waiter), 1);
					waiter.resolve();
				}
			},
			() => closed.resolve(),
		);
	});
	cleanup.push(async () => {
		peer?.destroy();
		await server.close();
		await fs.rm(cwd, { recursive: true, force: true });
	});
	/** Resolves once `count` frames have arrived. */
	const received = (count: number): Promise<void> => {
		if (frames.length >= count) return Promise.resolve();
		const waiter = Promise.withResolvers<void>();
		waiters.push({ count, resolve: waiter.resolve });
		return waiter.promise;
	};
	return { cwd, frames, received, closed: closed.promise, closePeer: () => peer?.destroy() };
}

it("StreamPublisher publishes viewport deltas and ordered resets, then detaches when the streamer closes", async () => {
	const streamer = await fakeStreamer("omp-stream-publisher-");
	// The interactive mode's terminal renderer, reduced to the frames it presents.
	let listener: ((frame: PresentedFrame) => void) | null = null;
	const statuses: Array<{ viewers: number } | null> = [];
	const detached = Promise.withResolvers<void>();
	const publisher = await StreamPublisher.connect({
		cwd: streamer.cwd,
		sessionId: "session-1",
		title: "publisher-test",
		frames: {
			size: () => ({ columns: 80, rows: 24 }),
			current: () => undefined,
			onFrame: next => {
				listener = next;
				return () => {
					listener = null;
				};
			},
		},
		redactor: await StreamRedactor.load(streamer.cwd, ["secret-[a-z]+"]),
		onStatus: status => {
			statuses.push(status);
			if (status === null) detached.resolve();
		},
	});
	expect(publisher).not.toBeNull();

	const paints: Array<[viewport: string[], total: number, reset?: boolean, history?: string[]]> = [
		[["\x1b[31msecret-token\x1b[0m", "two", "three", "four"], 2],
		[["\x1b[31msecret-token\x1b[0m", "TWO", "three", "four"], 3],
		[["ONE", "TWO", "THREE", "FOUR"], 4],
		[["new", "screen"], 7, true, ["committed"]],
	];
	for (const [viewport, total, reset = false, history = []] of paints) {
		listener!({ history, viewport, reset, alt: false, cursor: null, columns: 80, rows: 24 });
		await streamer.received(total);
	}
	expect(streamer.frames).toEqual([
		{ t: "hello", proto: STREAM_LOCAL_PROTO, sessionId: "session-1", title: "publisher-test", cols: 80, rows: 24 },
		{ t: "viewport", rows: ["••••••", "two", "three", "four"] },
		{ t: "patch", ops: [[1, "TWO"]], rows: 4 },
		{ t: "viewport", rows: ["ONE", "TWO", "THREE", "FOUR"] },
		{ t: "reset" },
		{ t: "history", rows: ["committed"] },
		{ t: "viewport", rows: ["new", "screen"] },
	]);

	streamer.closePeer();
	await detached.promise;
	expect(listener).toBeNull();
	expect(statuses).toEqual([{ viewers: 0 }, null]);
});

it("StreamPublisher under Tern publishes only its hello when the renderer presents no frames", async () => {
	const streamer = await fakeStreamer("omp-stream-native-");
	// A native host's `onFrame` never fires: Tern draws the surface itself.
	const native: StreamFrameSource = {
		size: () => ({ columns: 80, rows: 24 }),
		current: () => undefined,
		onFrame: () => () => {},
	};
	const redactor = await StreamRedactor.load(streamer.cwd, []);
	vi.useFakeTimers();
	try {
		const publisher = await StreamPublisher.connect({
			cwd: streamer.cwd,
			sessionId: "session-native",
			title: "native",
			frames: native,
			redactor,
			onStatus: () => {},
		});
		cleanup.push(async () => publisher?.dispose());
		expect(publisher).not.toBeNull();
		// A stray paint would be flushed now, ahead of the graceful close that ends the ordered socket.
		vi.advanceTimersByTime(STREAM_FLUSH_INTERVAL_MS);
		publisher?.dispose();
	} finally {
		vi.useRealTimers();
	}
	await streamer.closed;
	expect(streamer.frames.map(frame => frame.t)).toEqual(["hello"]);
});
