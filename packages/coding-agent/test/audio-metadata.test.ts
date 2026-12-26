import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AudioError,
	formatAudioDetails,
	MAX_AUDIO_DURATION_SEC,
	prepareAudioContent,
	probeAudio,
} from "@oh-my-pi/pi-coding-agent/utils/audio";

/** Silent PCM WAV. RF64 moves the sizes into a `ds64` chunk, as recorders do for files over 4 GiB. */
function createWav(seconds: number, sampleRate: number, bitsPerSample: 8 | 16, rf64 = false): Buffer {
	const blockAlign = bitsPerSample / 8;
	const dataSize = seconds * sampleRate * blockAlign;
	const ds64Size = rf64 ? 36 : 0;
	const header = Buffer.alloc(44 + ds64Size);
	header.write(rf64 ? "RF64" : "RIFF", 0, "latin1");
	header.writeUInt32LE(rf64 ? 0xffffffff : 36 + dataSize, 4);
	header.write("WAVE", 8, "latin1");
	if (rf64) {
		header.write("ds64", 12, "latin1");
		header.writeUInt32LE(28, 16);
		header.writeBigUInt64LE(BigInt(36 + ds64Size + dataSize), 20);
		header.writeBigUInt64LE(BigInt(dataSize), 28);
		header.writeBigUInt64LE(BigInt(seconds * sampleRate), 36);
	}
	const fmt = 12 + ds64Size;
	header.write("fmt ", fmt, "latin1");
	header.writeUInt32LE(16, fmt + 4);
	header.writeUInt16LE(1, fmt + 8); // PCM
	header.writeUInt16LE(1, fmt + 10); // mono
	header.writeUInt32LE(sampleRate, fmt + 12);
	header.writeUInt32LE(sampleRate * blockAlign, fmt + 16);
	header.writeUInt16LE(blockAlign, fmt + 20);
	header.writeUInt16LE(bitsPerSample, fmt + 22);
	header.write("data", fmt + 24, "latin1");
	header.writeUInt32LE(rf64 ? 0xffffffff : dataSize, fmt + 28);
	return Buffer.concat([header, Buffer.alloc(dataSize, bitsPerSample === 8 ? 0x80 : 0)]);
}

/** MPEG-1 Layer III frames of 24 ms (48 kHz, 32 kbit/s, mono) without a Xing header, so nothing declares the length. */
function createMp3(seconds: number): Buffer {
	const frame = Buffer.alloc(96);
	frame.set([0xff, 0xfb, 0x14, 0xc0]);
	return Buffer.concat(Array.from({ length: Math.round(seconds / 0.024) }, () => frame));
}

const OGG_CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
	let crc = n << 24;
	for (let bit = 0; bit < 8; bit++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
	return crc >>> 0;
});

/** One Ogg page holding one packet. Flags: 2 begins a logical stream, 4 ends it. */
function oggPage(serial: number, sequence: number, flags: number, granule: bigint, packet: Buffer): Buffer {
	const lacing = [...Array.from({ length: Math.floor(packet.length / 255) }, () => 255), packet.length % 255];
	const page = Buffer.concat([Buffer.alloc(27 + lacing.length), packet]);
	page.write("OggS", 0, "latin1");
	page.writeUInt8(flags, 5);
	page.writeBigUInt64LE(granule, 6);
	page.writeUInt32LE(serial, 14);
	page.writeUInt32LE(sequence, 18);
	page.writeUInt8(lacing.length, 26);
	page.set(lacing, 27);
	let crc = 0;
	for (const byte of page) crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]!) >>> 0;
	page.writeUInt32LE(crc, 22);
	return page;
}

/** Chained Ogg Opus: links of the given lengths one after another, each a logical stream with its own serial number. */
function createChainedOggOpus(...linkSeconds: number[]): Buffer {
	const preSkip = 312;
	const head = Buffer.alloc(19);
	head.write("OpusHead", 0, "latin1");
	head.writeUInt8(1, 8); // version
	head.writeUInt8(1, 9); // mono
	head.writeUInt16LE(preSkip, 10);
	head.writeUInt32LE(48_000, 12);
	const tags = Buffer.alloc(16);
	tags.write("OpusTags", 0, "latin1");
	const audio = Buffer.from([0xf8, 0xff, 0xfe]); // one 20 ms CELT frame
	return Buffer.concat(
		linkSeconds.flatMap((seconds, link) => {
			const serial = 0x1000 + link;
			return [
				oggPage(serial, 0, 2, 0n, head),
				oggPage(serial, 1, 0, 0n, tags),
				oggPage(serial, 2, 4, BigInt(seconds * 48_000 + preSkip), audio),
			];
		}),
	);
}

