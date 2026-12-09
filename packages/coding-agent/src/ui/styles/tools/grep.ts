/**
 * The `grep` look: a head line (`🔍 Grep: needle in src 2 matches · 2 files`)
 * and a branch tree of the matched files, each its path and its match rows
 * (`*12│code`, highlighted by the file's language). Collapsed drops context
 * rows and fits the tree to a few rows, ending in `… N more matches`;
 * missing/binary notes follow in the warning color.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext, ToggleTarget } from "@oh-my-pi/pi-tui/term/paint";
import { highlightCode, supportsLanguage } from "@oh-my-pi/pi-tui/text/highlight";
import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import { replaceTabs, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { type GrepGroup, type GrepTerm, parseGrepOutput } from "../../tools/grep";
import { hangingWrap } from "./frame";
import { groupedLink } from "./grouped-output";
import { defineToolLook, isExpanded, toolProps } from "./look";
import { moreItem, pathText, type SearchHead, searchGlyph, searchHeadRows, type TreeItem, treeRows } from "./search";

/** Rows of output (tree rows, notes, the summary) shown collapsed / expanded. */
const COLLAPSED_ROWS = 6;
const EXPANDED_ROWS = 24;
/** Context rows kept above the first match when an oversized expanded file starts at it. */
const MATCH_LEAD_ROWS = 2;

/** Paint admitted rows. Hidden predecessors in the same source run still set lexer state. */
function groupItem(cx: PaintContext, term: GrepTerm, group: GrepGroup, shown: readonly number[]): string[] {
	const { theme } = cx;
	const { lines } = group;
	const owner = group.path ?? term.links?.scope ?? term.headerlessFile;
	const lang = languageFromPath(group.path ?? term.headerlessFile ?? "");
	const highlight = lang && supportsLanguage(lang);
	const rows = group.path ? [groupedLink(cx, term.links, owner, pathText(theme, group.path))] : [];
	for (let i = 0; i < shown.length;) {
		const index = shown[i]!;
		let first = index;
		let last = index;
		let end = i + 1;
		let code: string[] | undefined;
		if (highlight) {
			while (first > 0 && lines[first - 1]!.line + 1 === lines[first]!.line) first--;
			for (let j = index + 1; end < shown.length && lines[j]!.line === lines[j - 1]!.line + 1; j++) {
				if (j === shown[end]) {
					last = j;
					end++;
				}
			}
			let source = lines[first]!.text;
			for (let j = first + 1; j <= last; j++) source += `\n${lines[j]!.text}`;
			code = highlightCode(source, lang, theme);
		}
		for (; i < end; i++) {
			const j = shown[i]!;
			const line = lines[j]!;
			const text = code?.[j - first] ?? theme.fg("muted", line.text);
			rows.push(groupedLink(cx, term.links, owner, theme.fg("muted", line.prefix) + replaceTabs(text), line.line));
		}
	}
	return rows;
}

