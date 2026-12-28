/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, expect, test } from "bun:test";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { ResolvedTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { TangentDispatch } from "../../../../src/ui/transcript/messages/notices";
import { single } from "./harness";

let originalTheme: ResolvedTheme | undefined;
afterEach(() => {
	if (originalTheme) setCurrentTheme(originalTheme);
	originalTheme = undefined;
});

test("the tangent status breadcrumb uses the ASCII dash", () => {
	originalTheme = currentTheme();
	const theme = loadThemeSync("dark", { symbolPreset: "ascii" });
	setCurrentTheme(theme);
	const node = single(<TangentDispatch details={{ jobId: "task-1", work: "Review results" }} />);
	const rows = paintNode(staticEnvironment(theme), node, 80).rows.map(stripEscapes);
	expect(rows.find(row => row.includes("task-1"))).toContain("[task] task-1 - Review results");
});
