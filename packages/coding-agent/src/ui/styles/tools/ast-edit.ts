/**
 * `ast_edit`: a pending call is its head line (`⏳ AST Edit: foo($A) in
 * src`). A result is a framed card: the head in the top edge, each touched
 * file's path over its `-12 old` / `+12 new` rows (files apart by a blank
 * row; collapsed fits 6 rows ending in `… N more files`), limit and
 * parse-issue notes, and the counts (led by `proposed` when unapplied) in the
 * bottom edge. No replacements: a warning head line, or a card listing the
 * parse issues. Reads {@link AstEditTerm}.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { AST_EDIT_PREVIEW_ROWS, type AstEditTerm } from "../../tools/ast-edit";
import {
	classifyGroupedLines,
	groupedRowOwners,
	groupLineIndicesByBlank,
	groupsByFile,
	parseIssuesLabel,
} from "../../tools/grouped-output";
import { countText } from "../../tools/search-common";
import { frameInner, framedToolToggles, frameRows, edgePrefixWidth, outcomeBg } from "./frame";
import {
	errorDetail,
	fileRowText,
	fitGroupsToBudget,
	groupedLink,
	headGlyph,
	type HeadGlyph,
	parseIssueRows,
	scopedHead,
} from "./grouped-output";
import { defineToolLook, isExpanded, toolProps } from "./look";

function head(cx: PaintContext, term: AstEditTerm, glyph: HeadGlyph, meta?: readonly string[]): string {
	return scopedHead(cx, {
		glyph,
		title: "AST Edit",
		...(term.subject !== undefined ? { subject: term.subject } : {}),
		...(term.scope ? { scope: term.scope } : {}),
		...(meta ? { meta } : {}),
	});
}

function paintAstEdit(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as unknown as AstEditTerm;
	const theme = cx.theme;
	const width = cx.width;
	const foldable = props.collapsible === true || props.term?.foldable === true;
	const expanded = isExpanded(props);
	if (term.phase === "call") {
		const rows = wrap(head(cx, term, "pending"), width);
		return {
			rows,
			...(foldable && rows.length > 0
				? {
						toggles: [
							{
								row: 0,
								height: 1,
								col: 0,
								width: visibleWidth(`${headGlyph(cx, "pending")} `),
								node,
								collapsed: expanded,
							},
						],
					}
				: {}),
		};
	}
	if (term.phase === "error") {
		const rows = frameRows(theme, width, {
			head: head(cx, term, "error"),
			sections: [{ lines: [errorDetail(theme, term.error ?? "")] }],
			border: "error",
			bg: outcomeBg("error"),
		});
		return {
			rows,
			...(foldable
				? {
						toggles: framedToolToggles(node, rows, {
							foldable,
							expanded,
							headWidth: edgePrefixWidth(theme, headGlyph(cx, "error")),
						}),
					}
				: {}),
		};
	}
	const searched = term.filesSearched ?? 0;
	if ((term.replacements ?? 0) === 0) {
		const meta = ["0 replacements"];
		if (searched > 0) meta.push(`searched ${searched}`);
		const issues = parseIssueRows(theme, term.parseErrors, term.parseErrorsTotal);
		if (issues.length === 0) {
			const rows = wrap(head(cx, term, "warning", meta), width);
			return {
				rows,
				...(foldable && rows.length > 0
					? {
							toggles: [
								{
									row: 0,
									height: 1,
									col: 0,
									width: visibleWidth(`${headGlyph(cx, "warning")} `),
									node,
									collapsed: expanded,
								},
							],
						}
					: {}),
			};
		}
		const rows = frameRows(theme, width, {
			head: head(cx, term, "warning"),
			sections: [{ lines: issues }],
			foot: theme.fg("dim", meta.join(theme.symbols.symbol("sep.dot"))),
			border: "borderMuted",
			bg: outcomeBg("warning"),
		});
		return {
			rows,
			...(foldable
				? {
						toggles: framedToolToggles(node, rows, {
							foldable,
							expanded,
							headWidth: edgePrefixWidth(theme, headGlyph(cx, "warning")),
						}),
					}
				: {}),
		};
	}
	const dot = theme.fg("dim", theme.symbols.symbol("sep.dot"));
	const facts = [
		countText(term.replacements ?? 0, "replacement"),
		countText(term.filesTouched ?? 0, "file"),
		`searched ${searched}`,
	].map(part => theme.fg("dim", part));
	if (!term.applied) facts.unshift(theme.fg("warning", "proposed"));
	const lines = (term.output ?? "").split("\n");
	const rows = classifyGroupedLines(lines);
	const owners = groupedRowOwners(rows, term.links?.scope);
	const style = (index: number): string => {
		const row = rows[index]!;
		if (row.kind === "file")
			return fileRowText(theme, row, label => groupedLink(cx, term.links, owners[index], label));
		const line = lines[index]!.replace("│", " ");
		const color = line.startsWith("+") ? "toolDiffAdded" : line.startsWith("-") ? "toolDiffRemoved" : "toolOutput";
		return replaceTabs(theme.fg(color, line));
	};
	const groups = groupsByFile(groupLineIndicesByBlank(lines), rows).filter(indices => {
		const first = lines[indices[0]!]!;
		return !first.startsWith("Safety cap reached") && !first.startsWith("Parse issues:");
	});
	const fitted = fitGroupsToBudget(groups, expanded ? Number.POSITIVE_INFINITY : AST_EDIT_PREVIEW_ROWS, {
		isUnit: index => rows[index]!.kind === "file",
		unit: "file",
		gap: 1,
	});
	const body: string[] = [];
	const bodyTags: (string | undefined)[] = [];
	for (const group of fitted.shown) {
		if (body.length > 0) {
			body.push("");
			bodyTags.push(undefined);
		}
		for (const index of group) {
			body.push(style(index));
			bodyTags.push(undefined);
		}
	}
	if (fitted.summary) {
		body.push(theme.fg("muted", fitted.summary));
		bodyTags.push("expand-hint");
	}
	if (term.limitReached) {
		body.push(theme.fg("warning", "limit reached; narrow path"));
		bodyTags.push(undefined);
	}
	if (term.parseErrors?.length) {
		body.push(theme.fg("warning", parseIssuesLabel(term.parseErrors, term.parseErrorsTotal)));
		bodyTags.push(undefined);
	}
	const inner = frameInner(width);
	const content: string[] = [];
	const contentTags: (string | undefined)[] = [];
	body.forEach((line, i) => {
		content.push(truncate(line, inner, ""));
		contentTags.push(bodyTags[i]);
	});
	while (content.length > 0 && content[0]!.trim() === "") {
		content.shift();
		contentTags.shift();
	}
	const toneGlyph: HeadGlyph = term.limitReached ? "warning" : "success";
	const rowTags: (string | undefined)[] = [];
	const paintedRows = frameRows(
		theme,
		width,
		{
			head: head(cx, term, toneGlyph),
			sections: content.length > 0 ? [{ lines: content, tags: contentTags }] : [],
			foot: facts.join(dot),
			border: "borderMuted",
			bg: outcomeBg(term.partial ? "pending" : "success"),
		},
		rowTags,
	);
	return {
		rows: paintedRows,
		...(foldable
			? {
					toggles: framedToolToggles(node, paintedRows, {
						foldable,
						expanded,
						headWidth: edgePrefixWidth(theme, headGlyph(cx, toneGlyph)),
						rowTags,
					}),
				}
			: {}),
	};
}

defineToolLook("ast_edit", { paint: paintAstEdit, margin: true });
