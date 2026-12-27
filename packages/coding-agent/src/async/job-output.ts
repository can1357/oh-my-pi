import type { PipeStreamInfo, PipeStreams, Shell } from "@oh-my-pi/pi-natives";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { replaceTabs } from "../utils/text-width";
import type { AsyncJob } from "./job-manager";

export type JobOutputKind = "output" | "pipe" | "file";

export interface JobOutputStreamInfo {
	readonly id: number;
	readonly kind: JobOutputKind;
	readonly label: string;
	readonly lines: number;
	readonly partial: boolean;
	readonly firstKeptLine: number;
	readonly bytes: number;
	readonly open: boolean;
	readonly binary: boolean;
	readonly modified?: number;
	readonly replacedBy?: number;
}
export interface JobOutputReadRequest {
	readonly from: number;
	readonly max: number;
	readonly newest?: boolean;
}
export interface JobOutputLines {
	readonly from: number;
	readonly lines: readonly string[];
	readonly clipped: readonly number[];
	readonly firstKeptLine: number;
	readonly total: number;
	readonly partial: boolean;
	readonly open: boolean;
	readonly binary: boolean;
}
/** The newest output of a stream as the job wrote it, its unfinished last line included. */
export interface JobOutputTail {
	/** Masked by the job's sanitizer as one text: a secret can span lines, tabs and line ends. */
	readonly text: string;
	/**
	 * The same output unmasked, when masking changed it. Only for finding which values are secret: the
	 * reader's session may not know a value the job's own sanitizer found, as with a job handed to a parent.
	 */
	readonly raw?: string;
	/** Older output precedes `text`, so its first line may be the rest of a longer one. */
	readonly cut: boolean;
}
export interface JobOutputSet {
	list(): Promise<readonly JobOutputStreamInfo[]>;
	readLines(streamId: number, request: JobOutputReadRequest): Promise<JobOutputLines | undefined>;
	readTail(streamId: number, maxBytes: number): Promise<JobOutputTail | undefined>;
}
export interface JobOutputSource extends JobOutputStreamInfo {
	readonly jobId: string;
	readonly generation: number;
	readonly uri: string;
	readLines(from: number, max: number, options?: { newest?: boolean }): Promise<JobOutputLines | undefined>;
	readTail(maxBytes: number): Promise<JobOutputTail | undefined>;
}
export interface JobResultTail {
	readonly streamId: number;
	readonly uri: string;
	readonly from: number;
	readonly lines: readonly string[];
	readonly fragment?: string;
	/** True when `uri` points at a saved artifact that outlives the job row. */
	readonly spilled?: boolean;
}
export const RESULT_TAIL_LINES = 20;
const RETAINED_BYTES = 1024 * 1024;

/** `"shown"`: the text is never written back, so secrets are masked in more forms (`SecretObfuscator.obfuscateShown`). */
type Sanitizer = (text: string, use?: "shown") => string;

/** One raw output line as it is shown: no escapes, overwritten text or control characters, and tabs as spaces. */
export function normalizeOutputLine(text: string, sanitize?: Sanitizer): string {
	let line = sanitize ? sanitize(text) : text;
	if (line.includes("\x1b")) line = Bun.stripANSI(line);
	if (line.endsWith("\r")) line = line.slice(0, -1);
	return replaceTabs(sanitizeText(line.slice(line.lastIndexOf("\r") + 1))).replaceAll("\n", " ");
}

export function jobStreamUri(jobId: string, streamId: number): string {
	return `proc://${jobId}/streams/${streamId}`;
}

export async function jobOutputSources(
	job: Pick<AsyncJob, "id" | "generation" | "outputs">,
): Promise<JobOutputSource[]> {
	const { outputs, id: jobId, generation } = job;
	if (!outputs) return [];
	return (await outputs.list()).map(info => ({
		...info,
		jobId,
		generation,
		uri: jobStreamUri(jobId, info.id),
		readLines: (from, max, options) => outputs.readLines(info.id, { from, max, ...options }),
		readTail: maxBytes => outputs.readTail(info.id, maxBytes),
	}));
}

/**
 * The stream a job result or `wait` tail shows unasked: the job's own output, else the oldest
 * redirected file with unread lines.
 */
export function primaryOutputSource(
	sources: readonly JobOutputSource[],
	after: (streamId: number) => number,
): JobOutputSource | undefined {
	return bestSource(sources, source => source.lines > after(source.id) && source.firstKeptLine <= source.lines);
}

/** The source whose {@link JobOutputSource.readTail} shows the job best; an unfinished line is enough. */
export function tailOutputSource(sources: readonly JobOutputSource[]): JobOutputSource | undefined {
	return bestSource(sources, source => source.bytes > 0 && source.replacedBy === undefined);
}

