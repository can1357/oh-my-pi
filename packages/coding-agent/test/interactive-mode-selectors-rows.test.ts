/**
 * The inline selectors on terminal rows (no Tern): each takes the composer's place and its keys,
 * and gives both back when it closes.
 */
import { describe, expect, it } from "bun:test";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { DEBUG_TOOLS } from "../src/debug/menu";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("capped effort picker on terminal rows", () => {
	const h = useModeHarness({
		terminal: { columns: 34, rows: 32 },
		session: () => ({ thinkingLevelCeiling: Effort.Low }),
	});

	it("wraps the /effort hint without clipping blocked levels", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		h.mode.showThinkingSelector();
		await h.term.settle();
		const rows = h.term.screen();
		const hint = rows.findIndex(row => row.includes("Session cap blocks: medium,"));
		expect(hint).toBeGreaterThanOrEqual(0);
		expect(rows[hint + 1]).toContain("high, xhigh");
	});
});

describe("inline selectors on terminal rows", () => {
	const h = useModeHarness({ terminal: { columns: 100, rows: 32 }, setToolUIContext: () => {} });

	it("/debug takes the keys: Down moves the selection, Escape gives the composer back", async () => {
		const { mode, term } = h;
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		/**
		 * What the screen draws before the tool's icon on its row (the selection marker lives there; the
		 * icon differs per row); undefined off screen.
		 */
		const lead = (label: string): string | undefined => {
			const tool = DEBUG_TOOLS.find(item => item.label === label);
			if (!tool) throw new Error(`no debug tool labelled ${label}`);
			const line = term.screen().find(candidate => candidate.includes(label));
			if (!line) return undefined;
			const before = line.slice(0, line.indexOf(label));
			return before.slice(0, before.lastIndexOf(currentTheme().symbols.icon(tool.icon)));
		};
		const debugOpen = (screen: string[]) => screen.some(line => line.includes("Debug Tools"));

		await mode.showDebugSelector();
		await term.waitFor(debugOpen);
		const selected = lead("Open: artifact folder");
		const plain = lead("Report: performance issue");
		expect(selected).toBeDefined();
		expect(selected).not.toBe(plain);

		// Both rows stay on screen and trade leads; the bounded waits fail with the screen a menu
		// that ignores its keys left.
		term.press("down");
		await term.waitFor(
			() => lead("Report: performance issue") === selected && lead("Open: artifact folder") === plain,
			2000,
		);

		term.press("escape");
		await term.waitFor(screen => !debugOpen(screen), 2000);
		term.type("a");
		await term.waitFor(() => mode.composer.text() === "a");
	});
});
