/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createRoot, isUiNode, type UiNode } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";

const theme = loadThemeSync("dark");

test("the chart painter draws a spark series the same way, toned per value", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const node = (
			<chart kind="spark" series={[{ value: 0 }, { value: 5, tone: "error" }, { value: 10 }]} token="accent" />
		) as UiNode;
		if (!isUiNode(node)) throw new Error("expected a node");
		expect(paintNode(env, node, 20).rows).toEqual([
			theme.fg("accent", "▁") + theme.fg("error", "▅") + theme.fg("accent", "█"),
		]);
		dispose();
	});
});
