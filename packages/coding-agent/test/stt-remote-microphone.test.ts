import { afterEach, describe, expect, test, vi } from "bun:test";
import { dictationCapture } from "@oh-my-pi/pi-coding-agent/stt/remote-microphone";
import * as microphone from "@oh-my-pi/pi-coding-agent/utils/microphone";
import { TspConnection } from "@oh-my-pi/pi-tui/native/connection";
import type { TspEvent, TspReply } from "@oh-my-pi/pi-wire";
import { FakeTern } from "../../tui/test/native/fake-tern";

const viewer = { id: "mac", label: "user@Mac", mic: true };
const other = { id: "other", label: "user@other", mic: true };
function pane(features = ["mic-stream"]) {
	const driver = new FakeTern();
	const link = new TspConnection(driver, { r: "hello", v: 1, term: "tern", kinds: [], features });
	const event = (e: TspEvent) => {
		driver.event(e);
		driver.pump();
	};
	const reply = (r: TspReply) => {
		driver.input({ type: "tsp", verb: "r", params: {}, body: JSON.stringify(r) });
		driver.pump();
	};
	const queries = () => driver.sent("q");
	const route = () => dictationCapture(() => link);
	const abort = new AbortController();
	const audio = vi.fn((_error: Error | null, _samples: Float32Array) => {});
	function start() {
		event({ ev: "audio-endpoints", active: viewer.id, endpoints: [other, viewer] });
		const opening = route()(audio, abort.signal);
		const { stream } = queries()[0] as { stream: string };
		return { stream, opening };
	}
	return { link, route, audio, queries, abort, start, reply, event };
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("dictation through a Tern viewer", () => {
	test("an unconfirmed handshake is not a local pane, but a Tern without mic-stream still records here", async () => {
		const local = vi.spyOn(microphone, "openMicrophone").mockRejectedValue(new Error("local permission denied"));
		const link = TspConnection.assume(new FakeTern());
		const p = pane(["live-audio"]);
		p.event({ ev: "audio-endpoints", active: viewer.id, endpoints: [{ id: viewer.id, label: viewer.label }] });
		await expect(dictationCapture(() => link)(p.audio, p.abort.signal)).rejects.toThrow("still connecting");
		expect(local).not.toHaveBeenCalled();
		await expect(p.route()(p.audio, p.abort.signal)).rejects.toThrow("local permission denied");
		expect(local).toHaveBeenCalledTimes(1);
		link.close();
	});

	test("a hold before the first endpoint report cannot open the host mic or transfer to a later viewer", async () => {
		const local = vi.spyOn(microphone, "openMicrophone").mockRejectedValue(new Error("opened host mic"));
		const p = pane();
		const early = p.route();
		p.event({ ev: "audio-endpoints", active: viewer.id, remote: true, endpoints: [viewer] });
		await expect(early(p.audio, p.abort.signal)).rejects.toThrow("still connecting");
		expect(local).not.toHaveBeenCalled();
		expect(p.queries()).toEqual([]);

		const opening = p.route()(p.audio, p.abort.signal);
		expect(p.queries()).toEqual([expect.objectContaining({ q: "mic-open", endpoint: viewer.id })]);
		p.abort.abort();
		await expect(opening).rejects.toThrow();
	});

	test("a local hold cannot open the host microphone after a remote viewer takes over", async () => {
		const local = vi.spyOn(microphone, "openMicrophone").mockRejectedValue(new Error("opened host mic"));
		const p = pane();
		p.event({ ev: "audio-endpoints", endpoints: [viewer] });
		const chosen = p.route();
		p.event({ ev: "audio-endpoints", active: viewer.id, remote: true, endpoints: [viewer] });
		await expect(chosen(p.audio, p.abort.signal)).rejects.toThrow("viewer changed");
		expect(local).not.toHaveBeenCalled();
		expect(p.queries()).toEqual([]);
	});

	test("a local key stays local, and an unavailable remote never records the server or a bystander", async () => {
		const local = vi.spyOn(microphone, "openMicrophone").mockRejectedValue(new Error("local permission denied"));
		const p = pane();
		p.event({ ev: "audio-endpoints", endpoints: [viewer] });
		await expect(p.route()(p.audio, p.abort.signal)).rejects.toThrow("local permission denied");
		expect(local).toHaveBeenCalledTimes(1);
		p.event({ ev: "audio-endpoints", remote: true, endpoints: [viewer] });
		await expect(p.route()(p.audio, p.abort.signal)).rejects.toThrow("cannot stream its microphone");
		p.event({ ev: "audio-endpoints", active: "old", endpoints: [viewer, { id: "old", label: "host" }] });
		await expect(p.route()(p.audio, p.abort.signal)).rejects.toThrow("cannot stream its microphone");
		p.event({ ev: "audio-endpoints", active: viewer.id, remote: true, endpoints: [viewer, other] });
		const chosen = p.route();
		p.event({ ev: "audio-endpoints", active: other.id, remote: true, endpoints: [viewer, other] });
		await expect(chosen(p.audio, p.abort.signal)).rejects.toThrow("viewer changed");
		expect(p.queries()).toEqual([]);
	});

	test("PCM is little endian and the last packet arrives after key-up but before transcription", async () => {
		const p = pane();
		const { opening, stream } = p.start();
		expect(p.queries()).toEqual([{ q: "mic-open", endpoint: viewer.id, stream, rate: 16000 }]);
		p.reply({ r: "mic-open", stream, rate: 16000 });
		p.event({ ev: "mic-audio", stream, pcm: "AEAAwA==", level: 0.5 });
		const handle = await opening;
		p.event({ ev: "mic-ended", stream: "other", error: "not this one" });
		const drain = handle.stop();
		p.event({ ev: "mic-audio", stream, pcm: "AIAAAP9/", level: 0.8 });
		p.reply({ r: "mic-close", stream });
		await drain;
		p.event({ ev: "mic-audio", stream, pcm: "AAA=", level: 0 });
		expect(p.audio.mock.calls.map(([, data]) => Array.from(data))).toEqual([
			[0.5, -0.5],
			[-1, 0, 32767 / 32768],
		]);
		expect(p.queries()[1]).toEqual({ q: "mic-close", stream });
	});

	test("cancel during a permission prompt closes immediately and ignores a late open", async () => {
		const p = pane();
		const { opening, stream } = p.start();
		p.abort.abort();
		await expect(opening).rejects.toThrow();
		p.reply({ r: "mic-open", stream, rate: 16000 });
		p.event({ ev: "mic-audio", stream, pcm: "AAA=", level: 0 });
		expect(p.audio).not.toHaveBeenCalled();
		expect(p.queries()[1]).toEqual({ q: "mic-close", stream });
	});

	test("a permission refusal explains why the remote mic did not open", async () => {
		const p = pane();
		const { opening, stream } = p.start();
		p.reply({ r: "mic-open", stream, error: "permission denied" });
		await expect(opening).rejects.toThrow("permission denied");
	});

	test("an endpoint change stops delivery instead of moving the microphone", async () => {
		for (const endpoints of [[other], [other, viewer]]) {
			const p = pane();
			const { opening, stream } = p.start();
			p.reply({ r: "mic-open", stream, rate: 16000 });
			await opening;
			p.event({ ev: "audio-endpoints", active: other.id, endpoints });
			p.event({ ev: "mic-audio", stream, pcm: "AAA=", level: 0 });
			expect(p.audio.mock.calls.map(([error]) => error?.message)).toEqual([
				"The recording viewer is no longer available",
			]);
			expect(p.queries()[1]).toEqual({ q: "mic-close", stream });
		}
	});

	test("a device that fails mid-recording reports why", async () => {
		const p = pane();
		const { opening, stream } = p.start();
		p.reply({ r: "mic-open", stream, rate: 16000 });
		await opening;
		p.event({ ev: "mic-ended", stream, error: "device disconnected" });
		expect(p.audio.mock.calls.map(([error]) => error?.message)).toEqual(["device disconnected"]);
		expect(p.queries()).toHaveLength(1);
	});

	test("losing the end of a recording after key-up is reported, not passed off as complete", async () => {
		vi.useFakeTimers();
		for (const lose of ["ended", "silent"]) {
			const p = pane();
			const { opening, stream } = p.start();
			p.reply({ r: "mic-open", stream, rate: 16000 });
			const drain = (await opening).stop();
			if (lose === "ended") p.event({ ev: "mic-ended", stream, error: "device disconnected" });
			else vi.advanceTimersByTime(5_000);
			await expect(drain).rejects.toThrow(lose === "ended" ? "device disconnected" : "did not finish");
		}
	});

	test("another viewer taking over after key-up does not cost the last packets", async () => {
		const p = pane();
		const { opening, stream } = p.start();
		p.reply({ r: "mic-open", stream, rate: 16000 });
		const drain = (await opening).stop();
		p.event({ ev: "audio-endpoints", active: other.id, endpoints: [other, viewer] });
		p.event({ ev: "mic-audio", stream, pcm: "AEA=", level: 0.5 });
		p.event({ ev: "audio-endpoints", endpoints: [other, viewer] });
		p.event({ ev: "mic-audio", stream, pcm: "AMA=", level: 0.5 });
		p.reply({ r: "mic-close", stream });
		await drain;
		expect(p.audio.mock.calls.map(([error, data]) => [error, ...data])).toEqual([
			[null, 0.5],
			[null, -0.5],
		]);
		expect(p.queries()).toHaveLength(2);
	});

	test("a viewer that disappears after key-up ends the drain at once", async () => {
		vi.useFakeTimers();
		const p = pane();
		const { opening, stream } = p.start();
		p.reply({ r: "mic-open", stream, rate: 16000 });
		const drain = (await opening).stop();
		p.event({ ev: "audio-endpoints", active: other.id, endpoints: [other] });
		vi.advanceTimersByTime(5_000);
		await expect(drain).rejects.toThrow("The recording viewer is no longer available");
		expect(p.queries()).toHaveLength(2);
	});

	test("neither a takeover nor a late suspend extends the drain", async () => {
		vi.useFakeTimers();
		for (const during of ["takeover", "suspend"]) {
			const p = pane();
			const { opening, stream } = p.start();
			p.reply({ r: "mic-open", stream, rate: 16000 });
			const ended = vi.fn((_error: Error) => {});
			const drain = Promise.resolve((await opening).stop()).catch(ended);
			vi.advanceTimersByTime(4_900);
			if (during === "takeover") p.event({ ev: "audio-endpoints", active: other.id, endpoints: [other, viewer] });
			else void p.link.release();
			vi.advanceTimersByTime(99);
			for (let i = 0; i < 5; ++i) await Promise.resolve();
			expect(ended).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1);
			for (let i = 0; i < 5; ++i) await Promise.resolve();
			expect(ended.mock.calls.map(([error]) => error.message)).toEqual([
				"The Tern viewer did not finish sending the recording",
			]);
			await drain;
		}
	});

	test("a connection shutdown closes the active mic and notifies the recorder", async () => {
		const p = pane();
		const { opening, stream } = p.start();
		p.reply({ r: "mic-open", stream, rate: 16000 });
		await opening;
		p.link.close();
		expect(p.queries()[1]).toEqual({ q: "mic-close", stream });
		expect(p.audio.mock.calls[0]?.[0]?.message).toContain("released the terminal");
	});

	test("a viewer that never confirms the close does not keep the terminal from being released", async () => {
		vi.useFakeTimers();
		const p = pane();
		const { opening, stream } = p.start();
		p.reply({ r: "mic-open", stream, rate: 16000 });
		await opening;
		let released = false;
		const releasing = p.link.release()?.then(() => {
			released = true;
		});
		await Promise.resolve();
		expect(released).toBe(false);
		vi.advanceTimersByTime(1_000);
		await releasing;
		expect(released).toBe(true);
	});

	test("releasing the terminal after key-up still delivers the last packet", async () => {
		const p = pane();
		const { opening, stream } = p.start();
		p.reply({ r: "mic-open", stream, rate: 16000 });
		const drain = (await opening).stop();
		const releasing = p.link.release();
		p.event({ ev: "mic-audio", stream, pcm: "AEA=", level: 0.5 });
		p.reply({ r: "mic-close", stream });
		await drain;
		await releasing;
		expect(p.audio.mock.calls.map(([error, data]) => [error, ...data])).toEqual([[null, 0.5]]);
	});

	test("a missing reply does not leave the viewer recording indefinitely", async () => {
		vi.useFakeTimers();
		const p = pane();
		const { opening, stream } = p.start();
		vi.advanceTimersByTime(20_000);
		await expect(opening).rejects.toThrow("did not answer");
		expect(p.queries()[1]).toEqual({ q: "mic-close", stream });
	});
});
