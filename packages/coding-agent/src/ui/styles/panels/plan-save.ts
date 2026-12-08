/** The plan-save prompt: a `Save plan` box holding the path field and the keys. */
import { type Block, defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import { inputLine } from "@oh-my-pi/pi-tui/term/painters/prefs";
import { defineRoleWidget } from "@oh-my-pi/pi-tui/term/widgets";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { TspInputProps } from "@oh-my-pi/pi-wire";
import { bindingGlyph, boxRows, propsOf, termOf } from "./common";

defineRolePainter("col", "omp.planSave", (node, cx): Block => {
	const theme = cx.theme;
	if (cx.width < 5) return EMPTY_BLOCK;
	const inner = cx.width - 4;
	const input = node.children().find(child => child.kind === "input");
	const props = input ? propsOf<TspInputProps>(input) : {};
	const text = props.text ?? "";
	const prompt = theme.fg("dim", typeof props.prompt === "string" ? props.prompt : "");
	const room = inner - visibleWidth(prompt);
	let field: string;
	if (text === "") {
		const suggested = termOf<{ suggested: string }>(node).suggested ?? "";
		field = `${theme.style("inverse", " ")}${theme.fg("dim", truncate(suggested, Math.max(0, room - 1), theme.symbols.ellipsis))}`;
	} else field = inputLine(text, props.cursor ?? text.length, room, "");
	const hints = theme.fg(
		"dim",
		`${bindingGlyph("tui.input.submit", "enter", theme)} save · ${bindingGlyph("tui.select.cancel", "escape", theme)} cancel`,
	);
	const rows = boxRows(theme, "Save plan", [`${prompt}${field}`, hints], cx.width);
	return { rows, hits: [{ row: 0, col: 0, width: cx.width, height: rows.length, node }] };
});

defineRoleWidget("col", "omp.planSave", {
	mouse(node, mouse, _at, cx) {
		if (mouse.action === "press" && mouse.button === "left") {
			const input = node.children().find(child => child.kind === "input");
			cx.focus(input ?? node);
		}
		return true;
	},
});
