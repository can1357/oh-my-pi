/**
 * The Spotlight experiment's tool-output shaping: base layers (outlines,
 * docs, test runs, lossless dump compaction), then the already-seen collapse, a 400-character line cap and the size
 * valve. Every relevance-driven keep/fold decision comes from the session's {@link Scorer}; without
 * scores each step falls back to a rule.
 *
 * `read`, `bash` and `eval` have steps of their own (outlines, docs, test runs keyed off the command); every other
 * tool's result goes down eval's path: dumps compacted, lines already seen collapsed, and the valve; every cut keeps
 * the headings of the lines it shows (`grep`'s `# dir/` and `## file`). Their short results pass whole, but for runs
 * of lines already seen that pay for their marker.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import { countNewlines, spillUrl } from "@oh-my-pi/pi-utils";
import { reasonShows, type SpotlightReason } from "../../tools/details/spotlight";
import { isMarkdownPath } from "../../utils/lang-from-path";
import { splitPathAndSel } from "../../tools/details/read";
import shapeIntentProbe from "../../prompts/spotlight/shape-intent-probe.md" with { type: "text" };
import shapeProbe from "../../prompts/spotlight/shape-probe.md" with { type: "text" };
import shapeRule from "../../prompts/spotlight/shape-rule.md" with { type: "text" };
import { parseSel } from "../../tools/read-selector";
import {
	type CallContext,
	type Scorer,
	type ShapedLines,
	type ShapeInput,
	type ShapeOutcome,
	type ShapeSink,
	shapesItself,
} from "../types";
import { lineIndex, matchLine } from "./align";
import { isPageBack, isTestRun, namesSource, printsFiles, runsAgent, runsProgram, SOURCE_PATH } from "./command";
import { foldBashDocs, foldReadDoc } from "./docs";
import { shapeDumpOutput, shapeDumpRead } from "./dumps";
import { AGAIN_CHARS, indentOfFirst, MARKER, norm, words } from "./lines";
import { outlineBash, outlineRead } from "./outline";
import { alignedTo, bump, headTail, noteRank, noteWhy, type Origin, type Run, scoreLines } from "./run";
import { noteCall, noteShown, type ShapeState } from "./state";
import { shapeTestRun } from "./test-runs";
import { fileSpans, runSpan, type SourcePeak, type Span, type View } from "./view";
import {
	fillSmallGaps,
	foldDividers,
	keepCommitHeaders,
	lineShape,
	uniformShape,
	COMMIT,
	DENSITY_PARTS,
	rankLines,
	peakLines,
	frameLines,
	isDiff,
	isGrid,
	keepHeadings,
	type Window,
	type Witnessed,
	witnessedRuns,
} from "./window";

/**
 * The probe Spotlight scores output lines under: each line's relevance to the agent's current call.
 * Each line is appended right after it, so trailing whitespace (an editor's final newline) is trimmed.
 */
export const SHAPE_PROBE: string = shapeProbe.trimEnd();

/**
 * The intent-grounded probe sent when the call carries a non-empty intent: places `{intent}` inside the measured
 * tail so shallow attention heads attend directly from the call's goal onto matching output lines.
 */
export const SHAPE_INTENT_PROBE: string = shapeIntentProbe.trimEnd();

/** The Spotlight probe for a call: intent-grounded when `intent` is non-empty, else {@link SHAPE_PROBE}. */
export function shapeProbeFor(intent: string): string {
	return intent.trim() ? SHAPE_INTENT_PROBE : SHAPE_PROBE;
}

/** The system prompt's Tool I/O notice on how shaped output reads (read narrowly, batch calls). */
export const SHAPE_RULE: string = shapeRule.trim();

let tokenizer: Tokenizer | undefined;

/** Tokens of `text` as a result's trace counts them (`inTokens`, `outTokens`). */
export function countTokens(text: string): number {
	tokenizer ??= new Tokenizer();
	return tokenizer.countTokens(text);
}

/** Records what a kept shaping hid and folded, so later results can tell re-asks and recoveries. */
function commit(run: Run): void {
	for (const line of run.hid) run.state.hidden.add(line);
	for (const [abs, spans] of run.folds) run.state.folded.set(abs, [...(run.state.folded.get(abs) ?? []), ...spans]);
}

/** Shortest run of already-seen lines that collapses. */
const SEEN_RUN = 4;
/**
 * In a short result (which passes whole otherwise), a run of already-seen lines collapses from this many lines, and
 * only when its text is at least {@link SEEN_MARGIN} characters longer than its marker: shorter runs save too little
 * to be worth the agent's look at a marker.
 */
const SHORT_SEEN_RUN = 3;
const SEEN_MARGIN = 80;
/**
 * A word of the call's intent names a line for a cut to choose first when it is in at most this many of the result's
 * lines: a word in more says nothing about which line the agent wants.
 */
const INTENT_LINES = 6;
/** The valve's budget: a cut result shows about this many characters. */
const WINDOW_BUDGET = 3_000;
/** A result holding at least this many lines a cut hid before is the agent asking again: shown whole. */
const REASK_LINES = 3;
/** The valve: a result over this many characters is cut to {@link WINDOW_BUDGET}. */
const VALVE_OVER = 3_900;
/** Output of the agent's own programs triggers the valve only past twice the size. */
const PROGRAM_SCALE = 2;
/**
 * Results shaped earlier, source reads, sub-agent reports, edit results, and pull request and issue threads are left
 * whole up to this size; a source read this short is not outlined either.
 */
const EXEMPT_MAX = 12_000;
/**
 * A source `read` is shown whole up to this size; a longer one is outlined (bodies the conversation names stay open),
 * and a range the agent chose is then cut against the call's intent like any long result, so the agent asks for the
 * lines it needs instead of a wide window.
 */