function paintGrep(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = (props.term ?? { look: "grep" }) as GrepTerm;
	const theme = cx.theme;
	const expanded = isExpanded(props);
	const foldable = props.collapsible === true || props.term?.foldable === true;
	if (term.empty) {
		const rows = wrap(
			`${theme.fg("warning", theme.symbols.symbol("status.warning"))} ${theme.fg("muted", term.empty)}`,
			cx.width,
		);
		return {
			rows,
			...(foldable && rows.length > 0
				? {
						toggles: [
							{
								row: 0,
								height: 1,
								col: 0,
								width: visibleWidth(`${theme.symbols.symbol("status.warning")} `),
								node,
								collapsed: expanded,
							},
						],
					}
				: {}),
		};
	}
	const isResult = term.error !== undefined || term.output !== undefined || term.detailed === true;
	const truncated = props.badges?.some(badge => badge.text === "truncated") ?? false;
	const meta: string[] = [];
	const plain = !term.detailed ? term.output?.split("\n").filter(line => line.trim() !== "") : undefined;
	if (term.detailed && term.matchCount === 0) meta.push(theme.fg("warning", "0 matches"));
	else if (plain) meta.push(`${plain.length} items`);
	else if (term.detailed)
		for (const fact of props.meta ?? []) if (typeof fact === "string" && !fact.startsWith("in ")) meta.push(fact);
	if (truncated) meta.push(theme.fg("warning", "truncated"));
	const head: SearchHead = {
		glyph:
			term.error !== undefined
				? "error"
				: props.tone === "warning" || truncated
					? "warning"
					: isResult
						? "search"
						: "pending",
		title: props.title,
		target: props.target,
		scope: term.scope,
		...(term.scopeLink ? { scopeLink: term.scopeLink } : {}),
		meta,
	};
	const rows = searchHeadRows(cx, head);
	const heading = rows.length;
	const headPrefixWidth = visibleWidth(`${searchGlyph(theme, head.glyph)} `);
	const finish = (allRows: string[], moreRow?: number): Block => {
		if (!foldable) return { rows: allRows, heading };
		const toggles: ToggleTarget[] = [];
		if (heading > 0) {
			toggles.push({ row: 0, height: 1, col: 0, width: headPrefixWidth, node, collapsed: expanded });
		}
		if (!expanded && moreRow !== undefined && moreRow >= heading && moreRow < allRows.length) {
			toggles.push({ row: moreRow, height: 1, node, collapsed: false });
		}
		return { rows: allRows, heading, toggles };
	};
	if (term.error !== undefined) {
		rows.push(...hangingWrap("  ", "  ", theme.fg("error", term.error), cx.width));
		return finish(rows);
	}
	const notes = term.notes ?? [];
	const noteRows = notes.flatMap(note => wrap(theme.fg("warning", note), cx.width));
	if (term.output === undefined) return finish([...rows, ...noteRows]);
	if (plain) {
		const count = !expanded && plain.length > COLLAPSED_ROWS ? COLLAPSED_ROWS - 1 : plain.length;
		const shown: TreeItem[] = [];
		for (let i = 0; i < count; i++) shown.push([theme.fg("muted", replaceTabs(plain[i]!))]);
		const hasMore = count < plain.length;
		if (hasMore) shown.push(moreItem(theme, plain.length - count, "items"));
		const tree = treeRows(theme, shown, cx.width);
		return finish([...rows, ...tree], hasMore && tree.length > 0 ? rows.length + tree.length - 1 : undefined);
	}
	const groups = parseGrepOutput(term.output);
	const marked = groups.some(group => group.lines.some(line => line.match));
	const budget = Math.max(0, (expanded ? EXPANDED_ROWS : COLLAPSED_ROWS) - notes.length);
	const total = term.matchCount ?? 0;
	const items: TreeItem[] = [];
	let used = 0;
	let shownMatches = 0;
	let shownLines = 0;
	let i = 0;
	for (; i < groups.length; i++) {
		const group = groups[i]!;
		const { lines } = group;
		const matches = marked ? lines.reduce((n, line) => n + Number(line.match), 0) : lines.length;
		const compact = !expanded && marked;
		const count = compact ? matches : lines.length;
		const more = i < groups.length - 1 || shownMatches + matches < total;
		const room = budget - used - Number(Boolean(group.path));
		let take = count;
		let start = 0;
		if (count + Number(more) > room) {
			if (!expanded || items.length || room <= 1) break;
			take = room - 1;
			// Long leading context must not crowd the first match out of the preview.
			const firstMatch = lines.findIndex(line => line.match);
			if (firstMatch >= take) {
				const lead = Math.min(MATCH_LEAD_ROWS, take - 1);
				start = Math.max(0, Math.min(firstMatch - lead, count - take));
			}
		}
		const shown: number[] = [];
		for (let j = start; j < lines.length && shown.length < take; j++) {
			if (compact && !lines[j]!.match) continue;
			shown.push(j);
			if (!marked || lines[j]!.match) shownMatches++;
		}
		shownLines += shown.length;
		const item = groupItem(cx, term, group, shown);
		items.push(item);
		used += item.length;
		if (take < count) break;
	}
	const hasMoreMatches = shownMatches < total;
	if (hasMoreMatches)
		items.push(moreItem(theme, total - shownMatches, total - shownMatches === 1 ? "match" : "matches"));
	else if (expanded && i < groups.length) {
		// All matches fit, but some context did not; file headers are not source lines.
		const hidden = groups.reduce((n, group) => n + group.lines.length, 0) - shownLines;
		items.push(moreItem(theme, hidden, hidden === 1 ? "line" : "lines"));
	}
	const tree = treeRows(theme, items, cx.width);
	return finish(
		[...rows, ...tree, ...noteRows],
		!expanded && hasMoreMatches && tree.length > 0 ? rows.length + tree.length - 1 : undefined,
	);
}

defineToolLook("grep", { paint: paintGrep, margin: true, inset: true });
