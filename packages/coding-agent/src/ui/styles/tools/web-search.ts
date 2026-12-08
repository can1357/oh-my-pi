/**
 * The `web_search` look. A pending call is one line (`⏳ Web Search: query`).
 * A response is a card (`╭─── ⌕ Web Search: Anthropic 8 sources ───╮`) with
 * the query, the answer as markdown (clamped to `maxAnswerLines` while
 * collapsed), the sources as a branch list with excerpts when there is no answer,
 * and the provider metadata, on the status background. A plain-text result
 * is a `⚠ Response` tree of its lines (six while collapsed).
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext, ToggleTarget } from "@oh-my-pi/pi-tui/term/paint";
import { renderMarkdown } from "@oh-my-pi/pi-tui/text/markdown/index";
import { replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { pluralize } from "@oh-my-pi/pi-utils";
import { PREVIEW_LIMITS } from "../../../utils/render-utils";
import type { WebSearchTerm, WebSearchTermSource } from "../../tools/web-search";
import { webLink } from "./file-common";
import {
	edgePrefixWidth,
	expandHint,
	framedToolToggles,
	type FrameSection,
	frameInner,
	frameRows,
	hangingWrap,
} from "./frame";
import { defineToolLook, isExpanded, toolProps } from "./look";

/** Query characters a pending call shows. */
const QUERY_CHARS = 80;
/** Response lines listed while collapsed. */
const RESPONSE_LINES = 6;
/** Fewest cells a source title is cut to. */
const MIN_TITLE = 12;

function moreItems(theme: Theme, count: number, noun: string): string {
	return theme.fg("muted", `${theme.symbols.ellipsis} ${count} more ${pluralize(noun, count)}`);
}

function sourceLine(cx: PaintContext, source: WebSearchTermSource, branch: string, inner: number): string {
	const theme = cx.theme;
	const domain = source.domain ? `(${source.domain})` : "";
	const age = source.age ? `${source.age} ago` : source.publishedDate;
	const suffix =
		(domain ? ` ${theme.fg("dim", domain)}` : "") +
		(age ? `${domain ? theme.fg("dim", " · ") : " "}${theme.fg("muted", age)}` : "");
	const room = Math.max(MIN_TITLE, inner - 2 - visibleWidth(suffix));
	const title = webLink(cx, theme.fg("accent", truncate(source.title, room)), source.url);
	return `${theme.fg("dim", branch)} ${title}${suffix}`;
}

function sourceRows(
	cx: PaintContext,
	sources: readonly WebSearchTermSource[],
	inner: number,
	{ expanded }: { expanded: boolean },
): { readonly rows: string[]; readonly hasHint: boolean } {
	const theme = cx.theme;
	if (sources.length === 0) return { rows: [theme.fg("muted", "No sources returned")], hasHint: false };

	const shown = expanded ? sources.length : Math.min(sources.length, PREVIEW_LIMITS.COLLAPSED_ITEMS);
	const branch = theme.symbols.symbol("tree.branch");
	const end = theme.symbols.symbol("tree.last");
	const vertical = theme.symbols.symbol("tree.vertical");
	const rows: string[] = [];
	for (let i = 0; i < shown; i++) {
		const source = sources[i]!;
		const last = i === sources.length - 1;
		const mark = last ? end : branch;
		rows.push(sourceLine(cx, source, mark, inner));
		if (!source.excerpt) continue;
		const indentWidth = visibleWidth(mark) + 1;
		const indent = last
			? " ".repeat(indentWidth)
			: `${theme.fg("dim", vertical)}${" ".repeat(Math.max(1, indentWidth - visibleWidth(vertical)))}`;
		const limit = expanded ? source.excerpt.length : 1;
		const room = Math.max(0, inner - visibleWidth(indent));
		for (let j = 0; j < limit; j++) rows.push(`${indent}${theme.fg("dim", truncate(source.excerpt[j]!, room))}`);
	}
	const hidden = sources.length - shown;
	if (hidden > 0) rows.push(`${theme.fg("dim", end)} ${moreItems(theme, hidden, "source")}`);
	return { rows, hasHint: hidden > 0 };
}

function paintCall(node: UiNode, cx: PaintContext, term: WebSearchTerm, foldable: boolean, expanded: boolean): Block {
	const theme = cx.theme;
	const glyph = theme.fg("muted", theme.symbols.symbol("status.pending"));
	let head = `${glyph} ${theme.fg("accent", "Web Search")}`;
	if (term.query) head += `: ${theme.fg("muted", truncate(replaceTabs(term.query), QUERY_CHARS))}`;
	const rows = wrap(head, cx.width);
	return {
		rows,
		...(foldable && rows.length > 0
			? {
					toggles: [{ row: 0, height: 1, col: 0, width: visibleWidth(`${glyph} `), node, collapsed: expanded }],
				}
			: {}),
	};
}

