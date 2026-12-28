import { createRoot, isUiNode, type JSXNode } from "@oh-my-pi/pi-tui";
import { paintNode, type StaticEnvironment } from "@oh-my-pi/pi-tui/term/paint";

/** Paint an app once and return only the visible row text. */
export function paintAppRows(view: () => JSXNode, env: StaticEnvironment, width: number): string[] {
	return createRoot(dispose => {
		try {
			const node = view();
			if (!isUiNode(node)) throw new Error("apps/harness: root view did not return a node");
			return paintNode(env, node, width).rows.map(row => Bun.stripANSI(row).trimEnd());
		} finally {
			dispose();
		}
	});
}
