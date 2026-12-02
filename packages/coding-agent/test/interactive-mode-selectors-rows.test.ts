/**
 * The inline selectors on terminal rows (no Tern): each takes the composer's place and its keys,
 * and gives both back when it closes.
 */
import { describe, expect, it } from "bun:test";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("inline selectors on terminal rows", () => {
	const h = useModeHarness({ terminal: { columns: 100, rows: 32 }, setToolUIContext: () => {} });

	it("/debug takes the keys: Down moves the selection, Escape gives the composer back", async () => {
		const { mode, term } = h;
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		/** What the screen draws before `label` on its row (the selection marker lives there); undefined off screen. */
		const lead = (label: string): string | undefined => {
			const line = term.screen().find(candidate => candidate.includes(label));
			return line?.slice(0, line.indexOf(label));
		};
		const debugOpen = (screen: string[]) => screen.some(line => line.includes("Debug Tools"));

		await mode.showDebugSelector();
		await term.waitFor(debugOpen);
		const selected = lead("Open: artifact folder");
		const plain = lead("Report: performance issue");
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
