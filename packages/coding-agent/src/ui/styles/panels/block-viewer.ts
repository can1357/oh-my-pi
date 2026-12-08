/** Terminal look and mouse wheel widget for the fullscreen block viewer (`omp.blockViewer`). */
import { type Block, defineRolePainter, EMPTY_BLOCK, type Hit } from "@oh-my-pi/pi-tui/term/paint";
import { defineRoleWidget, nodeState } from "@oh-my-pi/pi-tui/term/widgets";
import { singleLine, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { padTo, replaceTabs, truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { rule, termOf } from "./common";

export interface BlockViewerScroll {
	readonly epoch: number;
	readonly anchor: "top" | "bottom";
	readonly lines: number;
	readonly pages: number;
}

export type BlockViewerTerm = {
	readonly title: string;
	readonly scroll: BlockViewerScroll;
	readonly copied: boolean;
};

interface ViewerScrollState {
	start: number;
	epoch: number;
	lines: number;
	pages: number;
}

const CHROME_ROWS = 4;
const BLOCK_VIEWER_SCROLL_STATE = "omp.blockViewer.scroll";

const DEFAULT_SCROLL: BlockViewerScroll = { epoch: 0, anchor: "top", lines: 0, pages: 0 };

defineRolePainter("col", "omp.blockViewer", (node, cx): Block => {
	const theme = cx.theme;
	const width = cx.width;
	const height = cx.height ?? 24;
	if (width < 10 || height < 5) return EMPTY_BLOCK;
	const term = termOf<BlockViewerTerm>(node);
	const scroll = term.scroll ?? DEFAULT_SCROLL;
	const body = node.children().find(child => child.key() === "body");
	const viewport = Math.max(1, height - CHROME_ROWS);
	const innerWidth = Math.max(1, width - 2);
	let paintedRows = body ? [...cx.paint(body, innerWidth).rows] : [];
	const overflow = paintedRows.length > viewport;
	const page = Math.max(1, viewport - 1);
	const scrollState = nodeState<ViewerScrollState>(node, BLOCK_VIEWER_SCROLL_STATE, () => ({
		start: 0,
		epoch: 0,
		lines: 0,
		pages: 0,
	})).peek();

	let maxOffset = 0;
	let start = 0;
	if (overflow) {
		paintedRows = body ? [...cx.paint(body, Math.max(1, innerWidth - 1)).rows] : [];
		const total = paintedRows.length;
		maxOffset = Math.max(0, total - viewport);
		if (scroll.epoch !== scrollState.epoch) {
			const base = scroll.anchor === "bottom" ? maxOffset : 0;
			start = Math.max(0, Math.min(base + scroll.lines + scroll.pages * page, maxOffset));
		} else {
			const base = Math.max(0, Math.min(scrollState.start, maxOffset));
			const delta = scroll.lines - scrollState.lines + (scroll.pages - scrollState.pages) * page;
			start = Math.max(0, Math.min(base + delta, maxOffset));
		}
		scrollState.start = start;
		scrollState.epoch = scroll.epoch;
		scrollState.lines = scroll.lines;
		scrollState.pages = scroll.pages;
		const thumb = Math.max(1, Math.min(viewport - 1, Math.floor((viewport * viewport) / total)));
		const travel = Math.max(1, viewport - thumb);
		const at = maxOffset > 0 ? Math.round((start / maxOffset) * travel) : 0;
		const contentWidth = Math.max(1, innerWidth - 1);
		paintedRows = paintedRows.slice(start, start + viewport).map((row, i) => {
			const bar = i >= at && i < at + thumb ? theme.fg("accent", "┃") : theme.fg("dim", "│");
			return ` ${padTo(truncate(replaceTabs(row), contentWidth, ""), contentWidth)} ${bar}`;
		});
	} else {
		scrollState.start = 0;
		scrollState.epoch = scroll.epoch;
		scrollState.lines = scroll.lines;
		scrollState.pages = scroll.pages;
		paintedRows = paintedRows.map(row => ` ${padTo(truncate(replaceTabs(row), innerWidth, ""), innerWidth)}`);
	}
	while (paintedRows.length < viewport) paintedRows.push("");

	const hover = cx.hovered(node)?.act;
	const fullCopy = term.copied ? "[Copied]" : "[Copy]";
	const fullClose = "[Close]";
	const fullControlsWidth = visibleWidth(fullCopy) + 1 + visibleWidth(fullClose);
	const useCompactControls = fullControlsWidth > width;
	const copyLabel = useCompactControls ? (term.copied ? "[✓]" : "[c]") : fullCopy;
	const closeLabel = useCompactControls ? "[×]" : fullClose;
	const copyWidth = visibleWidth(copyLabel);
	const closeWidth = visibleWidth(closeLabel);
	const controlsWidth = copyWidth + 1 + closeWidth;
	const copyStyled = hover === "copy" || term.copied ? theme.fg("accent", copyLabel) : theme.fg("muted", copyLabel);
	const closeStyled = hover === "close" ? theme.fg("accent", closeLabel) : theme.fg("muted", closeLabel);
	const controls = `${copyStyled} ${closeStyled}`;

	const totalLines = overflow ? maxOffset + viewport : paintedRows.length;
	const rangeInfo = overflow ? ` · ${start + 1}-${Math.min(totalLines, start + viewport)}/${totalLines}` : "";
	const rawTitle = `${singleLine(stripControl(term.title ?? "Block"))}${rangeInfo}`;
	const padX = width >= controlsWidth + 2 ? 1 : 0;
	const availForTitleAndGap = Math.max(0, width - padX * 2 - controlsWidth);
	let leftPrefix: string;
	if (availForTitleAndGap >= 2) {
		const titleBudget = availForTitleAndGap - 1;
		const titleText = theme.style("strong", theme.fg("accent", truncate(rawTitle, titleBudget)));
		const gap = Math.max(1, availForTitleAndGap - visibleWidth(titleText));
		leftPrefix = `${" ".repeat(padX)}${titleText}${" ".repeat(gap)}`;
	} else {
		leftPrefix = " ".repeat(padX + availForTitleAndGap);
	}
	const copyCol = visibleWidth(leftPrefix);
	const closeCol = copyCol + copyWidth + 1;
	const headerRow = `${leftPrefix}${controls}${" ".repeat(padX)}`;

	const hits: Hit[] = [
		{ row: 2, col: 0, width, height: viewport, node, item: "body" },
		{ row: 0, col: copyCol, width: copyWidth, height: 1, node, act: "copy" },
		{ row: 0, col: closeCol, width: closeWidth, height: 1, node, act: "close" },
	];

	const hint = truncate(
		` ${theme.fg("dim", `${overflow ? "↑/↓ PgUp/PgDn wheel scroll · " : ""}c copy · Esc close`)}`,
		width,
		"",
	);
	return {
		rows: [
			headerRow,
			rule(theme, "borderMuted", width),
			...paintedRows,
			rule(theme, "borderMuted", width),
			hint,
		].slice(0, height),
		hits,
	};
});

defineRoleWidget("col", "omp.blockViewer", {
	mouse(_node, mouse, _at, cx) {
		if (mouse.action !== "press") return false;
		if (mouse.button === "wheel-up" || mouse.button === "wheel-down") {
			const delta = (mouse.button === "wheel-up" ? -3 : 3) * (mouse.mods.includes("alt") ? 5 : 1);
			cx.emit({ type: "action", key: cx.keypath, act: "scroll", value: String(delta), mods: mouse.mods });
			return true;
		}
		return false;
	},
});
