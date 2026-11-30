/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A Bash run's output pane. A known format draws file content in its grammar, or recognized
 * records styled row by row; anything else is the run's terminal output ({@link RunOutput}).
 *
 * Terminal look: `styledBashRows` (`src/ui/styles/tools/bash.ts`) paints the rows in {@link BashOutputTerm}.
 */
import { countNewlines } from "@oh-my-pi/pi-utils";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { TspText } from "@oh-my-pi/pi-wire";
import { PREVIEW_WINDOW_ROWS } from "../../styles/tools/frame";
import { RunOutput } from "../run";
import { gitBlobFormat } from "./git";
import { type DetectedJsonRows, detectJsonRows } from "./json";
import { earlierLinesLabel, foldBashRows, styledBashOutput } from "./style";
import type { BashDisplayFormat } from "./trace";

/** Theme-independent styled rows behind an output node, so the terminal does not style them again. */
export interface BashOutputTerm {
	readonly rows: readonly TspText[];
}

/** Follows the output's tail, clamped to the last `previewLines` lines unless `expanded`. */
export function BashRunOutput(props: {
	readonly output: string;
	readonly role: string;
	readonly previewLines: number;
	readonly format: BashDisplayFormat | DetectedJsonRows | undefined;
	readonly detectJson?: boolean;
	readonly expanded: boolean;
	/** The column cap cut rows: they end in the ellipsis and stay plain. */
	readonly columnCut?: boolean;
}): JSXNode {
	let { format } = props;
	const preview = props.expanded ? undefined : props.previewLines;
	if (!format && props.detectJson) {
		const limit = preview === undefined ? undefined : Math.max(preview, PREVIEW_WINDOW_ROWS);
		format = detectJsonRows(props.output, limit, props.columnCut);
	}
	// Unwrapped here, a blob still draws as one code block.
	if (typeof format === "object" && format.kind === "git-blob") format = gitBlobFormat(format, props.output);
	if (!format) return <RunOutput output={props.output} role={props.role} previewLines={props.previewLines} />;
	// A code block cannot leave cut rows plain, so cut source is styled row by row as well.
	if (typeof format === "object" || props.columnCut) {
		// Style every row either view can show: the native fold and the terminal's taller tail window.
		const { spans, rows } =
			typeof format === "object" && format.kind === "detected-json"
				? foldBashRows(format.rows, preview)
				: styledBashOutput(props.output, format, preview, PREVIEW_WINDOW_ROWS, props.columnCut, props.detectJson);
		return (
			<text
				key="output"
				role={props.role}
				text={props.output}
				spans={spans}
				wrap="char"
				term={{ rows } satisfies BashOutputTerm}
			/>
		);
	}
	// A code preview clamps the head. Fold the earlier lines instead: output follows the tail.
	const hidden = props.expanded ? 0 : countNewlines(props.output) + 1 - props.previewLines;
	return (
		<code
			key="output"
			role={props.role}
			lang={format}
			text={props.output}
			wrap
			folds={hidden > 0 ? [{ from: 1, to: hidden, label: earlierLinesLabel(hidden) }] : undefined}
		/>
	);
}
