import { describe, expect, it } from "bun:test";
import {
	decodeMessage,
	encodeFrame,
	encodeMessage,
	FRAME_PCM,
	FrameDecoder,
	type SpeechFrame,
} from "../../src/daemon/modules/speech-frames";

function decodeAll(chunks: Uint8Array[]): SpeechFrame[] {
	const decoder = new FrameDecoder();
	const frames: SpeechFrame[] = [];
	for (const chunk of chunks) decoder.push(chunk, frame => frames.push(frame));
	return frames;
}

const transcriptRequest = { type: "transcribe", id: "req-1", language: "fr", text: "héllo wörld ✓" };
const audioMessage = {
	type: "audio",
	id: "tts-7",
	sampleRate: 24_000,
	samples: new Float32Array([0, 1, -1, 0.5, -0.25, 3.4028234663852886e38, 1e-40]),
};

describe("speech frame codec", () => {
	it("round-trips JSON and PCM messages: no payload for plain JSON, samples back as the same Float32Array field, no `$pcm` leak", () => {
		const [json, pcm] = decodeAll([encodeMessage(transcriptRequest), encodeMessage(audioMessage)]);
		expect(json!.payload).toBeUndefined();
		expect(decodeMessage<typeof transcriptRequest>(json!)).toEqual(transcriptRequest);
		const decoded = decodeMessage<typeof audioMessage & Record<string, unknown>>(pcm!);
		expect(decoded.samples).toBeInstanceOf(Float32Array);
		expect(Array.from(decoded.samples)).toEqual(Array.from(audioMessage.samples));
		expect({ ...decoded, samples: undefined }).toEqual({ ...audioMessage, samples: undefined });
		expect("$pcm" in decoded).toBe(false);
	});

	it("decodes a stream of several frames split at every byte boundary into the same frames, in order (tunnels deliver arbitrary chunking)", () => {
		const messages = [transcriptRequest, audioMessage, { type: "pong", id: "p" }];
		const stream = Buffer.concat(messages.map(message => encodeMessage(message)));
		const decode = (chunks: Uint8Array[]) => decodeAll(chunks).map(frame => decodeMessage(frame));
		expect(decode([stream])).toEqual(messages);
		for (let split = 0; split <= stream.length; split++) {
			expect(decode([stream.subarray(0, split), stream.subarray(split)])).toEqual(messages);
		}
		expect(decode(Array.from(stream, (_, at) => stream.subarray(at, at + 1)))).toEqual(messages);
	});

	it("keeps a decoded payload intact after later frames reuse the decoder buffer", () => {
		const first = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
		const frames = decodeAll([
			encodeFrame({ type: "a", id: "1" }, first),
			encodeFrame({ type: "b", id: "2" }, new Uint8Array(8).fill(0xee)),
		]);
		expect(Array.from(frames[0]!.payload!)).toEqual(Array.from(first));
	});

	it("writes the length prefix and PCM samples little-endian (workers on any host read the same bytes)", () => {
		const frame = encodeMessage({ type: "audio", id: "x", samples: new Float32Array([1, -2]) });
		const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
		expect(view.getUint32(0, true)).toBe(frame.length - 4);
		expect(frame[4]).toBe(FRAME_PCM);
		const headerLength = view.getUint32(5, true);
		// 1.0f = 0x3f800000, -2.0f = 0xc0000000, least significant byte first.
		expect(Array.from(frame.subarray(9 + headerLength))).toEqual([0x00, 0x00, 0x80, 0x3f, 0x00, 0x00, 0x00, 0xc0]);
	});

	it("throws on an oversized length prefix instead of buffering a desynchronized stream", () => {
		const corrupt = new Uint8Array([0xff, 0xff, 0xff, 0x7f, 0x00]);
		expect(() => new FrameDecoder().push(corrupt, () => {})).toThrow(/exceeds the frame limit/);
	});
});
