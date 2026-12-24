const WAV_HEADER_BYTES = 44;
const PCM16_FORMAT = 1;
const BITS_PER_SAMPLE = 16;
const INT16_MAX = 32_767;
const INT16_MIN = -32_768;

/**
 * Assemble a mono PCM16 WAV byte buffer from Float32 PCM samples (normalized
 * [-1, 1] amplitudes, as the local TTS worker emits them) at `sampleRate`.
 * No external encoder is involved — we write a canonical 44-byte RIFF/
 * WAVE header followed by little-endian signed 16-bit samples. Samples are
 * clamped before quantization so out-of-range float values do not wrap.
 */
export function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array {
	const dataBytes = samples.length * (BITS_PER_SAMPLE / 8);
	const buffer = new ArrayBuffer(WAV_HEADER_BYTES + dataBytes);
	const view = new DataView(buffer);
	writePcm16Header(view, { channels: 1, sampleRate, dataBytes, riffSize: WAV_HEADER_BYTES - 8 + dataBytes });
	let offset = WAV_HEADER_BYTES;
	for (let i = 0; i < samples.length; i += 1) {
		const sample = samples[i]!;
		const clamped = sample > 1 ? 1 : sample < -1 ? -1 : sample;
		const quantized =
			clamped < 0
				? Math.max(INT16_MIN, Math.round(clamped * -INT16_MIN))
				: Math.min(INT16_MAX, Math.round(clamped * INT16_MAX));
		view.setInt16(offset, quantized, true);
		offset += 2;
	}

	return new Uint8Array(buffer);
}

/** Mono PCM decoded from a WAV file. */
export interface DecodedWav {
	pcm: Float32Array;
	sampleRate: number;
}

const FLOAT_FORMAT = 3;
const EXTENSIBLE_FORMAT = 0xfffe;

interface WavFormat {
	tag: number;
	channels: number;
	sampleRate: number;
	bits: number;
}

interface WavChunk {
	id: string;
	/** Byte range of the chunk's content. */
	body: number;
	end: number;
}

/**
 * Chunks of a RIFF/WAVE byte buffer, in file order.
 *
 * @throws when the buffer is not a WAVE file.
 */
function* wavChunks(view: DataView): Generator<WavChunk> {
	if (view.byteLength < 12 || readAscii(view, 0) !== "RIFF" || readAscii(view, 8) !== "WAVE") {
		throw new Error("Not a WAVE file");
	}
	let offset = 12;
	while (offset + 8 <= view.byteLength) {
		const size = view.getUint32(offset + 4, true);
		const body = offset + 8;
		// A streamed file may declare more data than it holds.
		const end = Math.min(view.byteLength, body + size);
		yield { id: readAscii(view, offset), body, end };
		offset = end + (size % 2);
	}
}

function readWavFormat(view: DataView, { body, end }: WavChunk): WavFormat {
	let tag = view.getUint16(body, true);
	if (tag === EXTENSIBLE_FORMAT && end - body >= 26) tag = view.getUint16(body + 24, true);
	return {
		tag,
		channels: view.getUint16(body + 2, true),
		sampleRate: view.getUint32(body + 4, true),
		bits: view.getUint16(body + 14, true),
	};
}

/**
 * Decode a RIFF/WAVE byte buffer (8/16/24/32-bit PCM, or 32-bit float) into
 * mono Float32 samples in [-1, 1], averaging the channels. Cloud speech
 * providers answer a `wav` request with such a file.
 *
 * @throws when the buffer is not a WAVE file in one of those sample formats.
 */
export function decodeWav(bytes: Uint8Array): DecodedWav {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let format: WavFormat | undefined;
	for (const chunk of wavChunks(view)) {
		const { id, body, end } = chunk;
		if (id === "fmt " && end - body >= 16) {
			format = readWavFormat(view, chunk);
		} else if (id === "data") {
			if (!format) throw new Error("WAVE data precedes its format");
			const { tag, channels, sampleRate, bits } = format;
			const width = bits / 8;
			const read = wavSampleReader(view, tag, bits);
			if (!read || channels === 0) throw new Error(`Unsupported WAVE sample format (tag ${tag}, ${bits}-bit)`);
			const frames = Math.floor((end - body) / (width * channels));
			const pcm = new Float32Array(frames);
			for (let frame = 0; frame < frames; frame += 1) {
				let sum = 0;
				for (let channel = 0; channel < channels; channel += 1) {
					sum += read(body + (frame * channels + channel) * width);
				}
				pcm[frame] = sum / channels;
			}
			return { pcm, sampleRate };
		}
	}
	throw new Error("WAVE file has no audio data");
}

