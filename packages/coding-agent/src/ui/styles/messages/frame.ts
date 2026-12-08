/**
 * Framed extension and hook messages (`card` roles `omp.custom`,
 * `omp.custom.delegation`, `omp.hook`): a rounded outline in the border
 * color around a `customMessageBg` fill, one row and one cell of padding
 * inside; the bold `customMessageLabel` type tag (with its glyph) and a blank
 * row, then the body as Markdown in `customMessageText`, folded to its first
 * lines and a `…` row while collapsed.
 *
 * An extension renderer's nodes (`col` with the same roles) are drawn one
 * cell in from the left, like other transcript text; a rows object (`canvas`)
 * keeps the full width, flush at the left edge.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext, type ToggleTarget } from "@oh-my-pi/pi-tui/term/paint";
import { stack } from "@oh-my-pi/pi-tui/term/painters/layout";
import { renderMarkdownFrame } from "@oh-my-pi/pi-tui/text/markdown/index";
import { replaceTabs, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { fillRow, propsOf, termOf } from "./fill";

interface FrameTerm {
	glyph?: string;
	icon?: string;
	tag: string;
	border: string;
	collapseAfterLines?: number;
}

/** Rows of `content` inside a rounded outline in `border` around a `bg` fill with one cell of padding. */
export function outlinedRows(
	theme: Theme,
	content: readonly string[],
	width: number,
	border: string,
	bg: string,
): string[] {
	const box = theme.symbols.box;
	const inner = Math.max(0, width - 2);
	const edge = theme.fg(border, box.vertical);
	return [
		theme.fg(border, `${box.topLeft}${box.horizontal.repeat(inner)}${box.topRight}`),
		...content.map(row => `${edge}${fillRow(theme, bg, row === "" ? "" : ` ${row}`, inner)}${edge}`),
		theme.fg(border, `${box.bottomLeft}${box.horizontal.repeat(inner)}${box.bottomRight}`),
	];
}

function paintFrameCard(node: UiNode, cx: PaintContext): Block {
	const theme = cx.theme;
	const props = propsOf<{ head: unknown; collapsible?: boolean; collapsed?: boolean }>(node);
	const term = termOf<FrameTerm>(node);
	const contentWidth = Math.max(1, cx.width - 4);
	const content: string[] = [""];
	let tagStart: number | undefined;
	let tagHeight = 0;
	let tagGlyphWidth: number | undefined;
	if (props.head !== undefined) {
		const glyph = term.glyph ?? (term.icon ? theme.symbols.icon(term.icon) : "");
		const tag = glyph ? `${glyph} ${term.tag ?? ""}` : (term.tag ?? "");
		const tagLines = wrap(theme.fg("customMessageLabel", `\x1b[1m${tag}\x1b[22m`), contentWidth);
		tagStart = content.length;
		tagHeight = tagLines.length;
		if (glyph) tagGlyphWidth = 2 + visibleWidth(`${glyph} `);
		content.push(...tagLines, "");
	}
	const body = node.children().find(child => child.kind === "md");
	let text = body ? (propsOf<{ text: string }>(body).text ?? "") : "";
	const fold = term.collapseAfterLines;
	let folded = false;
	if (fold !== undefined && props.collapsed === true) {
		const lines = text.split("\n");
		folded = lines.length > fold;
		if (folded) text = lines.slice(0, fold).join("\n");
	}
	const { rows } = renderMarkdownFrame(replaceTabs(text), contentWidth, {
		theme,
		textStyle: "customMessageText",
		hyperlinks: cx.hyperlinks,
	});
	content.push(...rows);
	let ellipsisRow: number | undefined;
	if (folded) {
		ellipsisRow = content.length;
		content.push("…");
	}
	content.push("");
	const outlined = outlinedRows(theme, content, cx.width, term.border ?? "borderMuted", "customMessageBg");
	if (props.collapsible !== true) return { rows: outlined };
	const collapsed = props.collapsed === true;
	const toggles: ToggleTarget[] = [];
	if (outlined.length > 0) {
		toggles.push({ row: 0, height: 1, node, collapsed: !collapsed });
		if (tagStart !== undefined && tagHeight > 0) {
			toggles.push({
				row: 1 + tagStart,
				height: 1,
				...(tagGlyphWidth === undefined ? {} : { col: 0, width: tagGlyphWidth }),
				node,
				collapsed: !collapsed,
			});
		}
		if (collapsed) {
			if (ellipsisRow !== undefined) toggles.push({ row: 1 + ellipsisRow, height: 1, node, collapsed: false });
			if (outlined.length > 1) toggles.push({ row: outlined.length - 1, height: 1, node, collapsed: false });
		}
	}
	return { rows: outlined, toggles };
}

function paintFrameCustom(node: UiNode, cx: PaintContext): Block {
	const inner = Math.max(1, cx.width - 2);
	const block = stack(
		node.children().map(child => {
			// A rows object owns its columns, as the old frame drew its component.
			if (child.kind === "canvas") return cx.paint(child, cx.width);
			const painted = cx.paint(child, inner);
			return {
				...painted,
				rows: painted.rows.map(row => (row === "" ? row : ` ${row}`)),
				...(painted.toggles !== undefined
					? {
							toggles: painted.toggles.map(target => ({
								...target,
								...(target.col === undefined ? {} : { col: target.col + 1 }),
							})),
						}
					: {}),
			};
		}),
		0,
	);
	return {
		rows: block.rows,
		...(block.toggles !== undefined ? { toggles: block.toggles } : {}),
	};
}

for (const role of ["omp.custom", "omp.custom.delegation", "omp.hook"]) {
	defineRolePainter("card", role, paintFrameCard);
	defineRolePainter("col", role, paintFrameCustom);
}
