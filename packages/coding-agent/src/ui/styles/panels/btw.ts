/** Side-answer looks: the `<inject>` card and the `/btw` sheet. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { imageRows } from "@oh-my-pi/pi-tui/term/painters/image";
import { styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { wrap } from "@oh-my-pi/pi-tui/text/width";
import type { TspTextProps } from "@oh-my-pi/pi-wire";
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

/**
 * A titled sheet (`/btw`, `/omfg`): the `term.title` (plus a copy badge) on a
 * rounded box, the body children between the head and the footer, then the
 * footer: status and hints joined by ` · ` (all in the sheet's tone when it
 * has one).
 */
export function paintSheet(node: UiNode, cx: PaintContext): Block {
	const theme = cx.theme;
	const width = cx.width;
	if (width < 4) return EMPTY_BLOCK;
	const inner = width - 4;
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
	const rows = boxRows(theme, title, content, width);
	if (!cx.images || !strip) return { rows };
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
	return { rows, fittable: true };
}

defineRolePainter("col", "omp.overlay.btw", paintSheet);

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
