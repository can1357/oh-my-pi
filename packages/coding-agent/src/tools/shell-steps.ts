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

/** The id of a run's own output among its {@link OutputSource}s. */
export const OWN_OUTPUT = "out";
/** A source written within this window reads as flowing. */
export const FLOW_WINDOW_MS = 1_500;

/** One output source of a run: its own output, or a stream it writes. */
export interface OutputSource {
	readonly id: string;
	readonly label: string;
	readonly detail?: string;
	/** Nothing written to it yet. */
	readonly empty: boolean;
	readonly open: boolean;
	readonly modified?: number;
	/** Execution node that writes it (a stream's producer). */
	readonly node?: string;
	/** Its newest text; undefined for binary data. Read for the shown source only. */
	tail(): string | undefined;
}

/** A run's own output as {@link outputSources} takes it. */
export interface OwnOutput {
	/** Its tail while the run goes on; its final text once settled. */
	readonly text: string;
	/** Milliseconds since the UNIX epoch the command last wrote its own output; undefined while it wrote none. */
	readonly modified?: number;
	/** The run goes on. */
	readonly open: boolean;
}

/**
 * A run's output sources: its own output first, then the streams it writes, oldest first. A settled
 * run that never wrote its own output counts it empty: its `text` is only a result notice
 * (`(no output, exit code 0)`), so a stream with text stands in for it ({@link liveSource}).
 */
export function outputSources(own: OwnOutput, streams: readonly ShellStream[]): OutputSource[] {
	const sources: OutputSource[] = [
		{
			id: OWN_OUTPUT,
			label: "Output",
			empty: own.text === "" || (!own.open && own.modified === undefined),
			open: own.open,
			modified: own.modified,
			tail: () => own.text,
		},
	];
	for (const stream of streams) {
		sources.push({
			id: stream.id,
			label: stream.kind === "file" ? stream.consumer : `${stream.producer} | ${stream.consumer}`,
			detail: stream.kind === "file" ? `written by ${stream.producer}` : "pipe",
			empty: stream.bytes === 0,
			open: stream.open,
			modified: stream.modified || undefined,
			node: stream.node,
			tail: () => stream.tail(),
		});
	}
	return sources;
}

/**
 * The source a view follows unless the user picked one, among {@link outputSources}: the run's own
 * output while it flows, else the open stream written last when that is newer than the own output
 * (`make > build.log`, or `cargo build 2>&1 | tail -3` until `tail` prints). With no own output at
 * all, a finished stream with text stands in for it too. The jobs sheet's output pane and the wait
 * card's console follow it.
 */
export function liveSource(sources: readonly OutputSource[], now: number): OutputSource {
	const own = sources[0]!;
	if (own.modified !== undefined && now - own.modified < FLOW_WINDOW_MS) return own;
	let live: OutputSource | undefined;
	for (let i = 1; i < sources.length; i++) {
		const source = sources[i]!;
		if (!source.open && (source.empty || !own.empty)) continue;
		if (!live || (source.modified ?? 0) > (live.modified ?? 0)) live = source;
	}
	if (!live || (!own.empty && (live.modified ?? 0) <= (own.modified ?? 0))) return own;
	return live;
}

/** The step a shell view highlights. */
export interface ShellStepView {
	/** Execution nodes of the presentation that write the shown source. */
	readonly focus: readonly string[];
}