const READ_WHOLE = 3_000;
/** An outlined whole-file read longer than this is cut to the window like any long result. */
const OUTLINE_WHOLE = 6_000;
/**
 * A result of a tool without steps of its own this short, in characters and lines, passes whole (under every size
 * the steps act on) but for runs of lines already seen that pay for their marker ({@link SHORT_SEEN_RUN}).
 */
const SHORT_CHARS = 3_900;
const SHORT_LINES = 40;
/**
 * Fewest tokens a changed text must save against what the agent gets without it: below this, the gap markers and
 * footers a cut adds, and the reads back they invite, outweigh the saving.
 */
export const MIN_SAVED_TOKENS = 100;
/** Lines longer than this keep their first {@link LINE_KEEP} characters. */
const MAX_LINE = 400;
const LINE_KEEP = 280;
/** A numpy scalar's repr (`np.float64(103.6)`), printed as its number. */
const NP_SCALAR = /np\.(?:float|int|uint)\d*\(([-+\d.e]+|nan|inf)\)/g;
/** The verbatim-copy pointer at the end of a compaction header, dropped when the valve cuts the result again. */
const VERBATIM = /[;,]\s*verbatim(?: copy)?: \S+\]$/;
/**
 * Targets shown whole besides page-backs: text the agent or its subagents wrote (`agent://`, `local://`) and
 * instructions it must follow (`skill://`, `rule://`).
 */
