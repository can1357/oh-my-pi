/** Side-answer looks: the `<inject>` card and the `/btw` sheet. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { imageRows } from "@oh-my-pi/pi-tui/term/painters/image";
import { styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import { defineRoleWidget } from "@oh-my-pi/pi-tui/term/widgets";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { padTo, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { TspTextProps } from "@oh-my-pi/pi-wire";
import { hoverDangerHighlight } from "../hover";
import { boxRows, hintText, plainText, propsOf, roleOf, termOf } from "./common";

defineRolePainter("card", "omp.btw.inject", (node, cx): Block => {
	const theme = cx.theme;
	const sent = (node.props() as { tone?: string }).tone === "success";
	const color = sent ? "success" : "customMessageLabel";
	const prefix = `${theme.fg(color, "▎")} ${theme.style("strong", sent ? "➤" : " ")} `;
	const children = node.children();
	const rows: string[] = [];
	const width = Math.max(1, cx.width - 4);
	children.forEach((child, index) => {
		const props = propsOf<TspTextProps>(child);
		if (index === children.length - 1) {
			const label = plainText(props.spans ?? props.text).replace(/^➤ /, "");
			rows.push(`${prefix}${theme.fg(color, label)}`);
			return;
		}
		const lines = wrap(props.text ?? "", width);
		if (lines.length === 0) rows.push(prefix);
		for (const line of lines) rows.push(`${prefix}${line}`);
	});
	return { rows };
});

/** Terminal facts of the `/btw` sheet. */
interface BtwSheetTerm {
	readonly title: string;
	readonly copied?: boolean;
}

const TONE_COLORS: Readonly<Record<string, string>> = { success: "success", warning: "warning", error: "error" };

function sheetContent(
	node: UiNode,
	cx: PaintContext,
	inner: number,
): { readonly content: string[]; readonly title: string; readonly strip: UiNode | undefined } {
	const theme = cx.theme;
	const term = termOf<BtwSheetTerm>(node);
	const content: string[] = [""];
	const children = node.children();
	// Graphics need whole rows outside the box, as in a regular user message.
	const strip = children[1] && roleOf(children[1]) === "omp.user.images" ? children[1] : undefined;
	for (const [index, child] of children.slice(strip ? 2 : 1, -1).entries()) {
		const rows = cx.paint(child, inner).rows;
		if (index > 0) content.push("");
		// An empty text still takes its row.
		content.push(...(rows.length === 0 && child.kind === "text" ? [""] : rows));
	}
	const footer = children.at(-1);
	if (footer && children.length > 1) {
		if (content.length > 1) content.push("");
		content.push(...wrap(footerText(node, footer, theme), inner));
	}
	const title = `${(term.title ?? "").replace(/[\r\n]+/g, " ")}${term.copied ? " ✓ Copied" : ""}`;
	return { content, title, strip };
}

function appendSheetImages(rows: string[], strip: UiNode | undefined, cx: PaintContext): boolean {
	if (!cx.images || !strip) return false;
	// The dock fixes our height after reserving the composer and other controls.
	// Share the space below the box, including a blank row before each picture.
	const pictures = strip.children();
	for (const [index, image] of pictures.entries()) {
		const room = cx.height === undefined ? undefined : cx.height - rows.length;
		if (room !== undefined && room < 2) break;
		const height = room === undefined ? undefined : Math.max(1, Math.floor(room / (pictures.length - index)) - 1);
		const area: PaintContext = height === undefined ? cx : Object.create(cx, { height: { value: height } });
		const preview = imageRows(image, area, "");
		if (preview && preview.state !== "fallback") rows.push("", ...preview.rows);
	}
	return true;
}

/**
 * A titled sheet (`/btw`, `/omfg`, `/cleanse`): the `term.title` (plus a copy badge) on a
 * rounded box, the body children between the head and the footer, then the
 * footer: status and hints joined by ` · ` (all in the sheet's tone when it
 * has one).
 */
export function paintSheet(node: UiNode, cx: PaintContext): Block {
	const width = cx.width;
	if (width < 4) return EMPTY_BLOCK;
	const { content, title, strip } = sheetContent(node, cx, width - 4);
	const rows = boxRows(cx.theme, title, content, width);
	return appendSheetImages(rows, strip, cx) ? { rows, fittable: true } : { rows };
}