function paintLines(
	node: UiNode,
	cx: PaintContext,
	lines: readonly string[],
	expanded: boolean,
	foldable: boolean,
): Block {
	const theme = cx.theme;
	const hidden = expanded ? 0 : Math.max(0, lines.length - RESPONSE_LINES);
	const glyph = theme.fg("warning", theme.symbols.symbol("status.warning"));
	let head = `${glyph} ${theme.fg("dim", "Response")}`;
	if (hidden > 0) head += expandHint(theme);
	const rows = wrap(head, cx.width);
	const toggles: ToggleTarget[] = [];
	if (foldable && rows.length > 0) {
		toggles.push({ row: 0, height: 1, col: 0, width: visibleWidth(`${glyph} `), node, collapsed: expanded });
	}
	const item = (last: boolean, text: string) =>
		hangingWrap(
			` ${theme.fg("dim", theme.symbols.symbol(last ? "tree.last" : "tree.branch"))} `,
			last ? "    " : ` ${theme.fg("dim", theme.symbols.symbol("tree.vertical"))}  `,
			text,
			cx.width,
		);
	if (lines.length === 0)
		return {
			rows: [...rows, ...item(true, theme.fg("muted", "No response data"))],
			...(foldable ? { toggles } : {}),
		};
	const shown = lines.slice(0, lines.length - hidden);
	shown.forEach((line, i) => {
		rows.push(...item(hidden === 0 && i === shown.length - 1, theme.fg("dim", replaceTabs(line.trimEnd()))));
	});
	if (hidden > 0) {
		const hintStart = rows.length;
		rows.push(...item(true, theme.fg("muted", `${theme.symbols.ellipsis} ${hidden} more lines`)));
		if (foldable) toggles.push({ row: hintStart, height: rows.length - hintStart, node, collapsed: false });
	}
	return { rows, ...(foldable ? { toggles } : {}) };
}

function paintWebSearch(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = (props.term ?? { look: "web_search" }) as WebSearchTerm;
	const theme = cx.theme;
	const expanded = isExpanded(props);
	const foldable = props.collapsible === true || props.term?.foldable === true;
	if (!term.result) return paintCall(node, cx, term, foldable, expanded);
	if (term.lines) return paintLines(node, cx, term.lines, expanded, foldable);
	const tone = term.error !== undefined ? "error" : props.tone === "warning" ? "warning" : "success";
	const glyph =
		tone === "error"
			? theme.fg("error", theme.symbols.symbol("status.error"))
			: tone === "warning"
				? theme.fg("warning", theme.symbols.symbol("status.warning"))
				: theme.fg("accent", theme.symbols.symbol("tool.webSearch"));
	let head = `${glyph} ${theme.fg("accent", "Web Search")}: ${theme.fg("muted", term.provider ?? "")}`;
	if (term.sourceCount !== undefined) head += ` ${theme.fg("dim", `${term.sourceCount} sources`)}`;
	const inner = frameInner(cx.width);
	const sections: FrameSection[] = [];
	if (term.error !== undefined) sections.push({ lines: [theme.fg("error", `Error: ${term.error}`)] });
	else {
		sections.push({
			lines: [`${theme.fg("muted", "Query:")} ${replaceTabs(term.query ?? "")}`],
		});
		if (term.answer) {
			let answer = renderMarkdown(term.answer, Math.max(1, inner), { theme }).map(row => row.trimEnd());
			const max = term.maxAnswerLines;
			let hasAnswerHint = false;
			if (!expanded && max !== undefined && answer.length > max) {
				const hidden = answer.length - max;
				answer = [...answer.slice(0, max), theme.fg("muted", `${theme.symbols.ellipsis} ${hidden} more lines`)];
				hasAnswerHint = true;
			}
			sections.push({
				label: "Answer",
				lines: answer,
				...(hasAnswerHint
					? { tags: answer.map((_, i) => (i === answer.length - 1 ? "expand-hint" : undefined)) }
					: {}),
			});
		} else if (term.fallback) {
			const shown = expanded ? term.fallback : term.fallback.slice(0, PREVIEW_LIMITS.OUTPUT_COLLAPSED);
			const lines = shown.map(line => theme.fg("dim", truncate(line, inner)));
			const hidden = term.fallback.length - shown.length;
			if (hidden > 0) lines.push(moreItems(theme, hidden, "line"));
			sections.push({
				label: "Answer",
				lines,
				...(hidden > 0 ? { tags: lines.map((_, i) => (i === lines.length - 1 ? "expand-hint" : undefined)) } : {}),
			});
		}
		const sources = sourceRows(cx, term.sources ?? [], inner, { expanded });
		sections.push({
			label: "Sources",
			lines: sources.rows,
			...(sources.hasHint
				? { tags: sources.rows.map((_, i) => (i === sources.rows.length - 1 ? "expand-hint" : undefined)) }
				: {}),
		});
		const meta: string[] = [];
		if (term.providerLine) meta.push(`${theme.fg("muted", "Provider:")} ${term.providerLine}`);
		if (term.usage) meta.push(`${theme.fg("muted", "Usage:")} ${term.usage}`);
		if (meta.length > 0) sections.push({ label: "Metadata", lines: meta });
	}
	const border = tone === "success" ? "dim" : tone;
	const bg = tone === "error" ? "toolErrorBg" : tone === "warning" ? "toolPendingBg" : "toolSuccessBg";
	const rowTags: (string | undefined)[] = [];
	const rows = frameRows(theme, cx.width, { head, sections, border, bg }, rowTags);
	return {
		rows,
		...(foldable
			? {
					toggles: framedToolToggles(node, rows, {
						foldable,
						expanded,
						headWidth: edgePrefixWidth(theme, glyph),
						rowTags,
					}),
				}
			: {}),
	};
}

defineToolLook("web_search", { paint: paintWebSearch, margin: true });
