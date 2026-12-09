/**
 * `read-group`: a run of reads with the standard prose inset. No read yet:
 * `• Read`. One read: `✔ Read src/a.ts:1-20` (status glyph, then the path)
 * with usage indented below. Several: `• Read (2)` over a branch tree of rows
 * (a status glyph unless it succeeded, then the path) with each request's
 * usage under its last row. The single head, tree rows and preview titles paint
 * their path alike: dim directory, colored file name (a URL whole), muted selectors.
 * At the edge, content previews are framed code or Markdown cells titled
 * `Read <path>`, three rows while folded, each followed by its read's usage.
 * A presenter's compact read keeps its glyph and label at the edge over its rows;
 * a concise read (`display.toolActivity: concise`) is its recent-activity row.
 * Reads {@link ReadGroupTerm}.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext, ToggleTarget } from "@oh-my-pi/pi-tui/term/paint";
import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import { renderMarkdown } from "@oh-my-pi/pi-tui/text/markdown/index";
import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import { terminalPaddingX } from "../terminal-padding";
import {
	READ_PREVIEW_LINES,
	type ReadGroupTerm,
	type ReadStatus,
	type ReadTermPreview,
	type ReadTermRow,
} from "../../transcript/read-group";
import { paintPresenterRows } from "../figures/presented";
import { recentActivityPrefixWidth, recentActivityRow } from "../pickers/agent-hub";
import { codeCellPainted, type FramedCellResult, markdownCellPainted } from "../tools/code-cell";
import { fileLink, webLink } from "../tools/file-common";
import { edgeLeadWidth, frameInner, hangingWrap, statusIcon } from "../tools/frame";
import { defineToolLook, toolProps } from "../tools/look";
import { pathText } from "../tools/search";

function bold(text: string): string {
	return `\x1b[1m${text}\x1b[22m`;
}

function glyph(cx: PaintContext, status: ReadStatus): string {
	return statusIcon(cx, status === "success" ? "success" : status);
}

/** A row's path linked to its file (at its first selected line) or web URL. */
function link(cx: PaintContext, row: ReadTermRow, text: string): string {
	if (row.link?.file) return fileLink(cx, text, row.link.file, row.link.line);
	return webLink(cx, text, row.link?.url);
}

/** A read's path: dim directory, the name in the file color (a URL whole), muted selectors, then the notes. */
function readPath(cx: PaintContext, row: ReadTermRow): string {
	const theme = cx.theme;
	let out = row.path
		? link(cx, row, row.url ? theme.fg("customMessageLabel", row.path) : pathText(theme, row.path))
		: theme.fg("toolOutput", "…");
	if (row.selectors) out += theme.fg("muted", row.selectors);
	return out + notes(cx, row);
}

function notes(cx: PaintContext, row: ReadTermRow): string {
	const theme = cx.theme;
	let out = "";
	if (row.correctedFrom) out += theme.fg("dim", ` (corrected from ${row.correctedFrom})`);
	if (row.conflicts)
		out += ` ${theme.fg("warning", `(${theme.symbols.symbol("status.warning")} ${row.conflicts} conflict${row.conflicts === 1 ? "" : "s"})`)}`;
	return out;
}

function title(cx: PaintContext): string {
	return cx.theme.fg("toolTitle", bold("Read"));
}

function previewPainted(cx: PaintContext, preview: ReadTermPreview, width: number): FramedCellResult {
	const theme = cx.theme;
	const head = preview.head.path ? `Read ${readPath(cx, preview.head)}` : "Read";
	const status = preview.status === "success" ? "complete" : preview.status;
	const cell = preview.markdown
		? markdownCellPainted(
				cx,
				{
					rendered: preview.text.trim() ? renderMarkdown(preview.text, frameInner(width), { theme }) : [],
					title: head,
					status,
					expanded: preview.expanded,
					contentMaxLines: READ_PREVIEW_LINES,
				},
				width,
			)
		: codeCellPainted(
				cx,
				{
					code: preview.text,
					language: languageFromPath(preview.path),
					title: head,
					status,
					expanded: preview.expanded,
					...(preview.expanded ? {} : { codeMaxLines: READ_PREVIEW_LINES }),
					...(preview.startLine !== undefined ? { codeStartLine: preview.startLine } : {}),
					...(preview.lineNumbers ? { codeLineNumbers: preview.lineNumbers } : {}),
				},
				width,
			);
	const rows = [...cell.rows];
	if (preview.usage) {
		const paddingX = terminalPaddingX(3);
		const pad = " ".repeat(paddingX);
		rows.push(...wrap(theme.fg("dim", preview.usage), Math.max(1, width - 2 * paddingX)).map(row => pad + row));
	}
	return {
		rows,
		hintRows: cell.hintRows,
		bottomRow: cell.bottomRow,
		headPrefixWidth: edgeLeadWidth(theme) + visibleWidth("Read "),
	};
}

