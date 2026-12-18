import type { PipeStreamInfo, PipeStreams } from "@oh-my-pi/pi-natives";

/** Bytes off a stream's end a view reads: screens of text, not the megabyte a stream keeps. */
const STREAM_TAIL_BYTES = 64 * 1024;

/** A place a run's command writes besides its own output: a pipe between two stages, or a redirect target file. */
export interface ShellStream {
	/** Stable within the run (`pipe:1`, `file:2`, see {@link shellStreamId}). */
	readonly id: string;
	readonly kind: "pipe" | "file";
	/** Source text of the stage writing a pipe, or of the command whose redirection opened a file. */
	readonly producer: string;
	/** Source text of the stage reading a pipe; a file's absolute path. */
	readonly consumer: string;
	/** Node key (`unit:0:node`) of the command writing it, in the run trace's key space; absent when unknown. */
	readonly node?: string;
	/** Bytes written so far; a file's size. */
	readonly bytes: number;
	readonly open: boolean;
	/** Milliseconds since the UNIX epoch of its last write (a pipe's open time before any; 0 when unknown). */
	readonly modified: number;
	/** Its newest text, from a whole line on; undefined when it carries binary data. Read for the shown stream only. */
	tail(): string | undefined;
}

/** A stream's id among its run's sources: `pipe:<n>`, or `file:<n>` for a redirected file. */
export function shellStreamId(info: PipeStreamInfo): string {
	return `${info.kind}:${info.id}`;
}

function streamTail(streams: PipeStreams, id: number, total: number): string | undefined {
	const chunk = streams.read(id, Math.max(0, total - STREAM_TAIL_BYTES));
	if (!chunk) return "";
	if (chunk.data.indexOf(0) !== -1) return undefined;
	const text = new TextDecoder().decode(chunk.data);
	// A read that starts past the stream's head starts mid-line, maybe mid-character.
	return chunk.start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
}

/** A run's tapped pipes and redirected files as {@link ShellStream}s, oldest first. */
export function nativeShellStreams(streams: PipeStreams): ShellStream[] {
	return streams.list().flatMap(info =>
		info.kind === "output"
			? []
			: [
					{
						id: shellStreamId(info),
						kind: info.kind,
						producer: info.producer,
						consumer: info.consumer,
						...(info.node !== undefined ? { node: info.node } : {}),
						bytes: info.total,
						open: info.open,
						modified: info.modified,
						tail: () => streamTail(streams, info.id, info.total),
					},
				],
	);
}

/** The step a shell view highlights. */
export interface ShellStepView {
	/** Execution nodes of the presentation that write the shown source. */
	readonly focus: readonly string[];
}
