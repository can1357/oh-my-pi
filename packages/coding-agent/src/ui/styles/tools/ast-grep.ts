/**
 * `ast_grep`: a head line (`🔍 AST Grep: foo($A) in src 2 matches · 2 files ·
 * searched 9`) over a branch tree of the matched files, each its path and
 * its code-frame rows (highlighted in the file's language; `meta:` capture
 * rows dim, dropped while collapsed). Collapsed fits the tree to 6 rows
 * ending in `… N more matches`; limit and parse-issue notes follow. No
 * matches: a warning head and, with parse issues, a mis-scoped hint and the
 * issue list. Reads {@link AstGrepTerm}.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext, ToggleTarget } from "@oh-my-pi/pi-tui/term/paint";
import { replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { AST_GREP_PREVIEW_ROWS, type AstGrepTerm, astGrepLimitAdvice } from "../../tools/ast-grep";
import {
	classifyGroupedLines,
	groupedRowOwners,
	groupLineIndicesByBlank,
	groupsByFile,
	isMatchRow,
	parseIssuesLabel,
} from "../../tools/grouped-output";
import { countText } from "../../tools/search-common";
import {
	codeFrameStyler,
	errorDetail,
	fileRowText,
	fitGroupsToBudget,
	groupedLink,
	headGlyph,
	type HeadGlyph,
	numberedRowLine,
	parseIssueRows,
	scopedHead,
} from "./grouped-output";
import { defineToolLook, isExpanded, toolProps } from "./look";
import { treeRows } from "./search";

function head(cx: PaintContext, term: AstGrepTerm, glyph: HeadGlyph, meta?: readonly string[]): string {
	return scopedHead(cx, {
		glyph,
		title: "AST Grep",
		...(term.pattern !== undefined ? { subject: term.pattern } : {}),
		...(term.scope ? { scope: term.scope } : {}),
		...(meta ? { meta } : {}),
	});
}

function paintAstGrep(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as unknown as AstGrepTerm;
	const theme = cx.theme;
	const width = cx.width;
	const foldable = props.collapsible === true || props.term?.foldable === true;
	const expanded = isExpanded(props);
	const prefixToggle = (glyph: HeadGlyph): ToggleTarget => ({
		row: 0,
		height: 1,
		col: 0,
		width: visibleWidth(`${headGlyph(cx, glyph)} `),
		node,
		collapsed: expanded,
	});
	if (term.phase === "call") {
		const rows = wrap(head(cx, term, "pending", term.skip ? [`skip:${term.skip}`] : undefined), width);
		return { rows, ...(foldable && rows.length > 0 ? { toggles: [prefixToggle("pending")] } : {}) };
	}
	if (term.phase === "error") {
		const rows = wrap(`${head(cx, term, "error")}\n${errorDetail(theme, term.error ?? "")}`, width);
		return { rows, ...(foldable && rows.length > 0 ? { toggles: [prefixToggle("error")] } : {}) };
	}
	const matchCount = term.matchCount ?? 0;
	if (matchCount === 0) {
		const meta = [theme.fg("warning", "0 matches")];
		if (term.filesSearched) meta.push(`searched ${term.filesSearched}`);
		const lines = [head(cx, term, "warning", meta)];
		if (term.parseErrors?.length) {
			lines.push(theme.fg("warning", "Query may be mis-scoped; narrow `path` before concluding absence"));
			lines.push(...parseIssueRows(theme, term.parseErrors, term.parseErrorsTotal));
		}
		const rows = wrap(lines.join("\n"), width);
		return { rows, ...(foldable && rows.length > 0 ? { toggles: [prefixToggle("warning")] } : {}) };
	}
	const meta = [
		countText(matchCount, "match"),
		countText(term.fileCount ?? 0, "file"),
		`searched ${term.filesSearched ?? 0}`,
	];
	if (term.limitReached) meta.push(theme.fg("warning", "limit reached"));
	const toneGlyph: HeadGlyph = term.limitReached ? "warning" : "search";
	const header = head(cx, term, toneGlyph, meta);
	const lines = (term.output ?? "").split("\n");
	const rows = classifyGroupedLines(lines);
	const owners = groupedRowOwners(rows, term.links?.scope);
	const groups = groupsByFile(groupLineIndicesByBlank(lines), rows).filter(indices => {
		const first = lines[indices[0]!]!;
		return !first.startsWith("Result limit reached") && !first.startsWith("Parse issues:");
	});
	const fitted = fitGroupsToBudget(
		expanded ? groups : groups.map(group => group.filter(index => !lines[index]!.startsWith("  meta:"))),
		expanded ? Number.POSITIVE_INFINITY : AST_GREP_PREVIEW_ROWS,
		{
			isUnit: index => isMatchRow(lines[index]!),
			unit: "match",
			total: matchCount,
		},
	);
	const codeFrame = codeFrameStyler(lines, rows, fitted.shown, "toolOutput", theme, term.lang);
	const style = (index: number): string => {
		const row = rows[index]!;
		if (row.kind === "file")
			return fileRowText(theme, row, label => groupedLink(cx, term.links, owners[index], label));
		const line = lines[index]!;
		const styled = replaceTabs(codeFrame(index) ?? theme.fg(line.startsWith("  meta:") ? "dim" : "toolOutput", line));
		const number = numberedRowLine(line);
		return number === undefined ? styled : groupedLink(cx, term.links, owners[index], styled, number);
	};
	const items = fitted.shown.map(group => group.map(style));
	if (fitted.summary) items.push([theme.fg("muted", fitted.summary)]);
	const extra: string[] = [];
	if (term.limitReached) extra.push(theme.fg("warning", astGrepLimitAdvice(term.nextSkip)));
	if (term.parseErrors?.length)
		extra.push(theme.fg("warning", parseIssuesLabel(term.parseErrors, term.parseErrorsTotal)));
	const headRows = wrap(header, width);
	const tree = treeRows(theme, items, width);
	const allRows = [...headRows, ...tree, ...extra.map(row => truncate(row, width, ""))];
	if (!foldable) return { rows: allRows };
	const toggles: ToggleTarget[] = [];
	if (headRows.length > 0) toggles.push(prefixToggle(toneGlyph));
	if (!expanded && fitted.summary && tree.length > 0) {
		toggles.push({ row: headRows.length + tree.length - 1, height: 1, node, collapsed: false });
	}
	return { rows: allRows, toggles };
}

defineToolLook("ast_grep", { paint: paintAstGrep, margin: true, inset: true });