function appendPreviewToggles(
	targetNode: UiNode,
	preview: ReadTermPreview,
	startRow: number,
	painted: FramedCellResult,
	toggles: ToggleTarget[],
): void {
	if (painted.rows.length === 0) return;
	toggles.push({
		row: startRow,
		height: 1,
		col: 0,
		width: painted.headPrefixWidth,
		node: targetNode,
		collapsed: preview.expanded,
	});
	if (preview.expanded) return;
	for (const hintRow of painted.hintRows) {
		toggles.push({ row: startRow + hintRow, height: 1, node: targetNode, collapsed: false });
	}
	if (painted.bottomRow > 0) {
		toggles.push({ row: startRow + painted.bottomRow, height: 1, node: targetNode, collapsed: false });
	}
}

function paintReadGroup(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as unknown as ReadGroupTerm;
	const theme = cx.theme;
	const width = cx.width;
	if (term.presented) {
		const compact = term.presented;
		const mark = compact.status === "success" ? theme.fg("dim", "•") : glyph(cx, compact.status);
		const rows = compact.activityLine
			? [recentActivityRow(theme, compact.activityLine, width)]
			: (() => {
					const label =
						compact.label !== undefined
							? styledText(theme, compact.label)
							: `${title(cx)}${compact.path ? theme.fg("muted", ` ${compact.path}`) : ""}`;
					return [truncate(`${mark} ${label}`, width), ...paintPresenterRows(compact.rows, cx)];
				})();
		const prefixWidth = compact.activityLine
			? recentActivityPrefixWidth(theme, compact.activityLine, width)
			: visibleWidth(`${mark} `);
		return {
			rows,
			...(rows.length > 0
				? { toggles: [{ row: 0, height: 1, col: 0, width: prefixWidth, node, collapsed: false }] }
				: {}),
		};
	}
	const bullet = theme.symbols.symbol("format.bullet");
	const pad = " ".repeat(terminalPaddingX());
	const indent = `${pad}  `;
	const bulletPrefix = `${pad}${bullet} `;
	const bulletHang = " ".repeat(visibleWidth(bulletPrefix));
	const toggles: ToggleTarget[] = [];
	if (!term.count) return { rows: hangingWrap(bulletPrefix, bulletHang, title(cx), width) };
	if (term.count === 1) {
		const rows: string[] = [];
		const single = term.single;
		if (single) {
			const prefix = `${pad}${glyph(cx, single.status)} `;
			const prefixWidth = visibleWidth(prefix);
			const headLines = hangingWrap(prefix, " ".repeat(prefixWidth), `${title(cx)} ${readPath(cx, single)}`, width);
			rows.push(...headLines);
			if ((props.collapsible || term.foldable) && headLines.length > 0) {
				toggles.push({ row: 0, height: 1, col: 0, width: prefixWidth, node, collapsed: props.collapsed !== true });
			}
			for (const usage of single.usage) rows.push(...hangingWrap(indent, indent, theme.fg("dim", usage), width));
		}
		for (const preview of term.previews ?? []) {
			const start = rows.length;
			const painted = previewPainted(cx, preview, width);
			rows.push(...painted.rows);
			appendPreviewToggles(node, preview, start, painted, toggles);
		}
		return { rows, ...(props.collapsible || term.foldable || toggles.length > 0 ? { toggles } : {}) };
	}
	const rows = hangingWrap(bulletPrefix, bulletHang, `${title(cx)}${theme.fg("dim", ` (${term.count})`)}`, width);
	if ((props.collapsible || term.foldable) && rows.length > 0) {
		toggles.push({ row: 0, height: rows.length, node, collapsed: props.collapsed !== true });
	}
	const tree = term.tree ?? [];
	const branch = theme.symbols.symbol("tree.branch");
	const last = theme.symbols.symbol("tree.last");
	const vertical = theme.symbols.symbol("tree.vertical");
	tree.forEach((row, index) => {
		const end = index === tree.length - 1;
		const connector = end ? last : branch;
		const continuation = end
			? " ".repeat(visibleWidth(connector))
			: `${vertical}${" ".repeat(Math.max(0, visibleWidth(connector) - visibleWidth(vertical)))}`;
		const status = row.status === "success" ? "" : `${glyph(cx, row.status)} `;
		rows.push(
			...hangingWrap(
				`${indent}${theme.fg("dim", connector)} `,
				`${indent}${continuation} `,
				`${status}${readPath(cx, row)}`,
				width,
			),
		);
		const usagePrefix = theme.fg("dim", `${indent}${continuation} `);
		for (const usage of row.usage) rows.push(...hangingWrap(usagePrefix, usagePrefix, theme.fg("dim", usage), width));
	});
	const children = node.children();
	for (const preview of term.previews ?? []) {
		const start = rows.length;
		const painted = previewPainted(cx, preview, width);
		rows.push(...painted.rows);
		const target = children.find(child => child.key() === `p${preview.id}`) ?? node;
		appendPreviewToggles(target, preview, start, painted, toggles);
	}
	return { rows, ...(props.collapsible || term.foldable || toggles.length > 0 ? { toggles } : {}) };
}

defineToolLook("read-group", { paint: paintReadGroup, animated: true });