const WHOLE_READ = /^(?:agent|local|skill|rule):\/\//i;
/** A `read` of one pull request or issue (`pr://7`, `issue://owner/repo/7?comments=0`), not a listing or a PR's diff. */
const THREAD_READ = /^(?:pr|issue):\/\/(?:[^?#]*\/)?(?<!diff\/)\d+(?:[?#].*)?$/i;

/**
 * Whether a result is shown whole besides page-backs and `:raw` reads: a {@link WHOLE_READ} target, or a `read` of
 * Markdown or of line ranges that all end (`file.ts:120-180`, `:5+30`, `:1-10,40-60`, `:-30`): the agent named the
 * lines it wants, and cuts of them were mostly read back. An open-ended range (`:120`, `:120-`) pages the file and is
 * shaped.
 */
function isWholeRead(input: ShapeInput): boolean {
	const target = input.path ?? "";
	if (WHOLE_READ.test(target)) return true;
	if (input.tool !== "read") return false;
	const { path: file, sel } = splitPathAndSel(target.trim());
	if (isMarkdownPath(file)) return true;
	if (input.text.length > READ_WHOLE) return false;
	try {
		const parsed = parseSel(sel);
		if (parsed.kind === "tail") return parsed.ranges?.every(r => r.endLine !== undefined) ?? true;
		return parsed.kind === "lines" && parsed.ranges.every(r => r.endLine !== undefined);
	} catch {
		// `read` rejects a malformed range before shaping; what only another reader parses (a video frame) is no range.
		return false;
	}
}

/** The text being shaped: the whole result, or the block of a read's file lines inside it. */
interface Subject {
	before: string;
	after: string;
	view: View;
}

function subjectOf(input: ShapeInput): Subject | undefined {
	const read = input.read;
	// Without a window (command output, a URL, any read not printed as its file's lines) the whole text is shaped.
	if (!read) return { before: "", after: "", view: { lines: input.text.split("\n"), spans: null } };
	if (!read.shown.length) return undefined;
	const block = read.shown.join("\n");
	const at = input.text.indexOf(block);
	if (at < 0) return undefined;
	return {
		before: input.text.slice(0, at),
		after: input.text.slice(at + block.length),
		view: { lines: [...read.shown], spans: fileSpans(read.shown.length, read.firstLine) },
	};
}

/** What the base layers made of a result. */
interface Base {
	view: View;
	steps: string[];
	/** A read of folded code, shown whole. */
	recovery: boolean;
}

async function realPath(cwd: string, file: string): Promise<string> {
	const abs = path.resolve(cwd, file);
	try {
		return await fs.realpath(abs);
	} catch {
		return abs;
	}
}

/**
 * The base layers: code reads outlined, docs folded, test runs cut to failures; anything else down the dump path.
 * `read` results go through the same steps on the file's lines.
 */
async function base(run: Run, subject: Subject): Promise<Base> {
	const { input } = run;
	if (input.read) {
		let recovery = false;
		if (SOURCE_PATH.test(input.read.path)) {
			const o = await outlineRead(run, await realPath(run.cwd, input.read.path), READ_WHOLE);
			if (o.view) return { view: o.view, steps: ["outline"], recovery: false };
			recovery = o.recovery;
		}
		const doc = await foldReadDoc(run);
		if (doc) return { view: doc, steps: ["docs"], recovery };
		const dump = await shapeDumpRead(run);
		if (dump) return { view: dump, steps: ["dump"], recovery };
		return { view: subject.view, steps: [], recovery };
	}
	const command = input.command ?? "";
	let text = input.text;
	const steps: string[] = [];
	let recovery = false;
	let peaks: SourcePeak[] | undefined;
	let scores: (number | null)[] | undefined;
	if (input.tool === "bash") {
		const code = await outlineBash(run, text);
		recovery = code.recovery;
		if (code.text !== undefined) {
			text = code.text;
			peaks = code.peaks;
			scores = code.scores;
			steps.push("outline");
		}
		const docs = await foldBashDocs(run, text, peaks);
		if (docs !== undefined) {
			text = docs;
			steps.push("docs");
		}
		if (isTestRun(command)) {
			const tests = await shapeTestRun(run, text, peaks);
			if (tests !== undefined) {
				text = tests;
				steps.push("tests");
			}
		}
		if (code.text !== text) scores = undefined;
	}
	if (!steps.length) {
		const dump = await shapeDumpOutput(run, text);
		if (dump !== undefined) {
			text = dump;
			steps.push("dump");
		}
	}
	return {
		view: steps.length ? { lines: text.split("\n"), spans: null, peaks, scores } : subject.view,
		steps,
		recovery,
	};
}

/**
 * Where the hidden runs of a view point: the file, for a read whose lines map to file lines (raw or outlined: a run
 * spans from its first hidden line's file line to its last's, folded bodies included); the run's own artifact, when
 * the view is its output line for line; else a saved copy (compacted data, unspilled output). The copy is written
 * only once the shaped text clears the savings gate ({@link shapeResult}); until then {@link PENDING_COPY} stands for
 * its URL.
 */
function cutTarget(run: Run, view: View): { url: string; spans: Span[] | null } {
	const read = run.input.read;
	if (read && view.spans) return { url: read.path, spans: view.spans };
	const copy = view.lines.join("\n");
	const own = run.input.artifact;
	if (own && copy.replace(/\n+$/, "") === run.input.text.replace(/\n+$/, "")) return { url: own, spans: null };
	run.copy = copy;
	return { url: PENDING_COPY, spans: null };
}

/** Stands in the shaped text for the saved copy's URL until the copy is written; no tool output holds it. */
const PENDING_COPY = "\u0000spotlight-copy\u0000";
/** What the savings gate counts {@link PENDING_COPY} as: a session spill's URL, the size it ships with. */
const COUNTED_COPY = spillUrl(100);

/**
 * Lines of no file (notes of earlier shaping) can't be named by file lines, so a file-addressed cut keeps them, as
 * structure.
 */
function keepUnaddressed(
	why: (SpotlightReason | undefined)[],
	spans: readonly Span[] | null,
	skip?: readonly boolean[],
): void {
	if (!spans) return;
	spans.forEach((s, i) => {
		if (!s && !skip?.[i]) why[i] = "s";
	});
}

/** File (or saved-copy) line numbers of the run [i, j) of a view. */
function runLines(spans: readonly Span[] | null, i: number, j: number): [number, number] {
	return (spans && runSpan(spans, i, j)) ?? [i + 1, j];
}

/**
 * What a hidden run of `git log` output holds of whole commits, or "" when it holds no commit line: a marker naming
 * them says no commit vanished without trace. Up to four are named by hash prefix and subject
 * (` (2 commits: 3102b08 "fix(task): …", 9b72b7e "…")`), more by hash prefix alone (at most twelve named).
 */
function commitNote(hidden: readonly string[]): string {
	const commits: { hash: string; subject?: string }[] = [];
	hidden.forEach((line, i) => {
		if (!COMMIT.test(line)) return;
		let k = i + 1;
		while (k < hidden.length && (!hidden[k].trim() || /^[A-Z][A-Za-z]*:/.test(hidden[k]))) k++;
		const subject = k < hidden.length && !COMMIT.test(hidden[k]) ? hidden[k].trim() : undefined;
		commits.push({ hash: line.slice(7, 14), subject });
	});
	if (!commits.length) return "";
	const named =
		commits.length <= 4
			? commits.map(c =>
					c.subject ? `${c.hash} "${c.subject.length > 50 ? `${c.subject.slice(0, 50)}…` : c.subject}"` : c.hash,
				)
			: commits.map(c => c.hash);
	const listed = named.length > 12 ? `${named.slice(0, 12).join(", ")}, …` : named.join(", ");
	return ` (${commits.length === 1 ? "1 commit" : `${commits.length} commits`}: ${listed})`;
}

/** A collapsed run of already-seen lines and the read that brings them back, so the agent never reruns the call. */
const seenMarker = (count: number, url: string, [a, z]: [number, number], note = "") =>
	`… [${count} ${count === 1 ? "line" : "lines"} as shown before${note}: read ${url}:${a}-${z}]`;

/**
 * The last line of a result whose gaps (`… [A-B]`) or capped lines number lines of a saved copy: the copy's URL. The
 * shape rule in the system prompt says what the numbers mean, so the footer carries only the URL.
 */
const cutFooter = (url: string) => `[cut: ${url}]`;

/**
 * Lines the call's intent names, which a cut chooses first: those holding a word of the intent that few lines hold
 * (the agent asked for that line now, beside this result) and, for a word too common to name one, its first and last
 * lines. A seen-collapse still hides them: the agent has them in its context already, and re-showing seen lines an
 * intent named cost more than the reads it spared.
 */
function intentLines(run: Run, lines: readonly string[]): boolean[] {
	const named = Array.from<boolean>({ length: lines.length }).fill(false);
	const asked = words(run.ctx.intent);
	if (!asked.size) return named;
	const hits = new Map<string, number[]>();
	lines.forEach((line, i) => {
		if (MARKER.test(line)) return;
		for (const w of words(line)) {
			if (!asked.has(w)) continue;
			const at = hits.get(w);
			if (at) at.push(i);
			else hits.set(w, [i]);
		}
	});
	for (const at of hits.values()) {
		if (at.length > INTENT_LINES) {
			// Too common to name one line, but newest-first and newest-last output put the latest at an end.
			named[at[0]] = true;
			named[at[at.length - 1]] = true;
			continue;
		}
		for (const i of at) named[i] = true;
	}
	return named;
}

/**
 * Lines no seen-collapse hides: for command output, its last line, which says how the run ended. An output matching
 * an earlier one but cut short otherwise collapses whole and reads as the earlier run.
 */
function seenKeeps(run: Run, lines: readonly string[]): boolean[] {
	const keep = Array.from<boolean>({ length: lines.length }).fill(false);
	if (run.input.read) return keep;
	for (let i = lines.length - 1; i >= 0; i--) {
		if (!lines[i].trim() || MARKER.test(lines[i])) continue;
		keep[i] = true;
		break;
	}
	return keep;
}

/**
 * Runs of already-seen lines that shaping may collapse ({@link witnessedRuns}). An `edit` result's rows the call itself
 * wrote are in the agent's context as its own arguments: they collapse to a marker that keeps their new line numbers.
 */
function seenRuns(run: Run, lines: readonly string[], minRun: number, keep: readonly boolean[]): Witnessed {
	return witnessedRuns(lines, run.state.seen, minRun, keep);
}

/** `seen.mask` without the runs whose text (newlines included) is shorter than their marker plus {@link SEEN_MARGIN}. */
function payingRuns(lines: readonly string[], seen: Witnessed): boolean[] {
	const out = [...seen.mask];
	for (let i = 0; i < lines.length;) {
		if (!out[i]) {
			i++;
			continue;
		}
		let j = i + 1;
		let chars = lines[i].length + 1;
		while (j < lines.length && out[j] && !seen.starts[j]) chars += lines[j++].length + 1;
		if (chars < seenMarker(j - i, COUNTED_COPY, [i + 1, j]).length + 1 + SEEN_MARGIN) out.fill(false, i, j);
		i = j;
	}
	return out;
}

/**
 * A short result's view with every run of ≥ 3 already-seen lines that pays for its marker ({@link payingRuns})
 * collapsed to one marker naming the read that brings the lines back.
 */
async function collapseSeen(run: Run, view: View, steps: string[]): Promise<View> {
	const keep = seenKeeps(run, view.lines);
	const seen = seenRuns(run, view.lines, SHORT_SEEN_RUN, keep);
	if (!seen.mask.includes(true)) return view;
	const mask = payingRuns(view.lines, seen);
	if (!mask.includes(true)) return view;
	noteWhy(
		run,
		viewOrigin(run, view) ?? alignedTo(run, view.lines),
		mask.map(m => (m ? "r" : undefined)),
	);
	const target = cutTarget(run, view);
	const lines: string[] = [];
	const spans: Span[] = [];
	let omitted = 0;
	for (let i = 0; i < view.lines.length;) {
		if (!mask[i]) {
			lines.push(view.lines[i]);
			spans.push(view.spans?.[i] ?? null);
			i++;
			continue;
		}
		let j = i + 1;
		while (j < view.lines.length && mask[j] && !seen.starts[j]) j++;
		lines.push(
			`${run.input.read ? indentOfFirst(view.lines.slice(i, j)) : ""}${seenMarker(j - i, target.url, runLines(target.spans, i, j), commitNote(view.lines.slice(i, j)))}`,
		);
		spans.push(view.spans && runSpan(view.spans, i, j));
		omitted += j - i;
		i = j;
	}
	bump(run, "seenLines", omitted);
	steps.push("seen");
	return { lines, spans: view.spans && spans };
}

/**
 * Where a view's lines are in the run's base: a read's file lines by their spans (a line standing for one file
 * line is that window line), else the base lines they equal.
 */
function viewOrigin(run: Run, view: View): Origin | undefined {
	const read = run.input.read;
	const spans = view.spans;
	if (!read || !spans) return undefined;
	return i => {
		const s = spans[i];
		return s && s[0] === s[1] ? s[0] - read.firstLine : null;
	};
}

/**
 * The base layers, then the valve: already-seen runs collapse except in edit results ({@link seenRuns}); lines over
 * 400 characters keep 280, and a result over 3.9k (the agent's own program output past 7.8k) is cut to ~3k, except
 * outlines, source reads, sub-agent reports (`task`, `wait`, `omp -p`), edit results and `pr://` / `issue://` threads
 * up to 12k, and pictures. Output repeating one line shape is cut to the lines that differ, its ends, and a line naming
 * the shape.
 * Re-asks (results up to 12k bringing back lines a cut hid) and reads of folded code come back whole.
 */
async function shapeSubject(
	run: Run,
	subject: Subject,
	previewChars: number,
): Promise<{ view: View; steps: string[] }> {
	const { input, state } = run;
	const command = input.command ?? "";
	const b = await base(run, subject);
	const steps = [...b.steps];
	const lines = input.tool === "read" ? [...b.view.lines] : b.view.lines.map(l => l.replace(NP_SCALAR, "$1"));
	const spans = b.view.spans;
	const unwrapped = lines.some((l, i) => l !== b.view.lines[i]);

	// A rerun of a long command brings back the lines its last cut hid too; only a narrow result is the agent asking.
	let again = b.recovery;
	if (!again && state.hidden.size && lines.reduce((chars, l) => chars + l.length + 1, 0) <= EXEMPT_MAX) {
		const distinct = new Set(lines.map(norm).filter(l => l.length >= AGAIN_CHARS));
		let n = 0;
		for (const l of distinct) if (state.hidden.has(l)) n++;
		again = n >= REASK_LINES && n >= distinct.size * 0.2;
	}
	if (again) bump(run, "reasks");

	const keep = seenKeeps(run, lines);
	const { mask: witnessed, starts } = seenRuns(run, lines, again ? Math.min(SEEN_RUN, 2) : SEEN_RUN, keep);
	const width = lines.map(l => (!again && l.length > MAX_LINE ? LINE_KEEP + 36 : l.length));
	let shown = 0;
	lines.forEach((_, i) => {
		if (!witnessed[i]) shown += width[i] + 1;
	});
	const folded = b.steps.some(s => s === "outline" || s === "docs" || s === "tests");
	const scale = input.tool === "bash" && isTestRun(command) ? 2 : 1;
	const program = input.tool === "eval" || (input.tool === "bash" && runsProgram(command));
	const sourceRead = input.read
		? SOURCE_PATH.test(input.read.path)
		: input.tool === "bash" && printsFiles(command) && namesSource(command) && !program;
	// A sub-agent's report is read in full: cut, it came back as a read of the cut's copy (8 of 9), costing more than
	// the cut saved. An edit's result came back 5 of 13 times for ~600 tokens saved: even, so it stays whole too. A
	// pull request or issue under 12k came back 76 of 146 times, for ~1.2k tokens saved per read back. An eval cell
	// that read the session archive printed session text to read: cut, 49 of 121 under 12k came back, for ~2.5k
	// tokens read back each and 24 turns that did nothing else.
	const report =
		(input.tool === "eval" && input.archive === true) ||
		input.tool === "task" ||
		input.tool === "wait" ||
		input.tool === "edit" ||
		input.tool === "write" ||
		input.tool === "ast_edit" ||
		(input.tool === "bash" && runsAgent(command)) ||
		(input.tool === "read" && THREAD_READ.test((input.path ?? "").trim()));
	// A diff is reviewed whole: each cut one a review needed its hidden lines (4 of 4). Searches and filtered commands
	// get no such pass: cut, 2% of `grep` results and 11% of filtered commands were read back, costing a fraction of
	// what showing them whole up to 12k added.
	const diff = isDiff(input.read?.lines ?? lines);
	// Lines the agent picked (a range it read, source it printed through the shell) are whole only up to a read's size.
	const exemptMax =
		input.read?.selected || (sourceRead && !input.read)
			? READ_WHOLE
			: input.read && folded
				? OUTLINE_WHOLE
				: EXEMPT_MAX;
	const exempt = ((folded || sourceRead || report || diff) && shown <= exemptMax) || isGrid(lines);
	const cut = !again && !exempt && shown > VALVE_OVER * scale * (program ? PROGRAM_SCALE : 1);
	// Scalars unwrapped above no longer equal their base lines; the view's own lines still do.
	const origin = viewOrigin(run, b.view) ?? alignedTo(run, b.view.lines);
	// Why the valve shows or hides each line; undefined: shown, as the base layers decided.
	let why: (SpotlightReason | undefined)[] = witnessed.map(w => (w ? "r" : undefined));
	let frame: { chosen: Window; density: number[] } | undefined;
	let uniform: { shapes: string[]; differs: boolean[]; edges: boolean[] } | undefined;
	if (cut) {
		const source = b.view.peaks?.filter(p => !witnessed[p.line]);
		const spot = b.view.scores ?? (await scoreLines(run, lines, origin));
		const { density, order } = rankLines(lines, spot ?? headTail(lines.length));
		uniform = input.read || source?.length ? undefined : uniformShape(lines, witnessed);
		// The lines the call asks for: those its intent names and command output's last line.
		const asked = intentLines(run, lines).map((named, i) => named || keep[i]);
		const forced = lines.map(
			(l, i) =>
				(MARKER.test(l) && l.length < 200) ||
				asked[i] ||
				uniform?.differs[i] === true ||
				uniform?.edges[i] === true,
		);
		// Chosen first: lines the intent names and the bodies the outline opened because the conversation names them
		// (what the agent asked for) and, in uniform output, the lines that differ (the news); then earlier shaping's
		// markers, cheap and saying what is where. A long outline holds dozens of fold markers: at one rank with them,
		// the asked-for lines lost to the markers above them.
		const namedBody = (i: number) => {
			const at = origin(i);
			return at !== null && run.why[at] === "n";
		};
		// Within a tier Spotlight's rank decides, so position alone never picks among equals.
		const scores = density.map((s, i) =>
			asked[i] || uniform?.differs[i] ? 30 + s : namedBody(i) ? 20 + s : forced[i] ? 10 + s : s,
		);
		// A body the conversation names is what the agent came for: the window grows to hold it, up to the size a
		// source read is shown whole at.
		let bodies = 0;
		lines.forEach((_, i) => {
			if (namedBody(i)) bodies += width[i] + 1;
		});
		const budget = Math.min(Math.max(EXEMPT_MAX, WINDOW_BUDGET * scale), WINDOW_BUDGET * scale + bodies);
		const peaks =
			spot && !uniform && (!b.view.scores || !source?.length) ? peakLines(lines, witnessed, spot, order) : undefined;
		const chosen = frameLines(width, lines, witnessed, scores, {
			budget,
			// Neighbours of a line that differs in uniform output are routine lines themselves.
			ctx: uniform ? 0 : 1,
			head: 3,
			tail: 4,
			source: !uniform ? source : undefined,
			passages: peaks?.length
				? {
						peaks,
						named: i => asked[i] || namedBody(i),
						previewChars: folded ? undefined : previewChars,
					}
				: undefined,
			// In uniform output only the lines that say something new are picked; the rest are routine samples.
			...(uniform ? { pick: forced } : {}),
		});
		frame = { chosen, density };
		why = chosen.why;
		if (!shapesItself(input.tool) || (input.tool === "read" && !input.read)) keepHeadings(lines, why);
		if (!input.read) keepCommitHeaders(lines, why);
		fillSmallGaps(width, why);
		// A filled gap can show a commit's lines whose header is still hidden.
		if (!input.read) keepCommitHeaders(lines, why);
		if (spot && !uniform && !folded) foldDividers(chosen, lines);
	}
	const show = (i: number) => {
		const reason = why[i];
		return reason === undefined || reasonShows(reason);
	};
	const capped = !again && lines.some((l, i) => show(i) && l.length > MAX_LINE);
	if (!cut && !capped && !witnessed.includes(true)) {
		return { view: unwrapped ? { lines, spans } : b.view, steps };
	}

	if (cut && lines[0]?.startsWith("[display only:")) lines[0] = lines[0].replace(VERBATIM, "]");
	// Every line hidden past here gets an address, seen ones included: a marker the agent cannot follow costs a rerun.
	const target = cutTarget(run, { lines, spans });
	keepUnaddressed(why, target.spans, witnessed);
	noteWhy(run, origin, why);
	if (frame) {
		noteRank(run, origin, {
			parts: DENSITY_PARTS,
			max: 1,
			values: [frame.density],
			why,
			floor: 1,
			budget: frame.chosen.budget,
			used: frame.chosen.used,
			last: frame.chosen.last,
		});
	}
	const out: string[] = [];
	const outSpans: Span[] = [];
	let hidden = 0;
	let omitted = 0;
	let bare = 0;
	let shortened = 0;
	// Rows of a compacted view begin with values (`317|item317|…`): a bare `… [A-B]` beside them reads as data.
	const addressGaps = b.steps.includes("dump");
	for (let i = 0; i < lines.length;) {
		if (show(i)) {
			const l = lines[i];
			if (!again && l.length > MAX_LINE) {
				const at = target.spans?.[i]?.[0] ?? i + 1;
				out.push(
					`${l.slice(0, LINE_KEEP)} …[+${(l.length - LINE_KEEP).toLocaleString("en-US")} chars: line ${at}]`,
				);
				shortened++;
			} else out.push(l);
			outSpans.push(spans?.[i] ?? null);
			i++;
			continue;
		}
		let j = i + 1;
		// Back to back seen runs are two passages of the context: one marker would read as one.
		while (j < lines.length && !show(j) && !(starts[j] && witnessed[j - 1])) j++;
		// A run the window hid holds a line not seen before, short ones included: it is a gap, not "as shown before".
		let fresh = false;
		for (let k = i; k < j; k++) {
			if (witnessed[k]) continue;
			fresh = true;
			if (norm(lines[k]).length >= AGAIN_CHARS) run.hid.add(norm(lines[k]));
		}
		const [a, z] = runLines(target.spans, i, j);
		// A read's markers sit at the code's depth; in command output an indented marker reads as part of the text.
		const indent = input.read ? indentOfFirst(lines.slice(i, j)) : "";
		if (fresh) {
			if (addressGaps) out.push(`${indent}… [${j - i} lines: read ${target.url}:${a}-${z}]`);
			else {
				out.push(`${indent}… [${a}-${z}]${commitNote(lines.slice(i, j))}`);
				bare++;
			}
			hidden += j - i;
		} else {
			out.push(`${indent}${seenMarker(j - i, target.url, [a, z], commitNote(lines.slice(i, j)))}`);
			omitted += j - i;
		}
		outSpans.push(spans && runSpan(spans, i, j));
		i = j;
	}
	if (uniform) {
		const hiddenOf = new Map(uniform.shapes.map(s => [s, 0]));
		const differAt: number[] = [];
		let differHidden = 0;
		for (let i = 0; i < lines.length; i++) {
			if (uniform.differs[i]) differAt.push(i);
			if (show(i) || witnessed[i] || !lines[i].trim() || MARKER.test(lines[i])) continue;
			const shape = lineShape(lines[i]);
			const n = hiddenOf.get(shape);
			if (n !== undefined) hiddenOf.set(shape, n + 1);
			else if (uniform.differs[i]) differHidden++;
		}
		const differ = differAt.length;
		const listed = [...hiddenOf]
			.filter(([, n]) => n > 0)
			.map(([s, n]) => `${n.toLocaleString("en-US")} match "${s.length > 200 ? `${s.slice(0, 200)}…` : s}"`);
		if (listed.length) {
			// Lines that differ are named by number when few, else counted by their own shapes when those are few.
			const kinds = new Map<string, number>();
			for (const i of differAt) kinds.set(lineShape(lines[i]), (kinds.get(lineShape(lines[i])) ?? 0) + 1);
			const which =
				differ <= 3
					? ` (${differ === 1 ? "line" : "lines"} ${differAt.map(i => runLines(target.spans, i, i + 1)[0]).join(", ")})`
					: kinds.size <= 3
						? ` (${[...kinds].map(([s, n]) => `${n.toLocaleString("en-US")} like "${s.length > 80 ? `${s.slice(0, 80)}…` : s}"`).join(", ")})`
						: "";
			const differs = !differ
				? "none differ"
				: `${differ.toLocaleString("en-US")} ${differ === 1 ? "line differs" : "lines differ"}${which}, ${differHidden ? `${differHidden.toLocaleString("en-US")} of them hidden` : differ === 1 ? "shown" : "all shown"}`;
			out.push(`[uniform: hidden lines: ${listed.join(", ")} (N: any number); ${differs}]`);
			outSpans.push(null);
		}
	}
	// A read's numbers are its file's own lines, which the shape rule says: only a saved copy needs naming.
	if ((bare || shortened) && !target.spans) {
		out.push(cutFooter(target.url));
		outSpans.push(null);
	}
	if (cut) {
		bump(run, "windowed");
		bump(run, "windowHiddenLines", hidden);
		steps.push("window");
	}
	if (omitted) {
		bump(run, "seenLines", omitted);
		steps.push("seen");
	}
	if (shortened) {
		bump(run, "cappedLines", shortened);
		steps.push("lines");
	}
	return { view: { lines: out, spans: spans && outSpans }, steps };
}

/**
 * Shapes one tool result and records what the agent was shown in `state`: {@link noteCall}, {@link shapeBlock}, and
 * the block settled at once.
 */
export async function shapeResult(
	input: ShapeInput,
	ctx: CallContext,
	scorer: Scorer,
	state: ShapeState,
	sink: ShapeSink,
	signal?: AbortSignal,
	holdout = false,
	plain?: { text: string; tokens: number; widthCut?: boolean },
): Promise<ShapeOutcome> {
	noteCall(state, ctx, input.tool, input.command ?? "", input.toolCallId);
	const block = await shapeBlock(input, ctx, scorer, state, sink, signal, holdout, plain);
	block.settle();
	return block.outcome;
}

/** One block of a call's text shaped: its outcome, and the step that records it in the session. */
export interface ShapedBlock {
	outcome: ShapeOutcome;
	/**
	 * Records what the block hid and folded (when its cut is applied) and what the agent was shown. A call's blocks are
	 * settled once all are shaped, so no block of a call is collapsed as seen against another of the same call.
	 */
	settle(): void;
}

/**
 * Shapes one block of a call's text (the call's whole result, or one part of a `;`/`,` path `read`); the caller has
 * noted the call ({@link noteCall}) and settles the block. A changed text reports what became of its subject's lines:
 * scores, kept lines, the reasons its steps recorded and the ranking of the last cut by rank. Never throws for a
 * scorer that cannot answer.
 *
 * A changed text saving fewer than {@link MIN_SAVED_TOKENS} tokens against the input is dropped (`stats.reverted`).
 * `plain` is the unshaped text for the block (default: the input), which can be far less than the full output shaping
 * reads. A changed text saving fewer than {@link MIN_SAVED_TOKENS} tokens against it is capped: the outcome keeps the
 * would-be text, adds the `plain-cap` step and sets `capped`. A `plain` whose lines the sink cut to its column cap
 * (`widthCut`) lost text only a read of the saved output brings back, so a cut up to {@link VALVE_OVER} characters is
 * applied even when longer than it. With `holdout`, a changed text is the cut shaping would make. Either way, and for
 * a text shaping keeps, the agent is shown `plain`'s text: settling records that, not what the cut hid.
 */
export async function shapeBlock(
	input: ShapeInput,
	ctx: CallContext,
	scorer: Scorer,
	state: ShapeState,
	sink: ShapeSink,
	signal?: AbortSignal,
	holdout = false,
	plain?: { text: string; tokens: number; widthCut?: boolean },
): Promise<ShapedBlock> {
	const stats: Record<string, number> = { charsIn: input.text.length };
	const inTokens = countTokens(input.text);
	// Another tool's command is its arguments as JSON, which may name an artifact in passing: its `path` decides.
	const target = shapesItself(input.tool) ? (input.command ?? input.path) : input.path;
	const pageBack = isPageBack(target ?? "");
	const rawRead = !pageBack && input.raw === true;
	const wholeRead = !pageBack && !rawRead && isWholeRead(input);
	const short =
		!pageBack &&
		!shapesItself(input.tool) &&
		input.text.length <= SHORT_CHARS &&
		countNewlines(input.text) < SHORT_LINES;
	const subject = pageBack || rawRead || wholeRead ? undefined : subjectOf(input);
	const own = subject ? (input.read?.lines ?? subject.view.lines) : [];
	const run: Run = {
		input,
		ctx,
		scorer,
		state,
		sink,
		signal,
		cwd: input.cwd ?? process.cwd(),
		stats,
		base: own,
		heat: Array.from<number | null>({ length: own.length }).fill(null),
		why: Array.from<SpotlightReason | undefined>({ length: own.length }),
		hid: new Set(),
		folds: new Map(),
	};
	let text = input.text;
	let steps: string[] = [];
	if (pageBack) bump(run, "pageBacks");
	else if (rawRead) bump(run, "rawReads");
	else if (wholeRead) bump(run, "wholeReads");
	else if (short) {
		bump(run, "short");
		if (subject) {
			const view = await collapseSeen(run, subject.view, steps);
			if (steps.length) text = view.lines.join("\n");
		}
	} else if (subject) {
		const shaped = await shapeSubject(
			run,
			subject,
			Math.min(input.text.length, plain?.text.length ?? input.text.length),
		);
		steps = shaped.steps;
		if (steps.length) text = subject.before + shaped.view.lines.join("\n") + subject.after;
	} else if (input.read) bump(run, "unlocated");
	// A changed command output leads with how the command ended: a cut can hide the lines that say so.
	if (text !== input.text && input.exitCode !== undefined && !input.read) {
		text = `[exit code ${input.exitCode}]\n${text}`;
	}
	let outTokens = text === input.text ? inTokens : countTokens(text.replaceAll(PENDING_COPY, COUNTED_COPY));
	let capped = false;
	if (inTokens - outTokens >= MIN_SAVED_TOKENS) {
		capped =
			plain !== undefined &&
			plain.tokens - outTokens < MIN_SAVED_TOKENS &&
			!(plain.widthCut && text.length <= VALVE_OVER);
		if (capped) {
			bump(run, "plainCapped");
			steps.push("plain-cap");
		}
	} else if (text !== input.text) {
		// Shaping that saves too few tokens is dropped: the agent sees the result whole, so nothing was cut or folded.
		bump(run, "reverted");
		text = input.text;
		steps = [];
		outTokens = inTokens;
	}
	// A kept text names its saved copy: written now, so a reverted or capped result leaves no artifact behind.
	let textUrl = input.artifact;
	if (run.copy !== undefined && text !== input.text && !capped) {
		const url = await sink.save(run.copy, input.tool);
		text = text.replaceAll(PENDING_COPY, url);
		outTokens = countTokens(text);
		if (run.copy === input.text) textUrl ??= url;
	}
	const applied = text !== input.text && !holdout && !capped;
	stats.charsOut = text.length;
	const outcome: ShapeOutcome = { text, steps: steps.length ? steps : ["none"], stats, inTokens, outTokens };
	if (capped) outcome.capped = true;
	else if (subject && text !== input.text) {
		outcome.lines = traceLines(run, text);
		if (textUrl) outcome.textUrl = textUrl;
	}
	return {
		outcome,
		settle: () => {
			// What the cut hid and folded joins the session only now: a failed save above threw before the state changed.
			if (applied) commit(run);
			noteShown(state, applied ? text : (plain?.text ?? input.text), input.toolCallId);
		},
	};
}

/**
 * The trace of a block shown as `shown` though shaping did not cut it (kept whole, capped, or shown plain beside cut
 * blocks of the same call): its base lines (a read's window, else its text) with no scores, matched to `shown`.
 */
export function traceUnchanged(input: ShapeInput, shown: string): ShapedLines {
	const base = input.read?.lines ?? input.text.split("\n");
	return traceLines(
		{
			input,
			base,
			heat: Array.from<number | null>({ length: base.length }).fill(null),
			why: Array.from<SpotlightReason | undefined>({ length: base.length }),
		},
		shown,
	);
}

/** A gap marker: a line of shaping standing for a hidden run (`… [lines A-B]`, `… [N lines: …]`, `… [A-B]`). */
const GAP = /^\s*… \[/;

/**
 * The run a gap marker names: how many lines it hides and, when it names them by number (`… [lines A-B]`, `… [A-B]`,
 * `… [N lines: read T:A-B]`), the first and last and where they are numbered (`T`; none for a bare range).
 */
function gapRun(marker: string): { count: number; range?: [number, number]; target?: string } | undefined {
	const bare = /^\s*… \[(?:lines )?(\d+)-(\d+)\](?: \(\d+ commits?: [^)]*\))?$/.exec(marker);
	if (bare) return { count: Number(bare[2]) - Number(bare[1]) + 1, range: [Number(bare[1]), Number(bare[2])] };
	const count = /^\s*… \[(\d+) (?:lines?|rows)\b/.exec(marker);
	if (!count) return undefined;
	const named = /read (\S+):(\d+)-(\d+)\]$/.exec(marker);
	if (!named) return { count: Number(count[1]) };
	const range: [number, number] = [Number(named[2]), Number(named[3])];
	return { count: range[1] - range[0] + 1, range, target: named[1] };
}

/**
 * What the shaped `text` shows of the run's base lines (a read's matched as printed, prefixes and all): which it shows
 * verbatim, why (the steps' records where they agree with that, else `-`), and what each line of `text` stands for:
 * a base line, the hidden run a gap marker stands for, or nothing.
 *
 * Lines are matched in order. A marker naming its run is authoritative: the run it names (a read's file lines, else
 * as many lines as it counts from where matching stands) is hidden and matching resumes after it, as long as the
 * next shaped line is the line after the run (or another marker, or no base line), so no shown line is matched to a
 * line inside it. A marker that names nothing fitting stands for the lines between the matches around it.
 */
function traceLines(run: Pick<Run, "input" | "base" | "heat" | "why" | "rank">, text: string): ShapedLines {
	const read = run.input.read;
	const lines = read?.shown ?? run.base;
	const index = lineIndex(lines);
	const shown = text.split("\n");
	const map = Array.from<number | [number, number] | null>({ length: shown.length }).fill(null);
	let cursor = 0;
	shown.forEach((line, k) => {
		if (!GAP.test(line)) {
			const at = matchLine(lines, index, line, cursor);
			if (at < 0) return;
			map[k] = at + 1;
			cursor = at + 1;
			return;
		}
		const gap = gapRun(line);
		if (!gap || gap.count < 1) return;
		const starts = [cursor];
		if (read && gap.range && (gap.target === undefined || gap.target === read.path)) {
			starts.unshift(gap.range[0] - read.firstLine);
		}
		const next = shown[k + 1];
		for (const start of starts) {
			const end = start + gap.count - 1;
			if (start < cursor || end >= lines.length) continue;
			const fits =
				next === undefined ||
				GAP.test(next) ||
				matchLine(lines, index, next, end + 1) === end + 1 ||
				matchLine(lines, index, next, 0) < 0;
			if (!fits) continue;
			map[k] = [start + 1, end + 1];
			cursor = end + 1;
			return;
		}
	});
	for (let i = 0; i < shown.length;) {
		if (map[i] !== null) {
			i++;
			continue;
		}
		let j = i;
		while (j < shown.length && map[j] === null) j++;
		// The lines between the entries resolved around [i, j), 1-based; several markers split them in order, each
		// taking the lines it names and the last the rest.
		const prev = map[i - 1] ?? 0;
		const following = j < shown.length ? (map[j] as number | [number, number]) : undefined;
		let from = (typeof prev === "number" ? prev : prev[1]) + 1;
		const to =
			following === undefined ? lines.length : (typeof following === "number" ? following : following[0]) - 1;
		const markers: number[] = [];
		for (let k = i; k < j; k++) if (GAP.test(shown[k])) markers.push(k);
		markers.forEach((k, m) => {
			const after = markers.length - 1 - m;
			const room = to - from + 1 - after;
			if (room < 1) return;
			const take = after ? Math.min(room, Math.max(1, gapRun(shown[k])?.count ?? 1)) : room;
			map[k] = [from, from + take - 1];
			from += take;
		});
		i = j;
	}
	const kept = Array.from<boolean>({ length: run.base.length }).fill(false);
	for (const entry of map) if (typeof entry === "number") kept[entry - 1] = true;
	const why = kept.map((k, i): SpotlightReason => {
		const reason = run.why[i];
		return reason !== undefined && reasonShows(reason) === k ? reason : "-";
	});
	return { scores: run.heat, kept, why, map, ...(run.rank ? { rank: run.rank } : {}) };
}