/**
 * The job's own output, else its oldest redirected file. Never a pipe: its bytes are one stage's
 * input to the next, which the job may filter precisely to keep out of its output. Pipes are read
 * by URI only.
 */
function bestSource(
	sources: readonly JobOutputSource[],
	readable: (source: JobOutputSource) => boolean,
): JobOutputSource | undefined {
	let best: JobOutputSource | undefined;
	for (const source of sources) {
		if (source.kind === "pipe" || source.binary || !readable(source)) continue;
		if (source.id === 0) return source;
		if (!best || source.id < best.id) best = source;
	}
	return best;
}

/** A bounded UTF-8 ring. LF counts survive byte eviction, even if a single line exceeds the whole ring. */
export class LineJournal {
	#ring = Buffer.alloc(0);
	#head = 0;
	#length = 0;
	#bytes = 0;
	#lines = 0;
	#retainedLF = 0;
	#cutHead = false;
	#fragment = false;
	#highSurrogate = "";
	#open = true;
	#binary = false;
	#modified?: number;

	push(chunk: string): void {
		if (!chunk || !this.#open) return;
		this.#modified = Date.now();
		if (this.#highSurrogate) {
			chunk = this.#highSurrogate + chunk;
			this.#highSurrogate = "";
		}
		const last = chunk.charCodeAt(chunk.length - 1);
		if (last >= 0xd800 && last <= 0xdbff) {
			// A string producer may split a surrogate pair even though the underlying stream is valid UTF-8.
			this.#highSurrogate = chunk.slice(-1);
			chunk = chunk.slice(0, -1);
			if (!chunk) return;
		}
		this.#binary ||= chunk.includes("\0");
		this.#fragment = !chunk.endsWith("\n");
		const size = Buffer.byteLength(chunk);
		const previousBytes = this.#bytes;
		const previousLines = this.#lines;
		this.#bytes += size;
		for (let i = chunk.indexOf("\n"); i >= 0; i = chunk.indexOf("\n", i + 1)) this.#lines++;
		// Encode only the retained suffix (plus one byte of preceding context).
		const data = Buffer.from(chunk.length > RETAINED_BYTES + 1 ? chunk.slice(-RETAINED_BYTES - 1) : chunk);
		if (size >= RETAINED_BYTES) {
			const start = data.length - RETAINED_BYTES;
			this.#cutHead = start > 0 ? data[start - 1] !== 10 : previousBytes > 0 && this.#byte(this.#length - 1) !== 10;
			if (this.#ring.length !== RETAINED_BYTES) this.#ring = Buffer.allocUnsafe(RETAINED_BYTES);
			data.copy(this.#ring, 0, start);
			this.#head = 0;
			this.#length = RETAINED_BYTES;
			this.#retainedLF = this.#countLF(this.#ring);
			return;
		}
		const capacity = Math.min(RETAINED_BYTES, this.#length + size);
		if (this.#ring.length < capacity) {
			const grown = Buffer.allocUnsafe(Math.min(RETAINED_BYTES, Math.max(256, capacity, this.#ring.length * 2)));
			const contiguous = Math.min(this.#length, this.#ring.length - this.#head);
			this.#ring.copy(grown, 0, this.#head, this.#head + contiguous);
			this.#ring.copy(grown, contiguous, 0, this.#length - contiguous);
			this.#ring = grown;
			this.#head = 0;
		}
		const drop = this.#length + size - capacity;
		if (drop > 0) {
			this.#cutHead = this.#byte(drop - 1) !== 10;
			for (let i = 0; i < drop; i++) if (this.#byte(i) === 10) this.#retainedLF--;
			this.#head = (this.#head + drop) % this.#ring.length;
			this.#length -= drop;
		}
		const writeAt = (this.#head + this.#length) % this.#ring.length;
		const written = data.copy(this.#ring, writeAt);
		if (written < size) data.copy(this.#ring, 0, written);
		this.#length += size;
		this.#retainedLF += this.#lines - previousLines;
	}

	#countLF(bytes: Buffer): number {
		let lines = 0;
		for (let i = bytes.indexOf(10); i >= 0; i = bytes.indexOf(10, i + 1)) lines++;
		return lines;
	}
	#byte(offset: number): number {
		return this.#ring[(this.#head + offset) % this.#ring.length];
	}

	end(): void {
		if (this.#highSurrogate) {
			const modified = this.#modified;
			this.#highSurrogate = "";
			this.push("�");
			this.#modified = modified;
		}
		this.#open = false;
	}

	info(): JobOutputStreamInfo {
		return {
			id: 0,
			kind: "output",
			label: "output",
			bytes: this.#bytes,
			modified: this.#modified,
			lines: this.#lines + Number(!this.#open && this.#fragment),
			partial: this.#open && (this.#fragment || Boolean(this.#highSurrogate)),
			firstKeptLine: this.#lines - this.#retainedLF + 1 + Number(this.#cutHead),
			open: this.#open,
			binary: this.#binary,
		};
	}

	readLines(request: JobOutputReadRequest, sanitize?: Sanitizer): JobOutputLines {
		const { lines: total, firstKeptLine, open, partial, binary } = this.info();
		const from = Math.max(request.from, firstKeptLine, request.newest ? total - request.max + 1 : 1);
		const lines: string[] = [];
		const page = { from, lines, clipped: [], firstKeptLine, total, partial, open, binary };
		if (binary || from > total || request.max <= 0) return page;
		let number = firstKeptLine - Number(this.#cutHead);
		let start = 0;
		// In the common tail read, seek from the end rather than scanning a MiB of old progress on every wait.
		if (from > firstKeptLine && this.#lines + 1 - from < from - firstKeptLine) {
			let next = this.#lines + 1;
			for (let i = this.#length - 1; i >= 0; i--) {
				if (this.#byte(i) !== 10 || next-- !== from) continue;
				start = i + 1;
				number = from;
				break;
			}
		}
		for (let end = start; end <= this.#length; end++) {
			if (end !== this.#length && this.#byte(end) !== 10) continue;
			if (number >= from) {
				const at = (this.#head + start) % this.#ring.length;
				const len = end - start;
				const first = this.#ring.subarray(at, at + len);
				const text =
					first.length === len
						? first.toString()
						: Buffer.concat([first, this.#ring.subarray(0, len - first.length)]).toString();
				lines.push(normalizeOutputLine(text, sanitize));
			}
			if (++number > total || lines.length === request.max) break;
			start = end + 1;
		}
		return page;
	}

	readTail(maxBytes: number, sanitize?: Sanitizer): JobOutputTail {
		const size = Math.min(maxBytes, this.#length);
		const at = (this.#head + this.#length - size) % (this.#ring.length || 1);
		const first = this.#ring.subarray(at, at + size);
		const data = first.length === size ? first : Buffer.concat([first, this.#ring.subarray(0, size - first.length)]);
		return outputTail(data, this.#bytes > size, sanitize);
	}
}

function outputTail(data: Buffer, cut: boolean, sanitize: Sanitizer | undefined): JobOutputTail {
	const raw = data.toString();
	const text = sanitize ? sanitize(raw, "shown") : raw;
	return text === raw ? { text, cut } : { text, raw, cut };
}

function streamInfo(info: PipeStreamInfo, sanitize?: Sanitizer): JobOutputStreamInfo {
	const label =
		info.kind === "output" ? "output" : info.kind === "file" ? info.consumer : `${info.producer} → ${info.consumer}`;
	return {
		id: info.id,
		kind: info.kind,
		label: normalizeOutputLine(label, sanitize),
		bytes: info.total,
		open: info.open,
		lines: info.lines,
		partial: info.partial,
		binary: info.binary,
		firstKeptLine: info.firstKeptLine,
		// 0 for a file that cannot be read any more.
		modified: info.total > 0 && info.modified > 0 ? info.modified : undefined,
		replacedBy: info.replacedBy,
	};
}

function outputSet(
	primary: LineJournal | undefined,
	native: () => PipeStreams | null | undefined,
	sanitize?: Sanitizer,
): JobOutputSet {
	return {
		async list() {
			const list = (await native()?.scan())?.map(info => streamInfo(info, sanitize)) ?? [];
			if (primary) list.unshift(primary.info());
			return list;
		},
		async readLines(id, request) {
			if (primary && id === 0) return primary.readLines(request, sanitize);
			const result = await native()?.readLines(id, { ...request, maxLineBytes: RETAINED_BYTES });
			return result
				? { ...result, lines: result.binary ? [] : result.lines.map(line => normalizeOutputLine(line, sanitize)) }
				: undefined;
		},
		async readTail(id, maxBytes) {
			if (primary && id === 0) return primary.readTail(maxBytes, sanitize);
			const streams = native();
			const total = streams?.list().find(info => info.id === id)?.total;
			if (total === undefined) return undefined;
			const chunk = streams?.read(id, Math.max(0, total - maxBytes));
			return chunk ? outputTail(chunk.data, chunk.start > 0, sanitize) : undefined;
		},
	};
}

export function shellJobOutputs(shell: Shell, token: number, sanitize?: Sanitizer): JobOutputSet {
	return outputSet(undefined, () => shell.jobStreams(token), sanitize);
}

export function runJobOutputs(
	primary: LineJournal | undefined,
	streams: PipeStreams | undefined,
	sanitize?: Sanitizer,
): JobOutputSet {
	return outputSet(primary, () => streams, sanitize);
}