/** Ogg holding a Theora video stream and no audio. */
function createVideoOnlyOgg(): Buffer {
	const id = Buffer.alloc(42);
	id.write("\x80theora", 0, "latin1");
	id.set([3, 2, 1], 7); // version
	id.writeUInt16BE(4, 10); // width in macroblocks
	id.writeUInt16BE(3, 12); // height in macroblocks
	id.writeUIntBE(64, 14, 3); // picture width
	id.writeUIntBE(48, 17, 3); // picture height
	id.writeUInt32BE(25, 22); // frame rate numerator
	id.writeUInt32BE(1, 26); // frame rate denominator
	id.writeUIntBE(1, 30, 3); // pixel aspect ratio
	id.writeUIntBE(1, 33, 3);
	id.writeUInt16BE(6 << 5, 40); // keyframe granule shift
	return oggPage(0x2000, 0, 6, 0n, id);
}

/** Paths of open file descriptors, for checking that a file was released (Linux). */
async function openFiles(): Promise<string[]> {
	const fds = await fs.readdir("/proc/self/fd");
	const targets = await Promise.all(fds.map(fd => fs.readlink(`/proc/self/fd/${fd}`).catch(() => "")));
	return targets;
}

// No FFmpeg needed: these must hold on machines that don't have it.
describe("audio metadata", () => {
	let dir: string;

	beforeAll(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-audio-metadata-"));
	});

	afterAll(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	async function write(name: string, content: Buffer | string): Promise<string> {
		const file = path.join(dir, name);
		await Bun.write(file, content);
		return file;
	}

	test("attaches a WAV with its duration and stream details", async () => {
		const file = await write("short.wav", createWav(3, 8000, 16));
		const { audio, meta } = await prepareAudioContent(file);
		expect(audio.durationSeconds).toBeCloseTo(3, 2);
		expect(meta).toMatchObject({ audioCodec: "pcm_s16le", sampleRate: 8000, channels: 1 });
		const details = formatAudioDetails("short.wav", meta, 48_044, audio.mimeType);
		expect(details).toContain("pcm_s16le");
		expect(details).toContain("8 kHz");
		expect(details).toContain("mono");
	});

	test("measures an MP3 that does not declare its length and keeps the short codec name", async () => {
		const meta = await probeAudio(await write("short.mp3", createMp3(6)));
		expect(meta.durationSec).toBeCloseTo(6, 1);
		expect(meta.audioCodec).toBe("mp3");
	});

	test.each([
		["long.mp3", () => createMp3(MAX_AUDIO_DURATION_SEC + 60)],
		["long.wav", () => createWav(MAX_AUDIO_DURATION_SEC + 60, 1000, 8)],
		// Before, an RF64 WAV was "no audio found", and the second link of a chained Ogg was not counted.
		["long-rf64.wav", () => createWav(MAX_AUDIO_DURATION_SEC + 60, 1000, 8, true)],
		[
			"long-chained.opus",
			() => createChainedOggOpus(MAX_AUDIO_DURATION_SEC / 2 + 30, MAX_AUDIO_DURATION_SEC / 2 + 30),
		],
	])("refuses %s over the duration limit", async (name, create) => {
		const file = await write(name, create());
		await expect(prepareAudioContent(file)).rejects.toThrow(/is 21m 0s, exceeding the 20m 0s limit/);
	});

	// The parser throws on the M4A, returns an empty result for the MP3, and finds a video track in the Ogg.
	test.each([
		["text.mp3", () => "this is not audio"],
		["text.m4a", () => "this is not audio"],
		["video-only.ogg", createVideoOnlyOgg],
	])("refuses %s that holds no audio", async (name, create) => {
		const file = await write(name, create());
		const result = prepareAudioContent(file);
		await expect(result).rejects.toBeInstanceOf(AudioError);
		await expect(result).rejects.toThrow(`Could not probe audio '${name}'`);
	});

	test("keeps the full path out of the error for a file it cannot open", async () => {
		const result = probeAudio(path.join(dir, "missing.mp3"));
		await expect(result).rejects.toThrow("Could not probe audio 'missing.mp3'");
		await expect(result).rejects.not.toThrow(dir);
	});

	test.skipIf(process.platform !== "linux")("stops reading and releases the file when aborted", async () => {
		// About 50 MB: scanning it for its length takes long enough to abort halfway.
		const file = await write("abort.mp3", createMp3(12_500));
		const controller = new AbortController();
		const result = probeAudio(file, controller.signal);
		while (!(await openFiles()).includes(file)) await Bun.sleep(1);
		controller.abort();
		await expect(result).rejects.toThrow("Audio operation aborted.");
		expect(await openFiles()).not.toContain(file);
	});
});
