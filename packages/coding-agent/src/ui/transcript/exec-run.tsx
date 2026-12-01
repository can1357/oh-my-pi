/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A command or cell the user ran from the composer (`!cmd`, `$code`; `!!`/`$$`
 * when excluded from context), shown in the transcript as the agent's own
 * `tool` frame with a `you` badge: one run box (source, tail-following terminal
 * output or highlighted file content, foot) and any images below it.
 *
 * {@link ExecRun} holds the run's state as the session reports it (output
 * chunks, PTY bytes, completion, expand state); {@link ExecRunBlock} is its
 * node. The terminal look is `src/ui/styles/transcript/exec-run.ts`.
 */
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { type Accessor, computed, type JSXNode, type KeyEvent, type Signal, signal, untrack } from "@oh-my-pi/pi-tui";
import { registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { isShellTrace, type ShellTrace, type TspCardStatus, type TspTone } from "@oh-my-pi/pi-wire";
import type { MinimizedMeta, OutputMeta, TruncationMeta } from "../../tools/output-meta-format";
import { formatArtifactErrorNotice, formatTruncationMetaNotice } from "../../tools/output-meta-format";
import { detectJsonRows } from "../tools/bash-output/json";
import { BashRunOutput } from "../tools/bash-output/output";
import { plainShellOutput, reloadableTrace, unstyledShellOutput } from "../tools/bash-output/settled";
import { bashOutputVerdict } from "../tools/bash-output/source";
import { type BashDisplayFormat, tracedBashOutput } from "../tools/bash-output/trace";
import { formatMinimized, RunBox, RunFoot, RunInput, type RunState } from "../tools/run";
import { imageBlob, inlineImageTerm } from "./messages/image";
import { imagePlaceholder, imageSize } from "./tool-block";
import { ptyKeyBytes } from "../overlays/panels/pty-console";
import { PtyReplay, styleReplayedRow } from "./pty-replay";

/** Which runner produced the run. */
export type ExecKind = "bash" | "eval";

/** Eval cell languages. */
export type ExecLanguage = "python" | "js";

/** How a run ended (or that it still runs). */
export type ExecStatus = "running" | "complete" | "cancelled" | "error";

/** An image a run produced. */
export interface ExecImage {
	readonly data: string;
	readonly mimeType: string;
}

/** What completion reports beyond the exit code. */
export interface ExecCompletion {
	/** The final output, replacing what streamed. */
	readonly output?: string;
	readonly truncation?: TruncationMeta;
	/** Some lines were cut at the output column cap. */
	readonly columnTruncated?: boolean;
	readonly artifactError?: unknown;
	readonly minimized?: MinimizedMeta;
	readonly images?: readonly ExecImage[];
	readonly showImages?: boolean;
	/** The embedded shell's trace: colors each command's output by what that command ran. */
	readonly trace?: ShellTrace;
}

/** The completion of a run that settled with `output` and `meta`; `bash` adds what only a Bash run reports. */
export function execCompletion(
	output: string,
	meta: OutputMeta | undefined,
	bash?: Pick<ExecCompletion, "minimized" | "images" | "showImages" | "trace">,
): ExecCompletion {
	return {
		output,
		truncation: meta?.truncation,
		columnTruncated: meta?.limits?.columnTruncated !== undefined,
		artifactError: meta?.artifactError,
		...bash,
	};
}

export interface ExecRunOptions {
	readonly kind: ExecKind;
	/** The command (bash) or cell source (eval). */
	readonly source: string;
	/** Excluded from context (`!!` / `$$`). */
	readonly excluded?: boolean;
	readonly language?: ExecLanguage;
	/** Application clock in ms. */
	readonly now?: () => number;
	/** The PTY's size: the frame's inner area. */
	readonly ptyViewport?: { readonly cols: number; readonly rows: number };
}

/** Terminal-only facts of a run (`term`), see the exec-run look. */
export type ExecRunTerm = {
	readonly look: "exec-run";
	readonly kind: ExecKind;
	/** Frame color key: `bashMode` / `pythonMode`, `dim` when excluded. */
	readonly color: string;
	/** Highlight language of an eval cell. */
	readonly lang?: string;
	/** The output rows arrive styled (a PTY replay): no muted wash. */
	readonly styled: boolean;
	/** Output rows, one per line. */
	readonly lines: readonly string[];
	/** Placeholders of images the terminal cannot show. */
	readonly images: readonly string[];
	/** The blob of each image (its placeholder links to the image's file). */
	readonly imageBlobs?: readonly string[];
	/** Notices under a settled run, in order: `{ text, color }`. */
	readonly notices: readonly { readonly text: string; readonly color: string }[];
};

/** Longest output line kept, in cells. */
const MAX_LINE_CELLS = 4000;
/** Output lines kept while a run streams (5 × the collapsed preview). */
const STREAMING_LINE_CAP = 100;
/** Collapsed output rows of the run box's output node. */
const OUTPUT_PREVIEW_LINES = 10;
/** An unclassified Bash run can still print self-describing JSON records. */
const AUTO_JSON = Symbol("auto-json");
type RunOutputFormat = BashDisplayFormat | typeof AUTO_JSON;

const RUN_STATE: Record<ExecStatus, RunState> = {
	running: "running",
	complete: "done",
	cancelled: "cancelled",
	error: "failed",
};

const CARD_STATUS: Record<ExecStatus, TspCardStatus> = {
	running: "running",
	complete: "done",
	cancelled: "cancelled",
	error: "error",
};

/** A user-run command or cell. */
export class ExecRun {
	readonly kind: ExecKind;
	readonly source: string;
	readonly excluded: boolean;
	readonly language: ExecLanguage;
	readonly #now: () => number;
	readonly #startedAt: number;
	readonly #endedAt = signal<number | undefined>(undefined);
	readonly #lines: Signal<readonly string[]> = signal<readonly string[]>([]);
	readonly #status = signal<ExecStatus>("running");
	readonly #exitCode = signal<number | undefined>(undefined);
	readonly #completion = signal<ExecCompletion | undefined>(undefined);
	readonly #expanded = signal(false);
	readonly #pty = signal(false);
	readonly #outputFormat: Signal<RunOutputFormat | undefined>;
	/** The command's untraced format survives exit 1 (a standalone `diff -u` reporting differences). */
	readonly #exitOneOk: boolean;
	readonly #cropped = signal(false);
	readonly #displayFormat: Accessor<RunOutputFormat | undefined>;
	/** The format a trailing CR suspended until the next chunk proves it was CRLF. */
	#formatBeforeCR: RunOutputFormat | undefined;
	/** The retained prefix and omission count of a still-streaming overlong line. */
	#clippedLine: { head: string; omitted: number } | undefined;
	readonly #ptyViewport: { readonly cols: number; readonly rows: number };
	#replay: PtyReplay | undefined;
	#ptyWrites = 0;

	constructor(options: ExecRunOptions) {
		this.kind = options.kind;
		this.source = options.source;
		const verdict = this.kind === "bash" ? bashOutputVerdict(this.source) : undefined;
		this.#exitOneOk = verdict?.exitOneOk === true;
		this.#outputFormat = signal(this.kind === "bash" ? (verdict?.format ?? AUTO_JSON) : undefined);
		this.#displayFormat = computed(() => (this.#cropped() ? undefined : this.#outputFormat()));
		this.excluded = options.excluded ?? false;
		this.language = options.language ?? "python";
		this.#now = options.now ?? Date.now;
		this.#startedAt = this.#now();
		this.#ptyViewport = options.ptyViewport ?? { cols: 78, rows: 20 };
	}

	/** Output rows so far. */
	get lines(): Accessor<readonly string[]> {
		return this.#lines;
	}

	get status(): Accessor<ExecStatus> {
		return this.#status;
	}

	get exitCode(): Accessor<number | undefined> {
		return this.#exitCode;
	}

	get completion(): Accessor<ExecCompletion | undefined> {
		return this.#completion;
	}

	get expanded(): Accessor<boolean> {
		return this.#expanded;
	}

	get pty(): Accessor<boolean> {
		return this.#pty;
	}

	/** Controls are checked before the PTY replay or completion sanitizer can erase them. */
	get outputFormat(): Accessor<RunOutputFormat | undefined> {
		return this.#displayFormat;
	}

	#observeOutput(chunk: string): void {
		if (!chunk) return;
		const format = this.#formatBeforeCR ?? this.#outputFormat.peek();
		if (!format) return;
		// An isolated CR is cursor movement. Suspend styling until the next chunk proves CRLF.
		const endsCR = chunk.endsWith("\r");
		const plain =
			(!this.#formatBeforeCR || chunk.startsWith("\n")) && plainShellOutput(endsCR ? chunk.slice(0, -1) : chunk);
		this.#formatBeforeCR = plain && endsCR ? format : undefined;
		this.#outputFormat.set(plain && !endsCR ? format : undefined);
	}

	#clampLine(line: string, open = false): string {
		const width = visibleWidth(line);
		let clipped = this.#clippedLine;
		if (clipped) clipped.omitted += width;
		else {
			if (width <= MAX_LINE_CELLS) return line;
			const head = truncate(line, MAX_LINE_CELLS, "");
			clipped = { head, omitted: width - visibleWidth(head) };
			this.#cropped.set(true); // The omission notice is not file content.
		}
		this.#clippedLine = open ? clipped : undefined;
		return `${clipped.head}… [${clipped.omitted} visible columns omitted]`;
	}

	/** Ms run so far, or in total once settled (read untracked: the terminal counts on). */
	elapsedMs(): number {
		return Math.max(0, Math.round((this.#endedAt() ?? untrack(() => this.#now())) - this.#startedAt));
	}

	/** A chunk of plain output: continues the last line, adds the rest. */
	appendOutput(chunk: string): void {
		if (!chunk || this.#pty.peek() || this.#status.peek() !== "running") return;
		this.#observeOutput(chunk);
		// Split only the retained suffix: one write can contain hundreds of thousands of lines.
		let cut = chunk.length;
		for (let n = 0; n < STREAMING_LINE_CAP && cut >= 0; n++) {
			cut = cut > 0 ? chunk.lastIndexOf("\n", cut - 1) : -1;
		}
		const incoming = chunk.slice(cut + 1).split("\n");
		const previous = this.#lines.peek();
		const retained = cut < 0 ? Math.max(0, previous.length - 1) : 0;
		const dropped = Math.max(0, retained + incoming.length - STREAMING_LINE_CAP);
		// Dropping whole lines loses a source grammar's context, but not a JSON row's.
		if ((cut >= 0 || dropped) && (this.#formatBeforeCR ?? this.#outputFormat.peek()) !== AUTO_JSON) {
			this.#cropped.set(true);
		}
		if (cut >= 0) this.#clippedLine = undefined;
		const lines = previous.slice(dropped, retained);
		for (let i = 0; i < incoming.length; i++) {
			const prefix = i === 0 && cut < 0 && !this.#clippedLine ? (previous.at(-1) ?? "") : "";
			const open = i === incoming.length - 1;
			const line = prefix + incoming[i]!;
			lines.push(this.#clampLine(!open && line.endsWith("\r") ? line.slice(0, -1) : line, open));
		}
		this.#lines.set(lines);
	}

	/** Raw terminal bytes of a PTY run; resolves once they are on screen. */
	async appendPtyChunk(chunk: string): Promise<void> {
		if (this.#status.peek() !== "running") return;
		this.#observeOutput(chunk);
		this.#pty.set(true);
		this.#replay ??= new PtyReplay(this.#ptyViewport);
		this.#ptyWrites++;
		try {
			await this.#replay.write(chunk);
		} finally {
			this.#ptyWrites--;
			this.#refreshReplay();
		}
	}

	#refreshReplay(): void {
		const replay = this.#replay;
		if (!replay) return;
		const settled = this.#status.peek() !== "running";
		// The PTY callback delivers bytes without awaiting their replay. Let the
		// last accepted write publish the full scrollback before releasing it.
		if (settled && this.#ptyWrites > 0) return;
		const { rows, completeLines } = replay.rows(settled);
		this.#cropped.set(!completeLines);
		this.#lines.set(rows);
		if (settled) {
			replay.dispose();
			this.#replay = undefined;
		}
	}

	/** The bytes `key` sends the run's PTY (cursor keys follow the program's application-cursor mode). */
	ptyInput(key: KeyEvent): string {
		return ptyKeyBytes(key, this.#replay?.applicationCursorKeys() ?? false);
	}

	/** The run ended: exit code (none when cancelled), final output and notes. */
	setComplete(exitCode: number | undefined, cancelled: boolean, completion?: ExecCompletion): void {
		this.#formatBeforeCR = undefined;
		this.#clippedLine = undefined;
		const format = this.#outputFormat.peek();
		// Only output the run printed whole is the file's content; a standalone `diff -u` exits 1 on differences.
		const differences = exitCode === 1 && format !== undefined && this.#exitOneOk;
		const unstyled = unstyledShellOutput(cancelled, completion);
		// A trace names each output's writer, so compound commands color part by part; it replaces the text's guess.
		const recorded = completion?.trace;
		const trace = this.kind === "bash" && isShellTrace(recorded) ? recorded : undefined;
		if (trace) {
			const traced = reloadableTrace(trace, exitCode, unstyled)
				? tracedBashOutput(
						trace,
						completion?.output === undefined ? "" : sanitizeText(completion.output),
						exitCode === 1,
						completion?.columnTruncated === true,
					)
				: undefined;
			this.#outputFormat.set(traced ?? (unstyled || exitCode !== 0 ? undefined : AUTO_JSON));
		} else if (format && ((exitCode !== 0 && !differences) || unstyled)) this.#outputFormat.set(undefined);
		this.#exitCode.set(exitCode);
		this.#status.set(cancelled ? "cancelled" : exitCode !== undefined && exitCode !== 0 ? "error" : "complete");
		if (this.#endedAt.peek() === undefined) this.#endedAt.set(this.#now());
		// Eval runs report only their output and its truncation notes.
		this.#completion.set(
			this.kind === "eval" && completion
				? { output: completion.output, truncation: completion.truncation, artifactError: completion.artifactError }
				: completion,
		);
		if (this.#replay) {
			this.#refreshReplay();
		} else if (completion?.output !== undefined) {
			const clean = sanitizeText(completion.output);
			this.#cropped.set(false); // The authoritative output replaces the streaming window.
			this.#lines.set(clean ? clean.split("\n").map(line => this.#clampLine(line)) : []);
		}
	}

	setExpanded(expanded: boolean): void {
		this.#expanded.set(expanded);
	}

	/** A native fold toggle. */
	toggle(collapsed: boolean): void {
		this.#expanded.set(!collapsed);
	}
}

/** The notes under a settled run. */
function runNotices(run: ExecRun): ExecRunTerm["notices"] {
	const completion = run.completion();
	const notices: { text: string; color: string }[] = [];
	if (completion?.truncation)
		notices.push({ text: formatTruncationMetaNotice(completion.truncation), color: "warning" });
	if (completion?.artifactError !== undefined)
		notices.push({ text: formatArtifactErrorNotice(String(completion.artifactError) as never), color: "warning" });
	if (completion?.minimized)
		notices.push({ text: `Minimized: ${formatMinimized(completion.minimized)}`, color: "dim" });
	return notices;
}

/** The transcript node of a user run. */
export function ExecRunBlock(props: { readonly run: ExecRun }): JSXNode {
	const { run } = props;
	const shell = run.kind === "bash";
	const lang = shell ? "bash" : run.language === "js" ? "javascript" : "python";
	const title = shell ? "Bash" : run.language === "js" ? "JavaScript" : "Python";
	const color = run.excluded ? "dim" : shell ? "bashMode" : "pythonMode";
	const badges: { text: string; tone?: TspTone; title?: string }[] = [{ text: "you", tone: "user" }];
	if (run.excluded) badges.push({ text: "not sent", title: "Not sent to the model", tone: "muted" });
	const facts = computed(() => {
		const status = run.status();
		const ms = run.elapsedMs();
		const running = status === "running";
		return { status, ms, running };
	});
	// Even a plain PTY row carries a replay-generated SGR reset. Strip that only
	// when the raw bytes proved eligible; otherwise keep the existing replay look.
	const plainLines = computed(() => (run.pty() ? run.lines().map(sanitizeText) : run.lines()));
	const plainText = computed(() => plainLines().join("\n"));
	const format = computed(() => {
		const hint = run.outputFormat();
		if (hint !== AUTO_JSON) return hint;
		const preview = run.expanded() ? undefined : OUTPUT_PREVIEW_LINES;
		return detectJsonRows(plainText(), preview, run.completion()?.columnTruncated);
	});
	const lines = computed(() => {
		if (!run.pty() || format()) return plainLines();
		const rows = run.lines();
		const base = currentTheme().fgSgr("muted");
		return rows.map(row => (row ? styleReplayedRow(row, base) : ""));
	});
	const output = computed(() => (run.pty() && !format() ? lines().join("\n") : plainText()));
	const images = computed(() => {
		const completion = run.completion();
		const list = completion?.images ?? [];
		const show = completion?.showImages ?? true;
		return { list, show };
	});
	const term = computed((): ExecRunTerm => ({
		look: "exec-run",
		kind: run.kind,
		color,
		...(shell ? {} : { lang }),
		styled: run.pty(),
		lines: lines(),
		images: images().list.map(image => imagePlaceholder(image)),
		imageBlobs: images().list.map(image => imageBlob(image)),
		notices: run.status() === "running" ? [] : runNotices(run),
	}));
	return (
		<tool
			role={shell ? "omp.bash" : "omp.eval"}
			name={run.kind}
			title={title}
			command={run.source}
			badges={badges}
			status={() => CARD_STATUS[facts().status]}
			age={() => (facts().running ? facts().ms : undefined)}
			took={() => (facts().running ? undefined : facts().ms)}
			exit={() => (facts().status === "error" ? run.exitCode() : undefined)}
			note={() => (facts().status === "cancelled" ? "cancelled" : undefined)}
			frame="card"
			collapsible
			collapsed={() => !run.expanded()}
			preview="children"
			term={term}
			onToggle={collapsed => run.toggle(collapsed)}
		>
			{() => {
				const state = RUN_STATE[facts().status];
				const completion = untrack(() => run.completion());
				const text = output();
				return [
					<RunBox nodeKey="run" tone={state === "failed" ? "error" : undefined}>
						<RunInput
							source={run.source}
							role={shell ? "omp.tool.bash.command" : "omp.tool.eval.input"}
							lang={lang}
							wrap={shell}
						/>
						{text.length > 0 && (
							<BashRunOutput
								output={text}
								format={format()}
								expanded={run.expanded()}
								columnCut={run.completion()?.columnTruncated}
								role={shell ? "omp.tool.bash.output" : "omp.tool.eval.output"}
								previewLines={OUTPUT_PREVIEW_LINES}
							/>
						)}
						<RunFoot
							state={state}
							exitCode={run.exitCode()}
							elapsedMs={facts().ms}
							facts={completion?.minimized ? [`Minimized ${formatMinimized(completion.minimized)}`] : undefined}
							meta={
								completion
									? { truncation: completion.truncation, artifactError: completion.artifactError as never }
									: undefined
							}
						/>
					</RunBox>,
					images().list.map((image, index) => {
						if (!images().show) return <text spans={[{ t: imagePlaceholder(image), s: "muted" }]} />;
						const bytes = Buffer.from(image.data, "base64");
						const size = imageSize(bytes);
						return (
							<image
								key={`img${index}`}
								term={inlineImageTerm()}
								blob={registerBlob(bytes, image.mimeType)}
								alt={image.mimeType}
								w={size?.w}
								h={size?.h}
							/>
						);
					}),
				];
			}}
		</tool>
	);
}
