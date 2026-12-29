/** Deferred `!`/`$` runs (`col` `omp.pending-shell`): the run stack, fitted to the rows the dock leaves it. */
import { defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { fitDockStack } from "./fit";

defineRolePainter("col", "omp.pending-shell", (node, cx) =>
	fitDockStack(
		node.children().map(child => cx.paint(child, cx.width)),
		cx.height,
	),
);
