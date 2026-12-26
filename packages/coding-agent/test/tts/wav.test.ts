import { describe, expect, test } from "bun:test";
import { decodeWav, encodeWav, joinWav, type Pcm16Wav, readPcm16Wav } from "@oh-my-pi/pi-coding-agent/tts/wav";

/** 48 kHz stereo clip holding `values` as interleaved samples. */
const clip = (...values: number[]): Pcm16Wav => ({
	channels: 2,
	sampleRate: 48_000,
	samples: new Uint8Array(new Int16Array(values).buffer),
});

/** A finished two-frame file with some 16-bit header fields overwritten. */
function patched(fields: Record<number, number>): Uint8Array {
	const { wav } = joinWav([clip(1, 2, 3, 4)]);
	const view = new DataView(wav.buffer);
	for (const [offset, value] of Object.entries(fields)) view.setUint16(Number(offset), value, true);
	return wav;
}

describe("PCM16 WAV files", () => {
	test("joins parts in order and keeps the comment", () => {
		const { wav, seconds } = joinWav([clip(1, -1), clip(2, -2, 3, -3)], "omp generate_sound audiogen_abc");
		expect(readPcm16Wav(wav)).toEqual({ ...clip(1, -1, 2, -2, 3, -3), comment: "omp generate_sound audiogen_abc" });
		expect(seconds).toBe(3 / 48_000);
		expect(new DataView(wav.buffer).getUint32(4, true)).toBe(wav.length - 8);
	});

	test("drops a partial last frame, which would swap the channels of the next part", () => {
		// The data chunk declares 6 of its 8 bytes: one frame and a stray left sample.
		expect(readPcm16Wav(patched({ 40: 6 })).samples).toEqual(clip(1, 2).samples);
	});

	test("rejects a file cut short, which decoding streamed speech accepts", () => {
		const cut = patched({}).subarray(0, 48);
		expect(() => readPcm16Wav(cut)).toThrow("incomplete");
		expect(decodeWav(cut).pcm).toHaveLength(1);
	});

	test("rejects files without usable PCM16 audio", () => {
		expect(() => readPcm16Wav(new Uint8Array(10))).toThrow("Not a WAVE file");
		expect(() => readPcm16Wav(patched({}).subarray(0, 36))).toThrow("no audio data");
		expect(() => readPcm16Wav(patched({ 40: 0 }).subarray(0, 44))).toThrow("no audio data");
		expect(() => readPcm16Wav(patched({ 22: 0 }))).toThrow("invalid sample rate or channel count");
		expect(() => readPcm16Wav(patched({ 34: 24 }))).toThrow("Not a 16-bit PCM");
		const speech = readPcm16Wav(encodeWav(new Float32Array(4), 16_000));
		expect(() => joinWav([speech, clip(1, 2)])).toThrow("different sample rates");
	});

	test("encodes speech with a canonical mono header", () => {
		const view = new DataView(encodeWav(new Float32Array([0.5, -0.5]), 8_000).buffer);
		const riffSize = view.getUint32(4, true);
		const [formatTag, channels] = [view.getUint16(20, true), view.getUint16(22, true)];
		const [sampleRate, byteRate] = [view.getUint32(24, true), view.getUint32(28, true)];
		const [blockAlign, bits, dataBytes] = [
			view.getUint16(32, true),
			view.getUint16(34, true),
			view.getUint32(40, true),
		];
		expect({ riffSize, formatTag, channels, sampleRate, byteRate, blockAlign, bits, dataBytes }).toEqual({
			riffSize: 40,
			formatTag: 1,
			channels: 1,
			sampleRate: 8_000,
			byteRate: 16_000,
			blockAlign: 2,
			bits: 16,
			dataBytes: 4,
		});
	});
});