/** Format of a PCM16 WAVE file's audio stream, read without decoding samples. */
export interface WavInfo {
	channels: number;
	sampleRate: number;
	bits: number;
}

/** Format of a PCM16 WAVE file, or `undefined` when it is not a valid PCM16 WAVE file with audio. */
export function readPcm16WavInfo(bytes: Uint8Array): WavInfo | undefined {
	if (bytes.byteLength < WAV_HEADER_BYTES) return undefined;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let format: WavFormat | undefined;
	let hasData = false;
	try {
		for (const chunk of wavChunks(view)) {
			if (chunk.id === "fmt " && chunk.end - chunk.body >= 16) format = readWavFormat(view, chunk);
			else if (chunk.id === "data") hasData = true;
		}
	} catch {
		return undefined;
	}
	if (!hasData || format?.tag !== PCM16_FORMAT || format.bits !== BITS_PER_SAMPLE) return undefined;
	if (format.channels === 0 || format.sampleRate === 0) return undefined;
	return { channels: format.channels, sampleRate: format.sampleRate, bits: format.bits };
}

/**
 * One WAVE file that plays `parts` in order, with their samples untouched, and
 * carries `comment` in its metadata.
 *
 * @throws when a part is not PCM16 or the parts differ in sample rate or channels.
 */
export function joinWav(parts: readonly Uint8Array[], comment?: string): { wav: Uint8Array; seconds: number } {
	let format: WavFormat | undefined;
	const samples: Uint8Array[] = [];
	for (const part of parts) {
		const view = new DataView(part.buffer, part.byteOffset, part.byteLength);
		let partFormat: WavFormat | undefined;
		const partSamples: Uint8Array[] = [];
		for (const chunk of wavChunks(view)) {
			if (chunk.id === "fmt " && chunk.end - chunk.body >= 16) partFormat = readWavFormat(view, chunk);
			else if (chunk.id === "data") partSamples.push(part.subarray(chunk.body, chunk.end));
		}
		if (partFormat?.tag !== PCM16_FORMAT || partFormat.bits !== BITS_PER_SAMPLE) {
			throw new Error("Only 16-bit PCM WAVE files can be joined");
		}
		if (partFormat.channels === 0 || partFormat.sampleRate === 0) {
			throw new Error("WAVE file has an invalid sample rate or channel count");
		}
		if (partSamples.length === 0) throw new Error("WAVE file has no audio data");
		format ??= partFormat;
		if (partFormat.sampleRate !== format.sampleRate || partFormat.channels !== format.channels) {
			throw new Error("WAVE files with different sample rates or channel counts cannot be joined");
		}
		const blockAlign = partFormat.channels * (BITS_PER_SAMPLE / 8);
		// Drop any trailing partial frame so the next part stays channel- and sample-aligned.
		for (const slice of partSamples) {
			const aligned = slice.length - (slice.length % blockAlign);
			samples.push(aligned === slice.length ? slice : slice.subarray(0, aligned));
		}
	}
	if (!format) throw new Error("No WAVE files to join");

	const dataBytes = samples.reduce((total, chunk) => total + chunk.length, 0);
	const dataPad = dataBytes % 2;
	const text = comment === undefined ? undefined : new TextEncoder().encode(comment);
	// LIST/INFO chunk with one NUL-terminated ICMT entry, padded to an even length.
	const commentBytes = text ? text.length + 1 : 0;
	const listBytes = text ? 20 + commentBytes + (commentBytes % 2) : 0;
	const wav = new Uint8Array(WAV_HEADER_BYTES + dataBytes + dataPad + listBytes);
	const view = new DataView(wav.buffer);
	const blockAlign = format.channels * (BITS_PER_SAMPLE / 8);
	const byteRate = format.sampleRate * blockAlign;
	writePcm16Header(view, {
		channels: format.channels,
		sampleRate: format.sampleRate,
		dataBytes,
		riffSize: wav.length - 8,
	});
	let offset = WAV_HEADER_BYTES;
	for (const chunk of samples) {
		wav.set(chunk, offset);
		offset += chunk.length;
	}
	offset += dataPad;
	if (text) {
		writeAscii(view, offset, "LIST");
		view.setUint32(offset + 4, listBytes - 8, true);
		writeAscii(view, offset + 8, "INFO");
		writeAscii(view, offset + 12, "ICMT");
		view.setUint32(offset + 16, commentBytes, true);
		wav.set(text, offset + 20);
	}
	return { wav, seconds: dataBytes / byteRate };
}

