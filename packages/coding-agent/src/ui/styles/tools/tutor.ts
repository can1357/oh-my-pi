import { styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { stillMark } from "./agent-common";
import { frameInner, frameRows } from "./frame";
import { defineToolLook, toolProps } from "./look";

defineToolLook("tutor", {
	margin: true,
	paint(node, cx) {
		const props = toolProps(node);
		const title = styledText(cx.theme, props.title);
		const children = node.children();
		if (!children.length)
			return {
				rows: [
					truncate(
						`${props.status === "done" ? cx.theme.fg("dim", cx.theme.symbols.icon("skill")) : stillMark(cx.theme, props)} ${title}`,
						cx.width,
					),
				],
			};
		const failed = props.tone === "error" || props.status === "error";
		const glyph = failed ? stillMark(cx.theme, props) : cx.theme.fg("accent", cx.theme.symbols.icon("skill"));
		const width = Math.max(1, frameInner(cx.width));
		const lines = children.flatMap(child => cx.paint(child, width).rows);
		return {
			rows: frameRows(cx.theme, cx.width, {
				head: `${glyph} ${title}`,
				sections: [{ lines }],
				border: failed ? "error" : "borderMuted",
				bg: failed ? "toolErrorBg" : "toolSuccessBg",
			}),
		};
	},
});
