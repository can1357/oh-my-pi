/**
 * `codemode`: one QuickJS script run as a framed card.
 *
 * The script source is syntax-highlighted and capped while collapsed; each
 * nested tool call is a tree row with its status glyph, name, arguments,
 * duration and error; the script's output is the tail of its text. The frame
 * foot names the run state, elapsed time, budgets and truncation/spill notes.
 *
 * Reads {@link CodemodeTerm}.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { highlightCode } from "@oh-my-pi/pi-tui/text/highlight";
import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { formatDuration, sanitizeText } from "@oh-my-pi/pi-utils";
import type { CodemodeNestedCall } from "../../../codemode/runtime";
import { formatArtifactErrorNotice, formatTruncationMetaNotice } from "../../../tools/output-meta-format";
import { type CodemodeTerm } from "../../tools/codemode";
import { terminalLines } from "./code-cell";
import { resultPictures } from "./file-common";
import {
	capLines,
	expandHint,
	frameInner,
	frameRows,
	PREVIEW_WINDOW_ROWS,
	runningMs,
	statusIcon,
	tailRows,
} from "./frame";
import { defineToolLook, isExpanded, type ToolProps, toolProps } from "./look";

const COLLAPSED_CALLS = 8;
const COLLAPSED_CODE_LINES = 12;

function stateOf(
	props: ToolProps,
	term: Partial<CodemodeTerm>,
): {
	readonly word: string;
	readonly tone: string;
	readonly icon: "success" | "error" | "warning" | "pending" | "running" | "aborted";
	readonly border: string;
	readonly bg?: string;
} {
	const active = props.status === "pending" || props.status === "running";
	if (active) {
		return {
			word: props.status === "pending" ? "Pending" : "Running",
			tone: "accent",
			icon: props.status === "pending" ? "pending" : "running",
			border: "accent",
			bg: "toolPendingBg",
		};
	}
	if (props.status === "cancelled" || term.failureKind === "aborted") {
		return { word: "Cancelled", tone: "muted", icon: "aborted", border: "dim" };
	}
	if (props.status === "error" || term.failureKind) {
		if (term.failureKind === "timeout") {
			return {
				word: "Timed out",
				tone: "warning",
				icon: "warning",
				border: "warning",
				bg: "toolPendingBg",
			};
		}
		return { word: "Failed", tone: "error", icon: "error", border: "error", bg: "toolErrorBg" };
	}
	return { word: "Done", tone: "success", icon: "success", border: "dim", bg: "toolSuccessBg" };
}

function headLine(
	cx: PaintContext,
	props: ToolProps,
	term: Partial<CodemodeTerm>,
	state: ReturnType<typeof stateOf>,
): string {
	const theme = cx.theme;
	const glyph = statusIcon(cx, state.icon);
	const title = theme.fg("accent", "Codemode");
	const calls = term.calls ?? [];
	const failed = calls.filter(call => call.status === "error" || call.status === "cancelled").length;
	const facts: string[] = [];
	if (calls.length > 0)
		facts.push(`${calls.length} call${calls.length === 1 ? "" : "s"}${failed > 0 ? ` · ${failed} failed` : ""}`);
	const lang = theme.symbols.langIcon?.("javascript");
	const prefix = lang ? `${lang} ` : "";
	return `${glyph} ${prefix}${title}${facts.length > 0 ? ` ${theme.fg("dim", facts.join(theme.symbols.symbol("sep.dot")))}` : ""}`;
}

function callRows(cx: PaintContext, calls: readonly CodemodeNestedCall[], expanded: boolean, width: number): string[] {
	const theme = cx.theme;
	const tree = {
		branch: theme.symbols.symbol("tree.branch"),
		last: theme.symbols.symbol("tree.last"),
	};
	const max = expanded ? calls.length : COLLAPSED_CALLS;
	const from = Math.max(0, calls.length - max);
	const rows: string[] = [];
	if (from > 0) rows.push(theme.fg("dim", `… ${from} earlier call${from === 1 ? "" : "s"} ${expandHint(theme)}`));
	calls.slice(from).forEach((call, at) => {
		const index = from + at;
		const last = at === calls.length - from - 1;
		const branch = theme.fg("dim", last ? tree.last : tree.branch);
		const icon =
			call.status === "ok"
				? statusIcon(cx, "success")
				: call.status === "error"
					? statusIcon(cx, "error")
					: call.status === "cancelled"
						? statusIcon(cx, "aborted")
						: statusIcon(cx, "running");
		const lead = `${branch} ${icon} ${theme.fg("muted", `#${index + 1}`)} ${theme.fg("toolTitle", call.name)}`;
		const duration = call.durationMs === undefined ? "" : ` ${theme.fg("dim", formatDuration(call.durationMs))}`;
		const error = call.error ? ` ${theme.fg("error", sanitizeText(call.error))}` : "";
		const budget = Math.max(8, width - visibleWidth(lead) - visibleWidth(duration) - visibleWidth(error));
		const args = call.args ? ` ${theme.fg("dim", truncate(sanitizeText(call.args), budget))}` : "";
		rows.push(`${lead}${args}${duration}${error}`);
	});
	return rows;
}

function outputRows(
	theme: Theme,
	output: string | undefined,
	expanded: boolean,
	previewLines: number,
	width: number,
): string[] {
	if (!output || output.trim().length === 0) return [];
	const lines = terminalLines(output).map(line => (line.includes("\x1b[") ? line : theme.fg("toolOutput", line)));
	return expanded ? lines : tailRows(theme, lines, previewLines, frameInner(width));
}

function footLine(
	cx: PaintContext,
	props: ToolProps,
	term: Partial<CodemodeTerm>,
	state: ReturnType<typeof stateOf>,
): string {
	const theme = cx.theme;
	const parts = [theme.fg(state.tone, state.word)];
	const active = props.status === "pending" || props.status === "running";
	const elapsed = active ? runningMs(props, cx) : (props.took ?? undefined);
	if (elapsed !== undefined) parts.push(theme.fg("dim", formatDuration(elapsed)));
	const facts: string[] = [];
	if (term.notice) facts.push(term.notice);
	if (term.outputTruncated) facts.push(`output budget ${term.outputTruncated.maxOutputTokens} tokens`);
	if (term.maxToolCalls) facts.push(`call budget ${term.maxToolCalls}`);
	if (term.meta?.truncation) facts.push(formatTruncationMetaNotice(term.meta.truncation, term.meta.source));
	if (term.meta?.artifactError) facts.push(formatArtifactErrorNotice(term.meta.artifactError));
	if (facts.length > 0) parts.push(theme.fg("dim", facts.join(theme.symbols.symbol("sep.dot"))));
	return parts.join(theme.symbols.symbol("sep.dot"));
}

function paintCodemode(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = (props.term ?? {}) as Partial<CodemodeTerm>;
	const theme = cx.theme;
	const width = cx.width;
	const expanded = isExpanded(props);
	const state = stateOf(props, term);
	const code = term.code ?? "";
	const codeLines =
		code.trim().length > 0
			? highlightCode(code, "javascript", theme).flatMap(line => {
					const wrapped = wrap(line, Math.max(1, frameInner(width)));
					return wrapped.length > 0 ? wrapped : [""];
				})
			: [];
	const shownCode = expanded ? codeLines : capLines(theme, codeLines, COLLAPSED_CODE_LINES);
	const sections: { label?: string; lines: readonly string[] }[] = [];
	if (shownCode.length > 0) sections.push({ label: theme.fg("toolTitle", "Script"), lines: shownCode });
	const calls = callRows(cx, term.calls ?? [], expanded, frameInner(width));
	if (calls.length > 0) sections.push({ label: theme.fg("toolTitle", "Calls"), lines: calls });
	const previewLines = Math.min(term.previewLines ?? 8, PREVIEW_WINDOW_ROWS);
	const output = outputRows(theme, term.output, expanded, previewLines, width);
	if (output.length > 0) sections.push({ label: theme.fg("toolTitle", "Output"), lines: output });
	const images = term.images ?? [];
	if (images.length > 0 && resultPictures(node, cx).length === 0) {
		sections.push({
			lines: images.map(image =>
				theme.fg(
					"muted",
					`[Image: ${image.mimeType}${image.width && image.height ? ` ${image.width}x${image.height}` : ""}]`,
				),
			),
		});
	}
	if (sections.length === 0) {
		sections.push({ lines: [theme.fg("dim", "(no output)")] });
	}
	return {
		rows: frameRows(theme, width, {
			head: headLine(cx, props, term, state),
			sections,
			foot: footLine(cx, props, term, state),
			border: state.border,
			...(state.bg ? { bg: state.bg } : {}),
		}),
	};
}

defineToolLook("codemode", { paint: paintCodemode, margin: true, animated: true });