function writePcm16Header(
	view: DataView,
	{
		channels,
		sampleRate,
		dataBytes,
		riffSize,
	}: { channels: number; sampleRate: number; dataBytes: number; riffSize: number },
): void {
	const blockAlign = channels * (BITS_PER_SAMPLE / 8);
	writeAscii(view, 0, "RIFF");
	view.setUint32(4, riffSize, true);
	writeAscii(view, 8, "WAVE");
	writeAscii(view, 12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, PCM16_FORMAT, true);
	view.setUint16(22, channels, true);
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * blockAlign, true);
	view.setUint16(32, blockAlign, true);
	view.setUint16(34, BITS_PER_SAMPLE, true);
	writeAscii(view, 36, "data");
	view.setUint32(40, dataBytes, true);
}

/** Comment in a WAVE file's metadata, or `undefined` without one. */
export function readWavComment(bytes: Uint8Array): string | undefined {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	for (const { id, body, end } of wavChunks(view)) {
		if (id !== "LIST" || end - body < 4 || readAscii(view, body) !== "INFO") continue;
		let offset = body + 4;
		while (offset + 8 <= end) {
			const size = view.getUint32(offset + 4, true);
			const text = bytes.subarray(offset + 8, Math.min(end, offset + 8 + size));
			if (readAscii(view, offset) === "ICMT") return new TextDecoder().decode(text).replace(/\0+$/, "");
			offset += 8 + size + (size % 2);
		}
	}
	return undefined;
}

/** Reader of one little-endian sample at a byte offset, normalized to [-1, 1]. */
function wavSampleReader(view: DataView, tag: number, bits: number): ((offset: number) => number) | undefined {
	if (tag === FLOAT_FORMAT) return bits === 32 ? offset => view.getFloat32(offset, true) : undefined;
	if (tag !== PCM16_FORMAT) return undefined;
	switch (bits) {
		case 8:
			// 8-bit PCM is unsigned.
			return offset => (view.getUint8(offset) - 128) / 128;
		case 16:
			return offset => view.getInt16(offset, true) / 32_768;
		case 24:
			return offset => ((view.getInt8(offset + 2) << 16) | view.getUint16(offset, true)) / 8_388_608;
		case 32:
			return offset => view.getInt32(offset, true) / 2_147_483_648;
		default:
			return undefined;
	}
}

function readAscii(view: DataView, offset: number): string {
	return String.fromCharCode(
		view.getUint8(offset),
		view.getUint8(offset + 1),
		view.getUint8(offset + 2),
		view.getUint8(offset + 3),
	);
}

function writeAscii(view: DataView, offset: number, text: string): void {
	for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
}

/**
 * Linearly resample mono Float32 PCM from `fromRate` to `toRate`. Speech only
 * needs this when a mid-utterance fail-over lands on a model with another rate,
 * so plain interpolation (no anti-aliasing filter) is enough. Returns `pcm`
 * itself when the rates match.
 */
export function resamplePcm(pcm: Float32Array, fromRate: number, toRate: number): Float32Array {
	if (fromRate === toRate || pcm.length === 0) return pcm;
	const out = new Float32Array(Math.max(1, Math.round((pcm.length * toRate) / fromRate)));
	const step = fromRate / toRate;
	const last = pcm.length - 1;
	for (let i = 0; i < out.length; i += 1) {
		const position = i * step;
		const lower = Math.floor(position);
		if (lower >= last) {
			out[i] = pcm[last]!;
			continue;
		}
		const fraction = position - lower;
		out[i] = pcm[lower]! + (pcm[lower + 1]! - pcm[lower]!) * fraction;
	}
	return out;
}
