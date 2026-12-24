import { describe, expect, test } from "bun:test";
import { decodeWav, encodeWav, joinWav, readPcm16WavInfo, readWavComment } from "@oh-my-pi/pi-coding-agent/tts/wav";

function makeWav(options: {
	channels?: number;
	sampleRate?: number;
	bits?: number;
	data?: Uint8Array;
	omitData?: boolean;
}): Uint8Array {
	const channels = options.channels ?? 2;
	const sampleRate = options.sampleRate ?? 48_000;
	const bits = options.bits ?? 16;
	const data = options.data ?? new Uint8Array([0, 0, 0, 0]);
	const size = options.omitData ? 36 : 44 + data.length;
	const wav = new Uint8Array(size);
	const view = new DataView(wav.buffer);
	const write = (offset: number, text: string) => {
		for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
	};
	write(0, "RIFF");
	view.setUint32(4, size - 8, true);
	write(8, "WAVE");
	write(12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, channels, true);
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * channels * (bits / 8), true);
	view.setUint16(32, channels * (bits / 8), true);
	view.setUint16(34, bits, true);
	if (!options.omitData) {
		write(36, "data");
		view.setUint32(40, data.length, true);
		wav.set(data, 44);
	}
	return wav;
}

describe("WAV joining and metadata", () => {
	test("keeps channels aligned and the comment readable when a part ends mid-frame", () => {
		// 6 bytes of stereo PCM16 is 1.5 frames: the stray 2 bytes must be dropped, not shift part 2's channels.
		const part1 = makeWav({ data: new Uint8Array([0, 0, 0, 0, 1, 2]) });
		const part2Data = new Uint8Array(4);
		const part2View = new DataView(part2Data.buffer);
		part2View.setInt16(0, 16_384, true);
		part2View.setInt16(2, -16_384, true);
		const part2 = makeWav({ data: part2Data });

		const { wav } = joinWav([part1, part2], "omp generate_sound audiogen_abc");
		expect(readWavComment(wav)).toBe("omp generate_sound audiogen_abc");
		const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
		// Frame 0 is part1 (0, 0); frame 1 is part2 (16384, -16384), unswapped.
		expect(view.getInt16(44 + 4, true)).toBe(16_384);
		expect(view.getInt16(44 + 6, true)).toBe(-16_384);
	});

	test("rejects malformed WAVs with missing data, zero rate or zero channels", () => {
		expect(() => joinWav([makeWav({ omitData: true })])).toThrow("no audio data");
		expect(() => joinWav([makeWav({ channels: 0 })])).toThrow("invalid sample rate");
		expect(() => joinWav([makeWav({ sampleRate: 0 })])).toThrow("invalid sample rate");
		expect(() => joinWav([makeWav({ bits: 24, data: new Uint8Array(6) })])).toThrow("Only 16-bit PCM");
		expect(() => joinWav([encodeWav(new Float32Array(4), 16_000), makeWav({})])).toThrow("different sample rates");
	});

	test("reads PCM16 WAV format without decoding samples", () => {
		expect(readPcm16WavInfo(makeWav({}))).toEqual({ channels: 2, sampleRate: 48_000, bits: 16 });
		expect(readPcm16WavInfo(makeWav({ omitData: true }))).toBeUndefined();
		expect(readPcm16WavInfo(new Uint8Array(10))).toBeUndefined();
		expect(decodeWav(encodeWav(new Float32Array([0.5, -0.5]), 8_000)).sampleRate).toBe(8_000);
	});
});
