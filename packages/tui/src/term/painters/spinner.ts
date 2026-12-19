/**
 * `spinner`: a frame picked from the terminal clock at the environment's
 * spinner cadence, then its label. Reading `cx.now()` makes the animation
 * tick repaint it; a still cadence (0) draws the first frame.
 */
import type { TspSpinnerProps, TspTone } from "@oh-my-pi/pi-wire";
import { TONE_COLORS } from "../../theme/theme";
import { definePainter, type PaintContext } from "../paint";
import { lineBlock } from "./badge";
import { styledText } from "./layout";

/** `orbit` is a ring with a dot circling it natively; here an arc travelling around the cell. */
const SPINNER_STYLES: Readonly<Record<string, readonly string[]>> = {
	braille: ["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷"],
	starburst: ["✶", "✸", "✹", "✺", "✹", "✸"],
	orbit: ["◜", "◠", "◝", "◞", "◡", "◟"],
};

/**
 * Index of the frame a `count`-frame spinner shows now, at `cx.spinnerInterval`. Still spinners
 * (interval 0) show frame 0 without reading the clock, so they never schedule animation ticks.
 */
export function spinnerIndex(cx: PaintContext, count: number): number {
	const interval = cx.spinnerInterval;
	if (interval <= 0 || count <= 0) return 0;
	return Math.floor(cx.now() / interval) % count;
}

/**
 * The spinner cell, ready for the caller's usual text styling. A pixel renderer needs the
 * foreground up front. Pass null for an inherited foreground. Views with their own clock
 * can supply a tick instead of reading ours.
 */
export function spinnerFrame(
	cx: PaintContext,
	style: TspSpinnerProps["style"] | "activity" = "dots",
	color: string | null = "accent",
	tick?: number,
): string {
	const frames =
		style === "activity"
			? cx.theme.symbols.activityFrames
			: (SPINNER_STYLES[style] ?? cx.theme.symbols.spinnerFrames);
	if (frames.length === 0) return "";
	const index = tick === undefined ? spinnerIndex(cx, frames.length) : tick % frames.length;
	const glyph = frames[index]!;
	const render = cx.images?.braille;
	if (!render || color === null || cx.theme.depth !== "truecolor") return glyph;
	if (!color.startsWith("#")) {
		const key = TONE_COLORS[color] ?? color;
		// Even on truecolor terminals, the default foreground and palette belong to the terminal.
		if (!cx.theme.fgSgr(key).startsWith("\x1b[38;2;")) return glyph;
		color = cx.theme.hex(key);
	}
	return render(frames, index, color) ?? glyph;
}

definePainter("spinner", (node, cx) => {
	const props = node.props() as TspSpinnerProps & { tone?: TspTone };
	const tone = props.tone ?? "accent";
	const frame = cx.theme.style(tone, spinnerFrame(cx, props.style, tone));
	const label = styledText(cx.theme, props.label);
	return lineBlock(label ? `${frame} ${label}` : frame, cx);
});
