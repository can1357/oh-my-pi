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
import { earlierLinesText, PREVIEW_WINDOW_ROWS } from "../../styles/tools/frame";
import { RunOutput } from "../run";
import { type DetectedJsonRows, detectJsonRows, styledBashOutput } from "./style";
import type { BashDisplayFormat } from "./trace";

/** Theme-independent styled rows behind an output node, so the terminal does not style them again. */
export interface BashOutputTerm {
	readonly rows: readonly TspText[];
}

// Native clients get line formats once Tern defines their wire shape (`TspAnsiProps.formats`):
// function wireFormat(from: number, to: number, format: BashRowFormat): TspOutputFormat {
// 	if (typeof format === "string") return { from, to, lang: format };
// 	if (format.kind === "lines") return { from, to, rows: "selected", lang: format.language };
// 	if (format.kind === "numbered") return { from, to, rows: "numbered", ...(format.language && { lang: format.language }) };
// 	return { from, to, rows: format.kind };
// }
// function wireFormats(output: string, format: BashDisplayFormat | DetectedJsonRows): TspOutputFormat[] {
// 	if (typeof format === "object" && format.kind === "traced")
// 		return format.ranges.map(range => wireFormat(range.first + 1, range.end, range.format));
// 	if (typeof format === "object" && format.kind === "detected-json") {
// 		const formats: TspOutputFormat[] = [];
// 		format.rows.forEach((row, i) => typeof row !== "string" && formats.push({ from: i + 1, to: i + 1, rows: "json" }));
// 		return formats;
// 	}
// 	return [wireFormat(1, countNewlines(output.replace(/\r?\n$/, "")) + 1, format)];
// }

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
	if (!format && props.detectJson) format = detectJsonRows(props.output, preview, props.columnCut);
	if (!format) return <RunOutput output={props.output} role={props.role} previewLines={props.previewLines} />;
	// A code block cannot leave cut rows plain, so cut source is styled row by row as well. Only the
	// terminal draws those rows: native clients get the run output with its formats, to style as they choose.
	if (typeof format === "object" || props.columnCut) {
		const rows =
			typeof format === "object" && format.kind === "detected-json"
				? format.rows
				: styledBashOutput(props.output, format, preview, PREVIEW_WINDOW_ROWS, props.columnCut, props.detectJson);
		return (
			<ansi
				key="output"
				role={props.role}
				follow
				preview={{ lines: props.previewLines }}
				text={props.output}
				// formats={wireFormats(props.output, format)}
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
			folds={hidden > 0 ? [{ from: 1, to: hidden, label: earlierLinesText(hidden) }] : undefined}
		/>
	);
}
