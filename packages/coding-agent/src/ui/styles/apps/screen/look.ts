/** `omp.app.screen`: a fullscreen app's frameless overlay, children stacked and padded to the screen's height. */
import { type Block, defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { stackChildren } from "../../overlays/frameless";

defineRolePainter("overlay", "omp.app.screen", (node, cx): Block => {
	const { rows, hits, cursor } = stackChildren(node, cx, false);
	if (cx.height !== undefined) {
		while (rows.length < cx.height) rows.push("");
		rows.length = cx.height;
	}
	return cursor ? { rows, hits, cursor } : { rows, hits };
});
