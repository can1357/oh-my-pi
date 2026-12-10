/**
 * A request's usage in the terminal: a blank row, then the metrics (`⤵ 18K
 * ⤴ 640  💾 12K`) two spaces apart, dim, with the standard horizontal padding.
 * A step caption (`› Ran the tests`, accent marker and muted italics) takes its
 * own line between the blank row and the metrics.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import { terminalPaddingX } from "../terminal-padding";
import { STEP_CAPTION_MAX_WIDTH } from "../../../utils/caption";
import { STEP_SUMMARY_MARKER, type UsageMetric } from "../../overlays/panels/usage-row";
import { termOf } from "./common";

/** The metric strip's padded lines, without the blank row above them. */
function metricLines(node: UiNode, cx: PaintContext): string[] {
	const metrics = termOf<{ metrics: readonly UsageMetric[] }>(node).metrics ?? [];
	const theme = cx.theme;
	const strip = metrics
		.map(metric => (metric.icon ? `${theme.symbols.symbol(metric.icon)} ${metric.value}` : metric.value))
		.join("  ");
	const paddingX = terminalPaddingX();
	const pad = " ".repeat(paddingX);
	return wrap(theme.fg("dim", strip), Math.max(1, cx.width - 2 * paddingX)).map(line => pad + line);
}

defineRolePainter("row", "omp.usage.turn", (node, cx): Block => ({ rows: ["", ...metricLines(node, cx)] }));

defineRolePainter("col", "omp.usage.step", (node, cx): Block => {
	const [caption, metrics] = node.children();
	if (!caption || !metrics) return { rows: [] };
	const paddingX = terminalPaddingX();
	const pad = " ".repeat(paddingX);
	// One row whatever the pane width: painted unwrapped (the marker, its space, and a full caption), then cut
	// with an ellipsis. Measured here, not at load: this module and the row's module import each other.
	const paintWidth = Bun.stringWidth(STEP_SUMMARY_MARKER) + 1 + STEP_CAPTION_MAX_WIDTH;
	const row = cx.paint(caption, paintWidth).rows[0] ?? "";
	const captionRow = pad + truncate(row, Math.max(1, cx.width - 2 * paddingX));
	return { rows: ["", captionRow, ...metricLines(metrics, cx)] };
});