/** Interactive `/btw` sheet: focus-aware border, top-right `[×]` close button, and click shield when pointer tracking is active. */
function paintBtwSheet(node: UiNode, cx: PaintContext): Block {
	if (!cx.pointer) return paintSheet(node, cx);
	const theme = cx.theme;
	const width = cx.width;
	if (width < 4) return EMPTY_BLOCK;
	const inner = width - 4;
	const { content, title, strip } = sheetContent(node, cx, inner);
	const borderColor = cx.focused(node) ? "borderAccent" : "border";
	const box = theme.symbols.box;
	const edge = (text: string): string => theme.fg(borderColor, text);
	const closeLabel = theme.symbols.preset === "ascii" ? "[x]" : "[×]";
	const closeWidth = visibleWidth(closeLabel);
	const showClose = width >= closeWidth + 7;
	const titleBudget = showClose ? Math.max(0, inner - closeWidth - 3) : inner;
	const label = title === "" || titleBudget === 0 ? "" : truncate(` ${title} `, titleBudget, theme.symbols.ellipsis);
	const labelWidth = visibleWidth(label);
	const closeHovered = cx.hovered(node)?.act === "btw.close";
	let top: string;
	let closeCol: number | undefined;
	if (showClose) {
		const fill = Math.max(0, width - 3 - labelWidth - closeWidth - 3);
		closeCol = 2 + labelWidth + fill + 1;
		const closeText = closeHovered ? hoverDangerHighlight(theme, closeLabel) : theme.fg("dim", closeLabel);
		top =
			`${edge(`${box.topLeft}${box.horizontal}`)}` +
			`${label && theme.style("strong", theme.fg("accent", label))}` +
			`${edge(box.horizontal.repeat(fill))}` +
			` ${closeText} ` +
			`${edge(`${box.horizontal}${box.topRight}`)}`;
	} else {
		const fill = Math.max(0, width - 3 - labelWidth);
		top =
			`${edge(`${box.topLeft}${box.horizontal}`)}` +
			`${label && theme.style("strong", theme.fg("accent", label))}` +
			`${edge(`${box.horizontal.repeat(fill)}${box.topRight}`)}`;
	}
	const rows = [top];
	for (const row of content)
		rows.push(`${edge(box.vertical)} ${padTo(truncate(row, inner, ""), inner)} ${edge(box.vertical)}`);
	rows.push(edge(`${box.bottomLeft}${box.horizontal.repeat(Math.max(0, width - 2))}${box.bottomRight}`));
	const fittable = appendSheetImages(rows, strip, cx);
	const hits: Hit[] = [{ row: 0, col: 0, width, height: rows.length, node, item: "body", act: "btw.focus" }];
	if (closeCol !== undefined) {
		hits.push({ row: 0, col: closeCol, width: closeWidth, height: 1, node, item: "close", act: "btw.close" });
	}
	return fittable ? { rows, hits, fittable: true } : { rows, hits };
}

defineRolePainter("col", "omp.overlay.btw", paintBtwSheet);

defineRoleWidget("col", "omp.overlay.btw", {
	mouse(node, mouse, _at, cx, hit) {
		if (mouse.action !== "press") return false;
		if (mouse.button === "wheel-up" || mouse.button === "wheel-down") return false;
		if (mouse.button === "left") {
			if (hit.act === "btw.close") {
				cx.emit({ type: "action", key: cx.keypath, act: "btw.close", mods: mouse.mods });
				return true;
			}
			if (node.handlers.onFocus) {
				cx.emit({ type: "focus", key: cx.keypath });
			} else {
				cx.focus(node);
			}
			return true;
		}
		// Absorb non-left presses inside the panel so clicks never pass through to underlying regions.
		return true;
	},
});

function footerText(sheet: UiNode, footer: UiNode, theme: Theme): string {
	if (footer.kind === "text") return styledText(theme, propsOf<TspTextProps>(footer).spans);
	if (roleOf(footer) === "omp.overlay.hints") return theme.fg("muted", hintText(footer, " · "));
	const [status, hints] = footer.children();
	const statusProps = status ? propsOf<TspTextProps>(status) : {};
	const hintLine = hints ? ` · ${hintText(hints, " · ")}` : "";
	const tone = TONE_COLORS[(sheet.props() as { tone?: string }).tone ?? ""];
	if (tone) return theme.fg(tone, `${plainText(statusProps.spans)}${hintLine}`);
	return `${styledText(theme, statusProps.spans)}${theme.fg("muted", hintLine)}`;
}
