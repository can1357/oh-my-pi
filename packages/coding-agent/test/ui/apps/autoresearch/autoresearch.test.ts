import { expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { CORPUS_NOW } from "@oh-my-pi/pi-tui/testing/corpus";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { createSessionRuntime } from "../../../../src/autoresearch/state";
import { AutoresearchSheet } from "../../../../src/ui/apps/autoresearch";
import { paintAppRows } from "../harness";

const now = () => CORPUS_NOW;

test("the autoresearch sheet navigation row paints ASCII keycaps", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const runtime = createSessionRuntime();
	const view = () => AutoresearchSheet({ runtime, now, terminalRows: 24, onClose: () => {} });
	const rows = paintAppRows(view, env, 100);
	expect(rows.at(-1)).toContain("Up/Down j/k PgUp PgDn g Shift+G Esc");
});
