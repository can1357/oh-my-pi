/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Context notes: one compact `Context notes` head naming the operation (read,
 * save, clear) and its outcome. The notebook text, whether read back or being
 * saved, never shows at rest: it is the body behind the card's toggle (native
 * fold, ctrl+o), disclosed once and in full. Neither the raw args nor the
 * journal entry id reach the transcript.
 *
 * Terminal look: `context_notes` (`src/ui/styles/tools/context-notes.ts`).
 */
import { formatBytes } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { ToolActivity, ToolPresenter, ToolResult, ToolView, ToolViewState } from "./contract";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";

/** Context notes args: no `text` reads, `""` clears, anything else saves. */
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

/** The operation the call performs. */
function opOf(args: unknown, state: ToolViewState): Op {
	if (args === null || typeof args !== "object" || !Object.hasOwn(args, "text")) return "read";
	// A streaming `text` starts empty: only final args (or a result) make it a clear.
	return (args as ContextNotesArgs).text === "" && (state.argsComplete || !state.isPartial) ? "clear" : "save";
}

/** The one-row head: the title and a dim outcome. */
function label(outcome: string): TspSpan[] {
	return [{ s: "toolTitle strong", t: TITLE }, { t: " " }, { s: "muted", t: outcome }];
}

function notesView(outcome: string, note: string | undefined): ToolView {
	return {
		label: label(outcome),
		// The plain step line native clients show: the operation, never the notebook.
		intent: `${TITLE} ${outcome}`,
		...(note
			? {
					// Nothing at rest; the toggle discloses the whole notebook.
					preview: { lines: 0 },
					body: <text spans={[{ t: note }]} wrap="word" />,
				}
			: {}),
		term: {
			look: "context_notes",
			args: undefined,
			outcome,
			...(note ? { note } : {}),
		} satisfies ContextNotesTerm,
	};
}

function errorView(op: Op, result: ToolResult): ToolView {
	const outcome = `${op} failed`;
	const message = resultText(result).trim() || `${TITLE} ${op} failed`;
	return {
		label: label(outcome),
		intent: `${TITLE} ${outcome}`,
		tone: "error",
		body: <text role="omp.tool.error" spans={[{ s: "error", t: message }]} wrap="word" />,
		term: { look: "context_notes", args: undefined, outcome, error: message } satisfies ContextNotesTerm,
	};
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
		const op = opOf(args, state);
		if (result.isError) return errorView(op, result);
		const details = result.details !== null && typeof result.details === "object" ? result.details : undefined;
		if (op === "read") {
			// Replays without details fall back to the result text, which is the notebook itself.
			const note = details ? (typeof details.text === "string" ? details.text : "") : resultText(result);
			if (!note) return notesView("no notes", undefined);
			const lines = note.split("\n").length;
			return notesView(`read · ${lines} ${lines === 1 ? "line" : "lines"}`, note);
		}
		if (op === "clear") return notesView("cleared", undefined);
		const note = savedText(args) ?? (typeof details?.text === "string" ? details.text : undefined);
		const bytes =
			typeof details?.bytes === "number"
				? details.bytes
				: note !== undefined
					? Buffer.byteLength(note, "utf8")
					: undefined;
		return notesView(bytes === undefined ? "saved" : `saved · ${formatBytes(bytes)}`, note);
	},
	activity(args, state): ToolActivity {
		return { label: TITLE, detail: opOf(args, state) };
	},
};

registerToolPresenter("context_notes", contextNotesPresenter);
