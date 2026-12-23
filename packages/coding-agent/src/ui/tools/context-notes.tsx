/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Context notes: one compact `Context notes` head naming the operation (read,
 * save, clear) and its outcome. The notebook text, whether read back or being
 * saved, never shows at rest: it is the body behind the card's toggle (native
 * fold, ctrl+o), disclosed once and in full. Neither the raw args nor the
 * journal entry id reach the transcript, and a failure shows its reason
 * without the argument dump a validation error appends.
 *
 * Terminal look: `context_notes` (`src/ui/styles/tools/context-notes.ts`).
 */
import { replaceTabs, truncate } from "@oh-my-pi/pi-tui/text/width";
import { formatBytes, sanitizeText } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { ToolActivity, ToolPresenter, ToolResult, ToolView, ToolViewState } from "./contract";
import { defaultPresenter, resultText } from "./default";
import { registerToolPresenter } from "./registry";

/** Context notes args: no `text` (or `null`) reads, `""` clears, anything else saves. */
export interface ContextNotesArgs {
	readonly text?: unknown;
}

/** Result details of `context_notes`. */
export interface ContextNotesDetails {
	readonly text?: unknown;
	readonly bytes?: unknown;
}

/** Terminal facts of the `context_notes` look. */
export type ContextNotesTerm = {
	readonly look: "context_notes";
	/** Shadows the tool block's raw args: the look never lists them. */
	readonly args: undefined;
	/** The head's dim fact (`save`, `saved · 1.2 KB`, `no notes`). */
	readonly outcome: string;
	/** The notebook text, shown only when expanded. */
	readonly note?: string;
	readonly error?: string;
};

type Op = "read" | "save" | "clear";

const TITLE = "Context notes";

/** The operation the call asks for. */
function opOf(args: unknown, state: ToolViewState): Op {
	const text = args !== null && typeof args === "object" ? (args as ContextNotesArgs).text : undefined;
	// Validation drops an optional `null`, so the tool reads.
	if (text === undefined || text === null) return "read";
	// A streaming `text` starts empty: only final args (or a result) make it a clear.
	return text === "" && (state.argsComplete || !state.isPartial) ? "clear" : "save";
}

/** Untrusted text as a span carries it: escapes and controls dropped, tabs expanded, line breaks kept. */
function displayText(text: string): string {
	return replaceTabs(sanitizeText(text));
}

/** The one-row head: the title and a dim outcome. */
function label(outcome: string): TspSpan[] {
	return [{ s: "toolTitle strong", t: TITLE }, { t: " " }, { s: "muted", t: outcome }];
}

function notesView(outcome: string, note: string | undefined): ToolView {
	const shown = note ? displayText(note) : undefined;
	return {
		label: label(outcome),
		// The plain step line native clients show: the operation, never the notebook.
		intent: `${TITLE} ${outcome}`,
		...(shown
			? {
					// Nothing at rest; the toggle discloses the whole notebook.
					preview: { lines: 0 },
					body: <text spans={[{ t: shown }]} wrap="word" />,
				}
			: {}),
		term: {
			look: "context_notes",
			args: undefined,
			outcome,
			...(shown ? { note: shown } : {}),
		} satisfies ContextNotesTerm,
	};
}

/** Where a validation error starts repeating the call's arguments (`Parse Error:` can quote them too). */
const ARGUMENT_DUMP = /\n(?:Parse Error:|Raw JSON:|\nReceived arguments:)/;

/**
 * A failure's reason as the transcript may show it. A validation error keeps its header, issue paths and
 * expected parameters; the argument dump, a value an issue quotes (`(was …)`) and any line continuing it are
 * dropped, since they can hold the attempted note.
 */
export function contextNotesDiagnostic(message: string): string {
	const cut = message.search(ARGUMENT_DUMP);
	let reason = cut === -1 ? message : message.slice(0, cut);
	if (reason.startsWith("Validation failed for tool ")) {
		const [header = "", ...rest] = reason.split("\n");
		const issues = rest.flatMap(line => {
			if (line.startsWith("Expected parameters:")) return [line];
			if (!/^\s+- /.test(line)) return [];
			const was = line.indexOf(" (was ");
			return [was === -1 ? line : line.slice(0, was)];
		});
		reason = [header, ...issues].join("\n");
	}
	return displayText(reason).trim();
}

/** Cells the step line keeps of a failure's reason. */
const INTENT_REASON_WIDTH = 80;

function errorView(op: Op, result: ToolResult): ToolView {
	const outcome = `${op} failed`;
	const diagnostic = contextNotesDiagnostic(resultText(result));
	const message = diagnostic || `${TITLE} ${op} failed`;
	// The step line stays visible however a client folds the card: it carries the reason's last line
	// (a validation error's issue), already free of the argument dump and controls.
	const reason = diagnostic
		.slice(diagnostic.lastIndexOf("\n") + 1)
		.replace(/^\s*- /, "")
		.trim();
	return {
		label: label(outcome),
		intent: reason ? `${TITLE} ${outcome}: ${truncate(reason, INTENT_REASON_WIDTH)}` : `${TITLE} ${outcome}`,
		tone: "error",
		// The reason stays visible at rest; it never carries the note.
		open: true,
		body: <text role="omp.tool.error" spans={[{ s: "error", t: message }]} wrap="word" />,
		term: { look: "context_notes", args: undefined, outcome, error: message } satisfies ContextNotesTerm,
	};
}

/** What a read returned: the notebook, or that it is empty. */
function readView(note: string): ToolView {
	if (!note) return notesView("no notes", undefined);
	const lines = note.split("\n").length;
	return notesView(`read · ${lines} ${lines === 1 ? "line" : "lines"}`, note);
}

/** The note text a save call carries. */
function savedText(args: unknown): string | undefined {
	const text = args !== null && typeof args === "object" ? (args as ContextNotesArgs).text : undefined;
	return typeof text === "string" ? text : undefined;
}

export const contextNotesPresenter: ToolPresenter<ContextNotesArgs, ContextNotesDetails> = {
	inline: true,
	merge: true,
	call(args, state) {
		const op = opOf(args, state);
		return notesView(state.cancelled ? `${op} interrupted` : op, op === "save" ? savedText(args) : undefined);
	},
	result(result, state, args) {
		if (result.isError) return errorView(opOf(args, state), result);
		const details = result.details !== null && typeof result.details === "object" ? result.details : undefined;
		const stored = typeof details?.text === "string" ? details.text : undefined;
		if (stored === undefined) {
			// Replays without details fall back to the result text, which is the notebook itself.
			if (!details && opOf(args, state) === "read") return readView(resultText(result));
			// The built-in records the text it read or wrote. Without it a same-named extension tool answered, and
			// a replay cannot ask the session that ran it: show that answer, the submitted text undisclosed.
			const view = defaultPresenter.result?.(result, state, undefined);
			return view && { ...view, term: { look: "default", args: undefined } };
		}
		// A result says what ran (only a write reports `bytes`), whatever the replayed args claim.
		if (typeof details?.bytes !== "number") return readView(stored);
		return stored === ""
			? notesView("cleared", undefined)
			: notesView(`saved · ${formatBytes(details.bytes)}`, stored);
	},
	activity(args, state): ToolActivity {
		return { label: TITLE, detail: opOf(args, state) };
	},
};

registerToolPresenter("context_notes", contextNotesPresenter);
