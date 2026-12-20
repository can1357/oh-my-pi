/** Deferred `!`/`$` runs (`col` `omp.pending-shell`): the run stack, fitted to the rows the dock leaves it. */
import { defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { stack } from "@oh-my-pi/pi-tui/term/painters/layout";
import { fitDockBlock } from "./fit";

defineRolePainter("col", "omp.pending-shell", (node, cx) => {
	const block = stack(
		node.children().map(child => cx.paint(child, cx.width)),
		0,
	);
	return fitDockBlock(block, cx.height);
});
