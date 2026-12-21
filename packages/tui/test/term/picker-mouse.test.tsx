/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, test } from "bun:test";
import type { TspMenuItem, TspPickerItem, TspPrefsProps } from "@oh-my-pi/pi-wire";
import { signal, UiNode } from "../../src";
import { renderBlock } from "../../src/term/render";
import { staticEnvironment } from "../../src/term/paint";
import { createTestTerminal, type TestTerminal } from "../../src/testing/terminal";
import { loadThemeSync } from "../../src/theme/loader";
import { sgrPair } from "../../src/text/ansi";

const theme = loadThemeSync("dark");
const [selectedBgSgr] = sgrPair(text => theme.bg("selectedBg", text));

const terminals: TestTerminal[] = [];
afterEach(() => {
	for (const term of terminals.splice(0)) term.dispose();
});

function mount(
	build: Parameters<typeof createTestTerminal>[0],
	options?: Omit<Parameters<typeof createTestTerminal>[1], "theme">,
): TestTerminal {
	const term = createTestTerminal(build, { columns: 60, rows: 16, theme, ...options });
	terminals.push(term);
	return term;
}

describe("picker mouse interaction", () => {
	test("hover highlights unselected rows, clears on leave, and click selects then activates", () => {
		const items: TspPickerItem[] = Array.from({ length: 5 }, (_, i) => ({
			id: `item-${i}`,
			label: `Option ${i}`,
		}));
		const selected = signal<string | null>("item-0");
		const activated: string[] = [];
		const term = mount(() => ({
			layer: (
				<picker
					title="Choices"
					items={items}
					selected={selected}
					onSelect={id => selected.set(id)}
					onActivate={id => activated.push(id)}
				/>
			),
		}));
		term.render();
		const rows = term.screen();
		const row2 = rows.findIndex(line => line.includes("Option 2"));
		const col2 = rows[row2]!.indexOf("Option 2");
		expect(row2).toBeGreaterThan(-1);

		// Hover highlights Option 2 with selectedBg.
		term.mouse({ action: "move", button: "none", row: row2, col: col2, mods: [] });
		term.render();
		expect(term.rows()[row2]).toContain(selectedBgSgr);

		// Moving onto the top border clears row hover; moving outside the sheet clears hover too.
		term.mouse({ action: "move", button: "none", row: 0, col: 0, mods: [] });
		term.render();
		expect(term.rows()[row2]).not.toContain(selectedBgSgr);

		// First click selects Option 2; second click activates it.
		term.mouse({ action: "press", button: "left", row: row2, col: col2, mods: [] });
		expect(selected()).toBe("item-2");
		expect(activated).toEqual([]);
		term.mouse({ action: "press", button: "left", row: row2, col: col2, mods: [] });
		expect(activated).toEqual(["item-2"]);
	});

	test("overflowing picker supports scrollbar track click, capturePointer thumb drag, and keyboard resync", () => {
		const items: TspPickerItem[] = Array.from({ length: 30 }, (_, i) => ({
			id: `item-${String(i).padStart(2, "0")}`,
			label: `Entry ${String(i).padStart(2, "0")}`,
		}));
		const selected = signal<string | null>("item-00");
		const activated: string[] = [];
		let pickerNode!: UiNode;
		const term = mount(
			() => ({
				main: new UiNode("rows", { lines: Array.from({ length: 40 }, (_, i) => `msg-${i}`) }),
				layer: (
					<picker
						ref={node => {
							pickerNode = node;
						}}
						title="Many"
						items={items}
						selected={selected}
						term={{ maxRows: 8 }}
						onSelect={id => selected.set(id)}
						onActivate={id => activated.push(id)}
					/>
				),
			}),
			{ screen: () => "fullscreen" },
		);
		term.focus(pickerNode);
		term.render();

		const initial = term.screen();
		const firstRow = initial.findIndex(line => line.includes("Entry 00"));
		expect(firstRow).toBeGreaterThan(-1);
		// Locate the scrollbar column (the rightmost `█` / `│` inside the frame).
		const barCol = initial[firstRow]!.indexOf("█");
		expect(barCol).toBeGreaterThan(0);

		// Clicking the bottom of the scrollbar track jumps straight to the tail of the list.
		term.mouse({ action: "press", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Entry 29"))).toBe(true);
		expect(term.screen().some(line => line.includes("Entry 00"))).toBe(false);

		// Grab the thumb at the bottom and drag up while moved horizontally outside the track (capturePointer).
		term.mouse({ action: "press", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.mouse({ action: "drag", button: "left", row: firstRow + 3, col: 2, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Entry 29"))).toBe(false);
		expect(term.screen().some(line => line.includes("Entry 00"))).toBe(false);
		term.mouse({ action: "drag", button: "left", row: firstRow, col: 0, mods: [] });
		term.mouse({ action: "release", button: "left", row: firstRow, col: 0, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Entry 00"))).toBe(true);

		// Track click to bottom again, then pressing Down on keyboard snaps back to keyboard selection (Entry 01).
		term.mouse({ action: "press", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Entry 29"))).toBe(true);
		term.press("down");
		term.render();
		expect(selected()).toBe("item-01");
		expect(term.screen().some(line => line.includes("Entry 01"))).toBe(true);
	});

	test("stale picker scroll pin retires after filter shrink or selection round-trip so wheel advances selection", () => {
		const allItems: TspPickerItem[] = Array.from({ length: 20 }, (_, i) => ({
			id: `item-${String(i).padStart(2, "0")}`,
			label: `Entry ${String(i).padStart(2, "0")}`,
		}));
		const items = signal<TspPickerItem[]>(allItems);
		const selected = signal<string | null>("item-00");
		const term = mount(() => ({
			layer: (
				<picker
					title="Filterable"
					items={items}
					selected={selected}
					term={{ maxRows: 8 }}
					onSelect={id => selected.set(id)}
				/>
			),
		}));
		term.render();

		const initial = term.screen();
		const firstRow = initial.findIndex(line => line.includes("Entry 00"));
		expect(firstRow).toBeGreaterThan(-1);
		const barCol = initial[firstRow]!.indexOf("█");
		expect(barCol).toBeGreaterThan(0);

		// 1. Pin at bottom, then filter from 20 -> 14 items while keeping item-00 selected.
		term.mouse({ action: "press", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Entry 19"))).toBe(true);
		expect(term.screen().some(line => line.includes("Entry 00"))).toBe(false);

		items.set(allItems.slice(0, 14));
		term.render();
		expect(term.screen().some(line => line.includes("Entry 00"))).toBe(true);

		// Wheel down must advance selection to item-01 rather than reviving pinned viewport panning.
		term.mouse({ action: "press", button: "wheel-down", row: firstRow + 1, col: 6, mods: [] });
		term.render();
		expect(selected()).toBe("item-01");
		expect(term.screen().some(line => line.includes("Entry 00"))).toBe(true);

		// 2. Pin at bottom again, then shrink count and restore original count -> retired pin must stay dead.
		term.mouse({ action: "press", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Entry 13"))).toBe(true);
		expect(term.screen().some(line => line.includes("Entry 01"))).toBe(false);

		items.set(allItems.slice(0, 10));
		term.render();
		expect(term.screen().some(line => line.includes("Entry 01"))).toBe(true);
		items.set(allItems.slice(0, 14));
		term.render();
		expect(term.screen().some(line => line.includes("Entry 01"))).toBe(true);
		expect(term.screen().some(line => line.includes("Entry 13"))).toBe(false);

		// 3. Pin at bottom, then externally move selection away and back (simulating onKey consumers) -> no teleport back.
		term.mouse({ action: "press", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Entry 13"))).toBe(true);
		selected.set("item-02");
		term.render();
		expect(term.screen().some(line => line.includes("Entry 02"))).toBe(true);
		selected.set("item-01");
		term.render();
		expect(term.screen().some(line => line.includes("Entry 01"))).toBe(true);
		expect(term.screen().some(line => line.includes("Entry 13"))).toBe(false);
	});

	test("picker scroll pin retires on query change with unchanged count and selection so wheel advances selection", () => {
		const items: TspPickerItem[] = Array.from({ length: 20 }, (_, i) => ({
			id: `item-${String(i).padStart(2, "0")}`,
			label: `Entry ${String(i).padStart(2, "0")}`,
		}));
		const selected = signal<string | null>("item-00");
		const query = signal("");
		const term = mount(() => ({
			layer: (
				<picker
					title="Searchable"
					items={items}
					selected={selected}
					query={query}
					term={{ maxRows: 8 }}
					onSelect={id => selected.set(id)}
				/>
			),
		}));
		term.render();

		const initial = term.screen();
		const firstRow = initial.findIndex(line => line.includes("Entry 00"));
		expect(firstRow).toBeGreaterThan(-1);
		const barCol = initial[firstRow]!.indexOf("█");
		expect(barCol).toBeGreaterThan(0);

		// Pin viewport at the bottom, then pan one row up with the wheel so the wheel-updated pin also records query "".
		term.mouse({ action: "press", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Entry 19"))).toBe(true);
		expect(term.screen().some(line => line.includes("Entry 00"))).toBe(false);

		term.mouse({ action: "press", button: "wheel-up", row: firstRow + 1, col: 6, mods: [] });
		term.render();
		expect(selected()).toBe("item-00");
		expect(term.screen().some(line => line.includes("Entry 18"))).toBe(true);
		expect(term.screen().some(line => line.includes("Entry 19"))).toBe(false);

		// Changing query while keeping item count (20) and selected item ("item-00") unchanged must retire the pin.
		query.set("Entry");
		term.render();
		expect(term.screen().some(line => line.includes("Entry 00"))).toBe(true);
		expect(term.screen().some(line => line.includes("Entry 18"))).toBe(false);

		// Restoring the previous query must not revive the retired pin.
		query.set("");
		term.render();
		expect(term.screen().some(line => line.includes("Entry 00"))).toBe(true);
		expect(term.screen().some(line => line.includes("Entry 18"))).toBe(false);

		// Wheel down must advance selection to item-01 rather than panning the viewport.
		term.mouse({ action: "press", button: "wheel-down", row: firstRow + 1, col: 6, mods: [] });
		term.render();
		expect(selected()).toBe("item-01");
		expect(term.screen().some(line => line.includes("Entry 00"))).toBe(true);
	});

	test("fullscreen modal <overlay modal={true}><picker /></overlay> preserves capturePointer scrollbar drag across rerenders", () => {
		const items: TspPickerItem[] = Array.from({ length: 30 }, (_, i) => ({
			id: `item-${String(i).padStart(2, "0")}`,
			label: `Entry ${String(i).padStart(2, "0")}`,
		}));
		const selected = signal<string | null>("item-00");
		const term = mount(
			() => ({
				main: new UiNode("rows", { lines: Array.from({ length: 40 }, (_, i) => `msg-${i}`) }),
				layer: (
					<overlay modal={true}>
						<picker
							title="Modal Picker"
							items={items}
							selected={selected}
							term={{ maxRows: 8 }}
							onSelect={id => selected.set(id)}
						/>
					</overlay>
				),
			}),
			{ columns: 60, rows: 16, screen: () => "fullscreen" },
		);
		term.render();

		const initial = term.screen();
		const firstRow = initial.findIndex(line => line.includes("Entry 00"));
		expect(firstRow).toBeGreaterThan(-1);
		const barCol = initial[firstRow]!.indexOf("█");
		expect(barCol).toBeGreaterThan(0);

		// Jump to bottom inside modal overlay, then grab thumb and drag horizontally outside the track back to top.
		term.mouse({ action: "press", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Entry 29"))).toBe(true);

		term.mouse({ action: "press", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.mouse({ action: "drag", button: "left", row: firstRow + 4, col: 1, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Entry 29"))).toBe(false);
		expect(term.screen().some(line => line.includes("Entry 00"))).toBe(false);
		// Second drag after modal frame re-render must stay captured and reach Entry 00.
		term.mouse({ action: "drag", button: "left", row: firstRow, col: 0, mods: [] });
		term.mouse({ action: "release", button: "left", row: firstRow, col: 0, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Entry 00"))).toBe(true);
	});

	test("capture handles non-left release, external wheel during drag, release hover refresh, focus loss, and layer switch", () => {
		const items: TspPickerItem[] = Array.from({ length: 30 }, (_, i) => ({
			id: `item-${String(i).padStart(2, "0")}`,
			label: `Entry ${String(i).padStart(2, "0")}`,
		}));
		const selected = signal<string | null>("item-00");
		const open = signal(true);
		const term = mount(
			() => ({
				main: new UiNode("rows", { lines: Array.from({ length: 40 }, (_, i) => `msg-${i}`) }),
				layer: () =>
					open() ? (
						<overlay modal={true}>
							<picker
								title="Capture Edge Cases"
								items={items}
								selected={selected}
								term={{ maxRows: 8 }}
								onSelect={id => selected.set(id)}
							/>
						</overlay>
					) : undefined,
			}),
			{ columns: 60, rows: 16, screen: () => "fullscreen" },
		);
		term.render();

		const initial = term.screen();
		const firstRow = initial.findIndex(line => line.includes("Entry 00"));
		const barCol = initial[firstRow]!.indexOf("█");
		expect(firstRow).toBeGreaterThan(-1);
		expect(barCol).toBeGreaterThan(0);

		// 1. Non-left release cancels capture and clears scrollbar drag state so later drags on ordinary rows are not hijacked.
		term.mouse({ action: "press", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "right", row: firstRow + 7, col: barCol, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Entry 29"))).toBe(true);
		term.mouse({ action: "drag", button: "left", row: firstRow, col: barCol - 6, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Entry 29"))).toBe(true);
		expect(term.screen().some(line => line.includes("Entry 00"))).toBe(false);

		// 2. External wheel while dragging outside the picker keeps capture alive so continuing the drag reaches top and bottom.
		term.mouse({ action: "press", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.mouse({ action: "drag", button: "left", row: firstRow + 4, col: 0, mods: [] });
		term.render();
		term.mouse({ action: "press", button: "wheel-down", row: 0, col: 0, mods: [] });
		term.mouse({ action: "drag", button: "left", row: firstRow, col: 0, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Entry 00"))).toBe(true);
		term.mouse({ action: "drag", button: "left", row: firstRow + 7, col: 0, mods: [] });
		term.mouse({ action: "release", button: "left", row: firstRow + 7, col: 0, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Entry 29"))).toBe(true);

		// 3. Releasing a drag outside the picker refreshes hover immediately (clears prior row hover without another move).
		const row28 = term.screen().findIndex(line => line.includes("Entry 28"));
		term.mouse({ action: "move", button: "none", row: row28, col: barCol - 6, mods: [] });
		term.render();
		expect(term.rows()[row28]).toContain(selectedBgSgr);
		term.mouse({ action: "press", button: "left", row: firstRow + 7, col: barCol, mods: [] });
		term.mouse({ action: "drag", button: "left", row: 0, col: 0, mods: [] });
		term.mouse({ action: "release", button: "left", row: 0, col: 0, mods: [] });
		term.render();
		expect(term.rows().some(row => row.includes(selectedBgSgr))).toBe(false);

		// 4. Focus loss cancels active drag capture.
		term.mouse({ action: "press", button: "left", row: firstRow, col: barCol, mods: [] });
		term.backend.dispatch({ type: "focus", focused: false });
		term.backend.dispatch({ type: "focus", focused: true });
		term.mouse({ action: "drag", button: "left", row: firstRow + 7, col: 0, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Entry 00"))).toBe(true);

		// 5. Layer switch cancels active drag capture cleanly.
		term.mouse({ action: "press", button: "left", row: firstRow, col: barCol, mods: [] });
		open.set(false);
		term.render();
		open.set(true);
		term.render();
		term.mouse({ action: "drag", button: "left", row: firstRow + 7, col: 0, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Entry 00"))).toBe(true);
	});

	test("focus loss calls leave() and clears selectedBg hover in fullscreen picker, fullscreen prefs, and inline picker", () => {
		const items: TspPickerItem[] = Array.from({ length: 5 }, (_, i) => ({
			id: `item-${i}`,
			label: `Option ${i}`,
		}));
		const selected = signal<string | null>("item-0");

		// 1. Fullscreen picker (FULLSCREEN_KINDS leaves backend.#window undefined).
		const fsTerm = mount(
			() => ({
				main: new UiNode("rows", { lines: Array.from({ length: 20 }, (_, i) => `msg-${i}`) }),
				layer: (
					<picker title="Fullscreen Choices" items={items} selected={selected} onSelect={id => selected.set(id)} />
				),
			}),
			{ screen: () => "fullscreen" },
		);
		fsTerm.render();
		const fsRow2 = fsTerm.screen().findIndex(line => line.includes("Option 2"));
		const fsCol2 = fsTerm.screen()[fsRow2]!.indexOf("Option 2");
		expect(fsRow2).toBeGreaterThan(-1);
		fsTerm.mouse({ action: "move", button: "none", row: fsRow2, col: fsCol2, mods: [] });
		fsTerm.render();
		expect(fsTerm.rows()[fsRow2]).toContain(selectedBgSgr);
		fsTerm.backend.dispatch({ type: "focus", focused: false });
		fsTerm.render();
		expect(fsTerm.rows()[fsRow2]).not.toContain(selectedBgSgr);

		// Regaining focus allows hover highlighting to resume normally.
		fsTerm.backend.dispatch({ type: "focus", focused: true });
		fsTerm.mouse({ action: "move", button: "none", row: fsRow2, col: fsCol2, mods: [] });
		fsTerm.render();
		expect(fsTerm.rows()[fsRow2]).toContain(selectedBgSgr);

		// 2. Inline picker (inline mode always has backend.#window undefined).
		const inlineSelected = signal<string | null>("item-0");
		const inlineTerm = mount(
			() => ({
				layer: (
					<picker
						title="Inline Choices"
						items={items}
						selected={inlineSelected}
						onSelect={id => inlineSelected.set(id)}
					/>
				),
			}),
			{ screen: () => "inline" },
		);
		inlineTerm.render();
		const inlineRow2 = inlineTerm.screen().findIndex(line => line.includes("Option 2"));
		const inlineCol2 = inlineTerm.screen()[inlineRow2]!.indexOf("Option 2");
		expect(inlineRow2).toBeGreaterThan(-1);
		inlineTerm.mouse({ action: "move", button: "none", row: inlineRow2, col: inlineCol2, mods: [] });
		inlineTerm.render();
		expect(inlineTerm.rows()[inlineRow2]).toContain(selectedBgSgr);
		inlineTerm.backend.dispatch({ type: "focus", focused: false });
		inlineTerm.render();
		expect(inlineTerm.rows()[inlineRow2]).not.toContain(selectedBgSgr);

		// 3. Fullscreen prefs (FULLSCREEN_KINDS): hovering an unselected setting clears on focus loss.
		const prefsFocus = signal("opt-0");
		const prefsTerm = mount(
			() => ({
				main: new UiNode("rows", { lines: Array.from({ length: 20 }, (_, i) => `msg-${i}`) }),
				layer: (
					<prefs
						title="Fullscreen Settings"
						page="general"
						pages={[{ id: "general", label: "General" }]}
						sections={[
							{
								id: "main",
								title: "Main",
								rows: Array.from({ length: 5 }, (_, i) => ({
									id: `opt-${i}`,
									label: `Setting ${i}`,
									control: { k: "switch" as const, on: false },
								})),
							},
						]}
						focus={prefsFocus}
						onSelect={id => prefsFocus.set(id)}
					/>
				),
			}),
			{ screen: () => "fullscreen" },
		);
		prefsTerm.render();
		const prefsRow2 = prefsTerm.screen().findIndex(line => line.includes("Setting 2"));
		const prefsCol2 = prefsTerm.screen()[prefsRow2]!.indexOf("Setting 2");
		expect(prefsRow2).toBeGreaterThan(-1);
		prefsTerm.mouse({ action: "move", button: "none", row: prefsRow2, col: prefsCol2, mods: [] });
		prefsTerm.render();
		expect(prefsTerm.rows()[prefsRow2]).toContain(selectedBgSgr);
		prefsTerm.backend.dispatch({ type: "focus", focused: false });
		prefsTerm.render();
		expect(prefsTerm.rows()[prefsRow2]).not.toContain(selectedBgSgr);
	});

	test("narrow overflowing picker at width 4 never emits negative hit widths or out-of-bounds scrollbar hits", () => {
		const items: TspPickerItem[] = Array.from({ length: 12 }, (_, i) => ({
			id: `item-${i}`,
			label: `Item ${i}`,
		}));
		const node = (<picker title="Tiny" items={items} selected="item-0" term={{ maxRows: 5 }} />) as UiNode;
		const block = renderBlock(node, 4, { env: staticEnvironment(theme, { now: 0 }) });
		for (const hit of block.hits ?? []) {
			expect(hit.width).toBeGreaterThanOrEqual(0);
			expect(hit.col).toBeGreaterThanOrEqual(0);
			expect(hit.col + hit.width).toBeLessThanOrEqual(4);
		}
	});
});

describe("selectable list and menu mouse interaction", () => {
	test("selectable list highlights hover, scrolls with wheel, clicks overflow rows into hidden items, and honors max=3 and max=2", () => {
		const selected = signal("a");
		const activated: string[] = [];
		const term = mount(() => ({
			dock: (
				<list selected={selected} max={3} onSelect={id => selected.set(id)} onActivate={id => activated.push(id)}>
					<item key="a" label="alpha" />
					<item key="b" label="beta" />
					<item key="c" label="gamma" />
					<item key="d" label="delta" />
					<item key="e" label="epsilon" />
				</list>
			),
		}));
		term.render();
		const rows = term.screen();
		const betaRow = rows.findIndex(line => line.includes("beta"));
		const moreRow = rows.findIndex(line => line.includes("3 more"));
		expect(betaRow).toBeGreaterThan(-1);
		expect(moreRow).toBeGreaterThan(-1);

		// Hover highlights beta.
		term.mouse({ action: "move", button: "none", row: betaRow, col: 4, mods: [] });
		term.render();
		expect(term.rows()[betaRow]).toContain(selectedBgSgr);

		// Clicking `… 3 more` jumps directly into the first hidden item (`gamma`), and max=3 keeps `gamma` visible.
		term.mouse({ action: "press", button: "left", row: moreRow, col: 4, mods: [] });
		expect(selected()).toBe("c");
		term.render();
		const midLines = term.screen().filter(line => line.trim().length > 0);
		expect(midLines).toHaveLength(3);
		expect(midLines[0]).toContain("↑ 2 more");
		expect(midLines[1]).toContain("gamma");
		expect(midLines[2]).toContain("2 more");

		// Clicking `… 2 more` steps into `delta`; clicking `↑ 3 more` steps back to `gamma`.
		const belowRow = term.screen().findIndex(line => line.includes("2 more") && !line.includes("↑"));
		term.mouse({ action: "press", button: "left", row: belowRow, col: 4, mods: [] });
		expect(selected()).toBe("d");
		term.render();
		const aboveRow = term.screen().findIndex(line => line.includes("↑ 3 more"));
		expect(aboveRow).toBeGreaterThan(-1);
		term.mouse({ action: "press", button: "left", row: aboveRow, col: 4, mods: [] });
		expect(selected()).toBe("c");
		term.render();

		// Wheel down advances selection and clicking the selected row activates it.
		const gammaRow = term.screen().findIndex(line => line.includes("gamma"));
		term.mouse({ action: "press", button: "wheel-down", row: gammaRow, col: 4, mods: [] });
		expect(selected()).toBe("d");
		term.render();
		const deltaRow = term.screen().findIndex(line => line.includes("delta"));
		term.mouse({ action: "press", button: "left", row: deltaRow, col: 4, mods: [] });
		expect(activated).toEqual(["d"]);

		// Verify max=2 strictly caps rendered rows to 2 and always keeps the selected item visible across all 5 positions.
		const sel2 = signal("a");
		const term2 = mount(() => ({
			dock: (
				<list selected={sel2} max={2} onSelect={id => sel2.set(id)}>
					<item key="a" label="alpha" />
					<item key="b" label="beta" />
					<item key="c" label="gamma" />
					<item key="d" label="delta" />
					<item key="e" label="epsilon" />
				</list>
			),
		}));
		const labels = [
			["a", "alpha"],
			["b", "beta"],
			["c", "gamma"],
			["d", "delta"],
			["e", "epsilon"],
		] as const;
		for (const [id, label] of labels) {
			sel2.set(id);
			term2.render();
			const visibleLines = term2.screen().filter(line => line.trim().length > 0);
			expect(visibleLines).toHaveLength(2);
			expect(visibleLines.some(line => line.includes(label))).toBe(true);
		}
	});

	test("open menu highlights hovered row, wheels through options, and clicks to choose", () => {
		const active = signal<string | undefined>("one");
		const actions: string[] = [];
		const items: TspMenuItem[] = [
			{ id: "one", label: "First" },
			{ id: "two", label: "Second" },
			{ id: "three", label: "Third" },
		];
		const term = mount(() => ({
			dock: (
				<menu
					text="Actions"
					open={true}
					active={active}
					items={items}
					onSelect={id => active.set(id)}
					onAction={act => actions.push(act)}
				/>
			),
		}));
		term.render();
		const secondRow = term.screen().findIndex(line => line.includes("Second"));
		expect(secondRow).toBeGreaterThan(-1);

		term.mouse({ action: "move", button: "none", row: secondRow, col: 4, mods: [] });
		term.render();
		expect(term.rows()[secondRow]).toContain(selectedBgSgr);

		term.mouse({ action: "press", button: "wheel-down", row: secondRow, col: 4, mods: [] });
		expect(active()).toBe("two");

		term.mouse({ action: "press", button: "left", row: secondRow, col: 4, mods: [] });
		expect(actions).toEqual(["two"]);
	});
});

describe("prefs overflow scrollbar mouse interaction", () => {
	test("drags and track-clicks scrollbar on both settings list and open choice editor", () => {
		const rows: TspPrefsProps["sections"][number]["rows"] = Array.from({ length: 24 }, (_, i) => ({
			id: `opt-${String(i).padStart(2, "0")}`,
			label: `Setting ${String(i).padStart(2, "0")}`,
			control:
				i === 0
					? {
							k: "choice" as const,
							style: "menu" as const,
							value: "v00",
							options: Array.from({ length: 20 }, (_, j) => ({
								value: `v${String(j).padStart(2, "0")}`,
								label: `Choice ${String(j).padStart(2, "0")}`,
							})),
						}
					: { k: "switch" as const, on: false },
		}));
		const focus = signal("opt-00");
		const editing = signal<TspPrefsProps["editing"]>(null);
		const changed: { item: string; value: unknown }[] = [];
		const term = mount(
			() => ({
				layer: (
					<prefs
						title="Settings"
						page="general"
						pages={[{ id: "general", label: "General" }]}
						sections={[{ id: "main", title: "Main", rows }]}
						focus={focus}
						editing={editing}
						onSelect={id => focus.set(id)}
						onChange={event => {
							if ("item" in event) changed.push({ item: event.item, value: event.value });
							editing.set(null);
						}}
					/>
				),
			}),
			{ columns: 70, rows: 18 },
		);
		term.render();

		// Find the main list scrollbar column.
		const screen = term.screen();
		const barRow = screen.findIndex(line => line.includes("Setting 00"));
		expect(barRow).toBeGreaterThan(-1);
		const barCol = screen[barRow]!.indexOf("█");
		expect(barCol).toBeGreaterThan(0);
		let barEnd = barRow;
		while (barEnd + 1 < screen.length && /[█│]/.test(screen[barEnd + 1]![barCol] ?? "")) barEnd++;
		expect(barEnd).toBeGreaterThan(barRow);

		// Click the bottom of the main list scrollbar track -> reveals Setting 23.
		term.mouse({ action: "press", button: "left", row: barEnd, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: barEnd, col: barCol, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Setting 23"))).toBe(true);

		// Drag thumb back to top outside the track via capturePointer -> reveals Setting 00.
		term.mouse({ action: "press", button: "left", row: barEnd, col: barCol, mods: [] });
		term.mouse({ action: "drag", button: "left", row: barRow, col: 5, mods: [] });
		term.mouse({ action: "release", button: "left", row: barRow, col: 5, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Setting 00"))).toBe(true);

		// Open choice menu editor on opt-00 and drag its scrollbar to pick Choice 19.
		editing.set({ row: "opt-00", option: "v00" });
		term.render();
		const optScreen = term.screen();
		const optTop = optScreen.findIndex(line => line.includes("Choice 00"));
		expect(optTop).toBeGreaterThan(-1);
		const optBarCol = optScreen[optTop]!.indexOf("█");
		expect(optBarCol).toBeGreaterThan(0);
		let optBarEnd = optTop;
		while (optBarEnd + 1 < optScreen.length && /[█│]/.test(optScreen[optBarEnd + 1]![optBarCol] ?? "")) optBarEnd++;

		term.mouse({ action: "press", button: "left", row: optBarEnd, col: optBarCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: optBarEnd, col: optBarCol, mods: [] });
		term.render();
		const c19Row = term.screen().findIndex(line => line.includes("Choice 19"));
		expect(c19Row).toBeGreaterThan(-1);
		term.mouse({ action: "press", button: "left", row: c19Row, col: 6, mods: [] });
		expect(changed).toEqual([{ item: "opt-00", value: "v19" }]);
	});

	test("splitList wide layout and multi-select editor scroll via scrollbar, and short terminal clips editor hits to contentRows", () => {
		const multiOptions = Array.from({ length: 18 }, (_, i) => ({
			value: `m${String(i).padStart(2, "0")}`,
			label: `Multi ${String(i).padStart(2, "0")}`,
		}));
		const choiceOptions = Array.from({ length: 18 }, (_, i) => ({
			value: `c${String(i).padStart(2, "0")}`,
			label: `Choice ${String(i).padStart(2, "0")}`,
		}));
		const sections: TspPrefsProps["sections"] = [
			{
				id: "sec-a",
				title: "Section A",
				rows: [
					{
						id: "choice-hint",
						label: "Choice with Hint",
						hint: "First wrapped description line explaining how this setting works across two rows",
						control: { k: "choice", style: "menu", value: "c00", options: choiceOptions },
					},
					{
						id: "multi-hint",
						label: "Multi with Hint",
						hint: "First wrapped description line explaining multi-select options across two rows",
						control: { k: "multi", values: ["m00"], options: multiOptions },
					},
					...Array.from({ length: 10 }, (_, i) => ({
						id: `a-${i}`,
						label: `Alpha ${i}`,
						control: { k: "switch" as const, on: false },
					})),
				],
			},
			{
				id: "sec-b",
				title: "Section B",
				rows: Array.from({ length: 12 }, (_, i) => ({
					id: `b-${i}`,
					label: `Beta ${i}`,
					control: { k: "switch" as const, on: false },
				})),
			},
		];

		// 1. Wide layout exercises splitList (sidebar + list scrollbar) and multi editor scrollbar.
		const focus = signal("choice-hint");
		const editing = signal<TspPrefsProps["editing"]>(null);
		const changed: { item: string; value: unknown }[] = [];
		const wide = mount(
			() => ({
				layer: (
					<prefs
						title="Wide Settings"
						page="general"
						pages={[{ id: "general", label: "General" }]}
						sections={sections}
						focus={focus}
						editing={editing}
						onSelect={id => focus.set(id)}
						onChange={event => {
							if ("item" in event) changed.push({ item: event.item, value: event.value });
						}}
					/>
				),
			}),
			{ columns: 100, rows: 18 },
		);
		wide.render();
		const wideScreen = wide.screen();
		// Confirm sidebar is active (splitList mode).
		expect(wideScreen.some(line => line.includes("Section B"))).toBe(true);
		const firstRow = wideScreen.findIndex(line => line.includes("Choice with Hint"));
		const wideBarCol = wideScreen[firstRow]!.lastIndexOf("█");
		expect(wideBarCol).toBeGreaterThan(0);
		let wideBarEnd = firstRow;
		while (wideBarEnd + 1 < wideScreen.length && /[█│]/.test(wideScreen[wideBarEnd + 1]![wideBarCol] ?? ""))
			wideBarEnd++;
		wide.mouse({ action: "press", button: "left", row: wideBarEnd, col: wideBarCol, mods: [] });
		wide.mouse({ action: "release", button: "left", row: wideBarEnd, col: wideBarCol, mods: [] });
		wide.render();
		expect(wide.screen().some(line => line.includes("Beta 11"))).toBe(true);

		// Open multi editor, drag its scrollbar to bottom, and toggle Multi 17.
		editing.set({ row: "multi-hint", option: "m00" });
		wide.render();
		const multiScreen = wide.screen();
		const multiTop = multiScreen.findIndex(line => line.includes("Multi 00"));
		expect(multiTop).toBeGreaterThan(-1);
		const multiBarCol = multiScreen[multiTop]!.indexOf("█");
		let multiBarEnd = multiTop;
		while (multiBarEnd + 1 < multiScreen.length && /[█│]/.test(multiScreen[multiBarEnd + 1]![multiBarCol] ?? ""))
			multiBarEnd++;
		wide.mouse({ action: "press", button: "left", row: multiTop, col: multiBarCol, mods: [] });
		wide.mouse({ action: "drag", button: "left", row: multiBarEnd, col: 4, mods: [] });
		wide.mouse({ action: "release", button: "left", row: multiBarEnd, col: 4, mods: [] });
		wide.render();
		const m17Row = wide.screen().findIndex(line => line.includes("Multi 17"));
		expect(m17Row).toBeGreaterThan(-1);
		wide.mouse({ action: "press", button: "left", row: m17Row, col: 8, mods: [] });
		wide.mouse({ action: "release", button: "left", row: m17Row, col: 8, mods: [] });
		expect(changed).toEqual([{ item: "multi-hint", value: ["m00", "m17"] }]);

		// 2. Short 50x16 terminal clips choice and multi editor options/scrollbar strictly to contentRows (no footer hits).
		const shortEditing = signal<TspPrefsProps["editing"]>({ row: "choice-hint", option: "c00" });
		const shortTerm = mount(
			() => ({
				layer: (
					<prefs
						title="Short Settings"
						page="general"
						pages={[{ id: "general", label: "General" }]}
						sections={sections}
						focus="choice-hint"
						editing={shortEditing}
					/>
				),
			}),
			{ columns: 50, rows: 16 },
		);
		shortTerm.render();
		const shortScreen = shortTerm.screen();
		const optTop = shortScreen.findIndex(line => line.includes("Choice 00"));
		expect(optTop).toBeGreaterThan(-1);
		const shortBarCol = shortScreen[optTop]!.indexOf("█");
		expect(shortBarCol).toBeGreaterThan(0);
		const footerRow = shortScreen.length - 2;
		// Clicking footer row at barCol must NOT hit a ghost scrollbar or jump the list.
		shortTerm.mouse({ action: "press", button: "left", row: footerRow, col: shortBarCol, mods: [] });
		shortTerm.mouse({ action: "release", button: "left", row: footerRow, col: shortBarCol, mods: [] });
		shortTerm.render();
		expect(shortTerm.screen().some(line => line.includes("Choice 00"))).toBe(true);
		expect(shortTerm.screen().some(line => line.includes("Choice 17"))).toBe(false);

		// Dragging the clipped scrollbar inside contentRows still reaches Choice 17.
		let shortBarEnd = optTop;
		while (shortBarEnd + 1 < footerRow - 1 && /[█│]/.test(shortScreen[shortBarEnd + 1]![shortBarCol] ?? ""))
			shortBarEnd++;
		expect(shortBarEnd).toBeLessThan(footerRow - 1);
		shortTerm.mouse({ action: "press", button: "left", row: optTop, col: shortBarCol, mods: [] });
		shortTerm.mouse({ action: "drag", button: "left", row: shortBarEnd, col: 4, mods: [] });
		shortTerm.mouse({ action: "release", button: "left", row: shortBarEnd, col: 4, mods: [] });
		shortTerm.render();
		expect(shortTerm.screen().some(line => line.includes("Choice 17"))).toBe(true);

		// Same footer non-overflow guarantee for multi editor on short terminal.
		shortEditing.set({ row: "multi-hint", option: "m00" });
		shortTerm.render();
		shortTerm.mouse({ action: "press", button: "left", row: footerRow, col: shortBarCol, mods: [] });
		shortTerm.mouse({ action: "release", button: "left", row: footerRow, col: shortBarCol, mods: [] });
		shortTerm.render();
		expect(shortTerm.screen().some(line => line.includes("Multi 00"))).toBe(true);
		expect(shortTerm.screen().some(line => line.includes("Multi 17"))).toBe(false);
	});

	test("stale prefs scroll pin retires after row or option count change so wheel moves focus", () => {
		const allChoices = Array.from({ length: 20 }, (_, i) => ({
			value: `v${String(i).padStart(2, "0")}`,
			label: `Choice ${String(i).padStart(2, "0")}`,
		}));
		const choiceCount = signal(20);
		const rowCount = signal(24);
		const focus = signal("opt-00");
		const editing = signal<TspPrefsProps["editing"]>(null);

		const term = mount(
			() => ({
				layer: (
					<prefs
						title="Dynamic Settings"
						page="general"
						pages={[{ id: "general", label: "General" }]}
						sections={() => [
							{
								id: "sec",
								title: "General",
								rows: Array.from({ length: rowCount() }, (_, i) => ({
									id: `opt-${String(i).padStart(2, "0")}`,
									label: `Setting ${String(i).padStart(2, "0")}`,
									control:
										i === 0
											? {
													k: "choice" as const,
													style: "menu" as const,
													value: "v00",
													options: allChoices.slice(0, choiceCount()),
												}
											: { k: "switch" as const, on: false },
								})),
							},
						]}
						focus={focus}
						editing={editing}
						onSelect={id => {
							const eq = id.indexOf("=");
							if (eq >= 0) editing.set({ row: id.slice(0, eq), option: id.slice(eq + 1) });
							else focus.set(id);
						}}
					/>
				),
			}),
			{ columns: 72, rows: 18 },
		);
		term.render();

		const screen = term.screen();
		const barRow = screen.findIndex(line => line.includes("Setting 00"));
		expect(barRow).toBeGreaterThan(-1);
		const barCol = screen[barRow]!.indexOf("█");
		expect(barCol).toBeGreaterThan(0);
		let barEnd = barRow;
		while (barEnd + 1 < screen.length && /[█│]/.test(screen[barEnd + 1]![barCol] ?? "")) barEnd++;

		// 1. Pin list at bottom, then change row count from 24 -> 18 while opt-00 remains focused.
		term.mouse({ action: "press", button: "left", row: barEnd, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: barEnd, col: barCol, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Setting 23"))).toBe(true);
		expect(term.screen().some(line => line.includes("Setting 00"))).toBe(false);

		rowCount.set(18);
		term.render();
		expect(term.screen().some(line => line.includes("Setting 00"))).toBe(true);

		// Wheel down must move focus to opt-01 instead of panning Setting 00 offscreen.
		term.mouse({ action: "press", button: "wheel-down", row: barRow + 1, col: 6, mods: [] });
		term.render();
		expect(focus()).toBe("opt-01");
		expect(term.screen().some(line => line.includes("Setting 00"))).toBe(true);

		// 2. Open choice editor, pin at bottom, shrink choice count 20 -> 14, then wheel down advances option.
		focus.set("opt-00");
		editing.set({ row: "opt-00", option: "v00" });
		term.render();
		const optScreen = term.screen();
		const optTop = optScreen.findIndex(line => line.includes("Choice 00"));
		expect(optTop).toBeGreaterThan(-1);
		const optBarCol = optScreen[optTop]!.indexOf("█");
		let optBarEnd = optTop;
		while (optBarEnd + 1 < optScreen.length && /[█│]/.test(optScreen[optBarEnd + 1]![optBarCol] ?? "")) optBarEnd++;

		term.mouse({ action: "press", button: "left", row: optBarEnd, col: optBarCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: optBarEnd, col: optBarCol, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Choice 19"))).toBe(true);
		expect(term.screen().some(line => line.includes("Choice 00"))).toBe(false);

		choiceCount.set(14);
		term.render();
		expect(term.screen().some(line => line.includes("Choice 00"))).toBe(true);

		term.mouse({ action: "press", button: "wheel-down", row: optTop + 1, col: 6, mods: [] });
		term.render();
		expect(editing()?.option).toBe("v01");
		expect(term.screen().some(line => line.includes("Choice 00"))).toBe(true);
	});

	test("generic picker and prefs survive resize round-trips without stale scrollbar meta or resurrected pins", () => {
		const locateBar = (screen: readonly string[]) => {
			const maxCol = Math.max(0, ...screen.map(line => line.length)) - 1;
			for (let col = maxCol; col >= 0; col--) {
				let first = -1;
				let end = -1;
				for (let row = 0; row < screen.length; row++) {
					const ch = screen[row]![col] ?? "";
					if (ch === "█") {
						if (first < 0) first = row;
						end = row;
					} else if (ch === "│" && first >= 0) {
						end = row;
					}
				}
				if (first >= 0) {
					while (first > 0 && screen[first - 1]![col] === "│") first--;
					return { col, first, end };
				}
			}
			return null;
		};

		// 1. Generic <picker> width round-trip 60x16 -> 4x16 -> 60x16 (both unpinned cache hit and pinned retirement).
		const pickerItems = Array.from({ length: 24 }, (_, i) => ({
			id: `item-${String(i).padStart(2, "0")}`,
			label: `Item ${String(i).padStart(2, "0")}`,
		}));
		const pickerSelected = signal("item-00");
		const pickerTerm = mount(
			() => ({
				layer: (
					<picker
						title="Resize Picker"
						items={pickerItems}
						selected={pickerSelected}
						term={{ maxRows: 8 }}
						onSelect={id => pickerSelected.set(id)}
					/>
				),
			}),
			{ columns: 60, rows: 16 },
		);
		pickerTerm.render();
		const pickerBar = locateBar(pickerTerm.screen());
		expect(pickerBar).not.toBeNull();

		// 1a. Unpinned 60x16 -> 4x16 (no scrollbar) -> 60x16 (cache hit): clicking bottom of scrollbar still reaches Item 23.
		pickerTerm.resize(4, 16);
		pickerTerm.render();
		expect(locateBar(pickerTerm.screen())).toBeNull();
		pickerTerm.resize(60, 16);
		pickerTerm.render();
		pickerTerm.mouse({ action: "press", button: "left", row: pickerBar!.end, col: pickerBar!.col, mods: [] });
		pickerTerm.mouse({ action: "release", button: "left", row: pickerBar!.end, col: pickerBar!.col, mods: [] });
		pickerTerm.render();
		expect(pickerTerm.screen().some(line => line.includes("Item 23"))).toBe(true);
		expect(pickerTerm.screen().some(line => line.includes("Item 00"))).toBe(false);

		// 1b. Pinned at 60x16 -> 4x16 (retires pin reactively) -> 60x16: Item 00 returns, Item 23 does not resurrect.
		pickerTerm.resize(4, 16);
		pickerTerm.render();
		pickerTerm.resize(60, 16);
		pickerTerm.render();
		expect(pickerTerm.screen().some(line => line.includes("Item 00"))).toBe(true);
		expect(pickerTerm.screen().some(line => line.includes("Item 23"))).toBe(false);

		// Second round-trip cycle also retires a fresh pin cleanly.
		pickerTerm.mouse({ action: "press", button: "left", row: pickerBar!.end, col: pickerBar!.col, mods: [] });
		pickerTerm.mouse({ action: "release", button: "left", row: pickerBar!.end, col: pickerBar!.col, mods: [] });
		pickerTerm.render();
		expect(pickerTerm.screen().some(line => line.includes("Item 23"))).toBe(true);
		pickerTerm.resize(4, 16);
		pickerTerm.render();
		pickerTerm.resize(60, 16);
		pickerTerm.render();
		expect(pickerTerm.screen().some(line => line.includes("Item 00"))).toBe(true);
		expect(pickerTerm.screen().some(line => line.includes("Item 23"))).toBe(false);

		// 2. <prefs> height round-trips: overflow <-> no-overflow and two-overflow geometry accuracy.
		const prefsChoices = Array.from({ length: 18 }, (_, i) => ({
			value: `c${String(i).padStart(2, "0")}`,
			label: `Choice ${String(i).padStart(2, "0")}`,
		}));
		const prefsFocus = signal("opt-00");
		const prefsEditing = signal<TspPrefsProps["editing"]>(null);
		const prefsQuery = signal("");
		const prefsTerm = mount(
			() => ({
				layer: (
					<prefs
						title="Resize Settings"
						page="general"
						pages={[{ id: "general", label: "General" }]}
						query={prefsQuery}
						sections={[
							{
								id: "sec",
								title: "General",
								rows: Array.from({ length: 24 }, (_, i) => ({
									id: `opt-${String(i).padStart(2, "0")}`,
									label: `Setting ${String(i).padStart(2, "0")}`,
									control:
										i === 0
											? { k: "choice" as const, style: "menu" as const, value: "c00", options: prefsChoices }
											: { k: "switch" as const, on: false },
								})),
							},
						]}
						focus={prefsFocus}
						editing={prefsEditing}
						onSelect={id => {
							const eq = id.indexOf("=");
							if (eq >= 0) prefsEditing.set({ row: id.slice(0, eq), option: id.slice(eq + 1) });
							else prefsFocus.set(id);
						}}
					/>
				),
			}),
			{ columns: 72, rows: 18 },
		);
		prefsTerm.render();
		const bar18 = locateBar(prefsTerm.screen());
		expect(bar18).not.toBeNull();

		// 2a. Unpinned 72x18 -> 72x38 (all fit, no scrollbar) -> 72x18 (cache hit): scrollbar click still reaches Setting 23.
		prefsTerm.resize(72, 38);
		prefsTerm.render();
		expect(locateBar(prefsTerm.screen())).toBeNull();
		prefsTerm.resize(72, 18);
		prefsTerm.render();
		prefsTerm.mouse({ action: "press", button: "left", row: bar18!.end, col: bar18!.col, mods: [] });
		prefsTerm.mouse({ action: "release", button: "left", row: bar18!.end, col: bar18!.col, mods: [] });
		prefsTerm.render();
		expect(prefsTerm.screen().some(line => line.includes("Setting 23"))).toBe(true);
		expect(prefsTerm.screen().some(line => line.includes("Setting 00"))).toBe(false);

		// 2b. Pinned at 72x18 -> 72x38 (retires pin) -> 72x18: Setting 00 returns, Setting 23 does not resurrect, wheel moves focus.
		prefsTerm.resize(72, 38);
		prefsTerm.render();
		prefsTerm.resize(72, 18);
		prefsTerm.render();
		expect(prefsTerm.screen().some(line => line.includes("Setting 00"))).toBe(true);
		expect(prefsTerm.screen().some(line => line.includes("Setting 23"))).toBe(false);
		prefsTerm.mouse({ action: "press", button: "wheel-down", row: bar18!.first + 1, col: 8, mods: [] });
		prefsTerm.render();
		expect(prefsFocus()).toBe("opt-01");
		prefsFocus.set("opt-00");
		prefsTerm.render();

		// Second round-trip cycle starting from warm 72x38 cache also retires a fresh pin.
		prefsTerm.mouse({ action: "press", button: "left", row: bar18!.end, col: bar18!.col, mods: [] });
		prefsTerm.mouse({ action: "release", button: "left", row: bar18!.end, col: bar18!.col, mods: [] });
		prefsTerm.render();
		expect(prefsTerm.screen().some(line => line.includes("Setting 23"))).toBe(true);
		prefsTerm.resize(72, 38);
		prefsTerm.render();
		prefsTerm.resize(72, 18);
		prefsTerm.render();
		expect(prefsTerm.screen().some(line => line.includes("Setting 00"))).toBe(true);
		expect(prefsTerm.screen().some(line => line.includes("Setting 23"))).toBe(false);

		// 2c. Two-overflow height round-trip 72x16 (height=6) -> 72x26 (height=16) -> 72x16: bottom click reaches Setting 23.
		prefsTerm.resize(72, 16);
		prefsTerm.render();
		const bar16 = locateBar(prefsTerm.screen());
		expect(bar16).not.toBeNull();
		expect(bar16!.end - bar16!.first + 1).toBe(6);
		prefsTerm.resize(72, 26);
		prefsTerm.render();
		const bar26 = locateBar(prefsTerm.screen());
		expect(bar26).not.toBeNull();
		expect(bar26!.end - bar26!.first + 1).toBe(16);
		prefsTerm.resize(72, 16);
		prefsTerm.render();
		prefsTerm.mouse({ action: "press", button: "left", row: bar16!.end, col: bar16!.col, mods: [] });
		prefsTerm.mouse({ action: "release", button: "left", row: bar16!.end, col: bar16!.col, mods: [] });
		prefsTerm.render();
		expect(prefsTerm.screen().some(line => line.includes("Setting 23"))).toBe(true);

		// Context key (query) change on list retires scroll pin even when count and focus match.
		prefsQuery.set("Setting");
		prefsTerm.render();
		expect(prefsTerm.screen().some(line => line.includes("Setting 00"))).toBe(true);
		expect(prefsTerm.screen().some(line => line.includes("Setting 23"))).toBe(false);
		prefsQuery.set("");
		prefsTerm.render();
		expect(prefsTerm.screen().some(line => line.includes("Setting 00"))).toBe(true);
		expect(prefsTerm.screen().some(line => line.includes("Setting 23"))).toBe(false);

		// 2d. Open choice editor height round-trip 72x16 -> 72x26 -> 72x16 keeps exact geometry.
		prefsEditing.set({ row: "opt-00", option: "c00" });
		prefsTerm.resize(72, 16);
		prefsTerm.render();
		const optBar16 = locateBar(prefsTerm.screen());
		expect(optBar16).not.toBeNull();
		prefsTerm.resize(72, 26);
		prefsTerm.render();
		const optBar26 = locateBar(prefsTerm.screen());
		expect(optBar26).not.toBeNull();
		expect(optBar26!.end - optBar26!.first).toBeGreaterThan(optBar16!.end - optBar16!.first);
		prefsTerm.resize(72, 16);
		prefsTerm.render();
		prefsTerm.mouse({ action: "press", button: "left", row: optBar16!.end, col: optBar16!.col, mods: [] });
		prefsTerm.mouse({ action: "release", button: "left", row: optBar16!.end, col: optBar16!.col, mods: [] });
		prefsTerm.render();
		expect(prefsTerm.screen().some(line => line.includes("Choice 17"))).toBe(true);

		// Context key (draft) change on option editor retires scroll pin even when count and option match.
		prefsEditing.set({ row: "opt-00", option: "c00", draft: "Choice" });
		prefsTerm.render();
		expect(prefsTerm.screen().some(line => line.includes("Choice 00"))).toBe(true);
		expect(prefsTerm.screen().some(line => line.includes("Choice 17"))).toBe(false);
		prefsEditing.set({ row: "opt-00", option: "c00" });
		prefsTerm.render();
		expect(prefsTerm.screen().some(line => line.includes("Choice 00"))).toBe(true);
		expect(prefsTerm.screen().some(line => line.includes("Choice 17"))).toBe(false);
	});

	test("onKey-consumed navigation keys and prefs sectionFocus Tab unpin manual scroll without firing on modifiers or releases", () => {
		const locateBar = (screen: readonly string[]) => {
			const maxCol = Math.max(0, ...screen.map(line => line.length)) - 1;
			for (let col = maxCol; col >= 0; col--) {
				let first = -1;
				let end = -1;
				for (let row = 0; row < screen.length; row++) {
					const ch = screen[row]![col] ?? "";
					if (ch === "█") {
						if (first < 0) first = row;
						end = row;
					} else if (ch === "│" && first >= 0) {
						end = row;
					}
				}
				if (first >= 0) {
					while (first > 0 && screen[first - 1]![col] === "│") first--;
					return { col, first, end };
				}
			}
			return null;
		};

		// 1. Generic <picker> whose onKey intercepts boundary navigation keys without changing selection.
		const pickerItems = Array.from({ length: 24 }, (_, i) => ({
			id: `item-${String(i).padStart(2, "0")}`,
			label: `Item ${String(i).padStart(2, "0")}`,
		}));
		let pickerNode!: UiNode;
		const pickerTerm = mount(
			() => ({
				layer: (
					<picker
						ref={node => {
							pickerNode = node;
						}}
						title="Intercepted Picker"
						items={pickerItems}
						selected="item-00"
						term={{ maxRows: 8 }}
						onKey={() => true}
					/>
				),
			}),
			{ columns: 60, rows: 16 },
		);
		pickerTerm.focus(pickerNode);
		pickerTerm.render();
		const pickerBar = locateBar(pickerTerm.screen());
		expect(pickerBar).not.toBeNull();

		const pinPickerBottom = () => {
			pickerTerm.mouse({ action: "press", button: "left", row: pickerBar!.end, col: pickerBar!.col, mods: [] });
			pickerTerm.mouse({ action: "release", button: "left", row: pickerBar!.end, col: pickerBar!.col, mods: [] });
			pickerTerm.render();
			expect(pickerTerm.screen().some(line => line.includes("Item 23"))).toBe(true);
			expect(pickerTerm.screen().some(line => line.includes("Item 00"))).toBe(false);
		};

		// Non-navigation keys (bare modifier or key release) must not clear the manual pin.
		pinPickerBottom();
		pickerTerm.press("shift");
		pickerTerm.press("up", { kind: "release" });
		pickerTerm.render();
		expect(pickerTerm.screen().some(line => line.includes("Item 23"))).toBe(true);
		expect(pickerTerm.screen().some(line => line.includes("Item 00"))).toBe(false);

		// Intercepted navigation keys clear the pin via Widget.onKeyHandled;
		// bare Left/Right do not (query editors use them for caret movement unless declared in term.navKeys).
		for (const key of ["up", "home", "pageUp", "alt+up"]) {
			pinPickerBottom();
			pickerTerm.press(key);
			pickerTerm.render();
			expect(pickerTerm.screen().some(line => line.includes("Item 00"))).toBe(true);
			expect(pickerTerm.screen().some(line => line.includes("Item 23"))).toBe(false);
		}
		pinPickerBottom();
		pickerTerm.press("left");
		pickerTerm.press("right");
		pickerTerm.render();
		expect(pickerTerm.screen().some(line => line.includes("Item 23"))).toBe(true);
		expect(pickerTerm.screen().some(line => line.includes("Item 00"))).toBe(false);

		// 2. <prefs> with two sections: Tab entering/exiting sectionFocus and external sectionFocus toggle unpin cleanly.
		const sectionFocus = signal(false);
		let prefsNode!: UiNode;
		const prefsTerm = mount(
			() => ({
				layer: (
					<prefs
						ref={node => {
							prefsNode = node;
						}}
						title="Section Focus Settings"
						page="general"
						pages={[{ id: "general", label: "General" }]}
						sections={[
							{
								id: "sec-1",
								title: "Section 1",
								rows: Array.from({ length: 12 }, (_, i) => ({
									id: `opt-${String(i).padStart(2, "0")}`,
									label: `Setting ${String(i).padStart(2, "0")}`,
									control: { k: "switch" as const, on: false },
								})),
							},
							{
								id: "sec-2",
								title: "Section 2",
								rows: Array.from({ length: 12 }, (_, i) => ({
									id: `opt-${String(i + 12).padStart(2, "0")}`,
									label: `Setting ${String(i + 12).padStart(2, "0")}`,
									control: { k: "switch" as const, on: false },
								})),
							},
						]}
						focus="opt-00"
						term={() => ({ sectionFocus: sectionFocus() || undefined })}
						onKey={key => {
							if (key.kind === "release") return true;
							if (key.id === "tab" || key.id === "shift+tab") {
								sectionFocus.set(!sectionFocus());
								return true;
							}
							if (key.id === "up" || key.id === "shift") return true;
							return false;
						}}
					/>
				),
			}),
			{ columns: 72, rows: 16 },
		);
		prefsTerm.focus(prefsNode);
		prefsTerm.render();
		const prefsBar = locateBar(prefsTerm.screen());
		expect(prefsBar).not.toBeNull();

		const pinPrefsBottom = () => {
			prefsTerm.mouse({ action: "press", button: "left", row: prefsBar!.end, col: prefsBar!.col, mods: [] });
			prefsTerm.mouse({ action: "release", button: "left", row: prefsBar!.end, col: prefsBar!.col, mods: [] });
			prefsTerm.render();
			expect(prefsTerm.screen().some(line => line.includes("Setting 23"))).toBe(true);
			expect(prefsTerm.screen().some(line => line.includes("Section 1"))).toBe(false);
		};

		// Modifier or release key consumed by onKey keeps the pin intact.
		pinPrefsBottom();
		prefsTerm.press("shift");
		prefsTerm.press("tab", { kind: "release" });
		prefsTerm.render();
		expect(prefsTerm.screen().some(line => line.includes("Setting 23"))).toBe(true);
		expect(prefsTerm.screen().some(line => line.includes("Section 1"))).toBe(false);

		// Pressing Tab enters sectionFocus, unpins viewport, and reveals the focused Section 1 heading.
		prefsTerm.press("tab");
		prefsTerm.render();
		expect(sectionFocus()).toBe(true);
		expect(prefsTerm.screen().some(line => line.includes("Section 1"))).toBe(true);
		expect(prefsTerm.screen().some(line => line.includes("Setting 00"))).toBe(true);
		expect(prefsTerm.screen().some(line => line.includes("Setting 23"))).toBe(false);

		// Pressing Shift+Tab while pinned under sectionFocus also unpins cleanly.
		pinPrefsBottom();
		prefsTerm.press("shift+tab");
		prefsTerm.render();
		expect(sectionFocus()).toBe(false);
		expect(prefsTerm.screen().some(line => line.includes("Section 1"))).toBe(true);
		expect(prefsTerm.screen().some(line => line.includes("Setting 23"))).toBe(false);

		// Boundary navigation key consumed by onKey without changing focus unpins via onKeyHandled.
		pinPrefsBottom();
		prefsTerm.press("up");
		prefsTerm.render();
		expect(prefsTerm.screen().some(line => line.includes("Section 1"))).toBe(true);
		expect(prefsTerm.screen().some(line => line.includes("Setting 23"))).toBe(false);

		// External sectionFocus toggle (without key input) retires the pin via listKey and never revives it on toggle back.
		pinPrefsBottom();
		sectionFocus.set(true);
		prefsTerm.render();
		expect(prefsTerm.screen().some(line => line.includes("Section 1"))).toBe(true);
		expect(prefsTerm.screen().some(line => line.includes("Setting 23"))).toBe(false);
		sectionFocus.set(false);
		prefsTerm.render();
		expect(prefsTerm.screen().some(line => line.includes("Section 1"))).toBe(true);
		expect(prefsTerm.screen().some(line => line.includes("Setting 23"))).toBe(false);
	});

	test("default prefs list and open choice/multi editors preserve manual scroll pin on bare modifiers and unrecognized keys", () => {
		const locateBar = (screen: readonly string[]) => {
			const maxCol = Math.max(0, ...screen.map(line => line.length)) - 1;
			for (let col = maxCol; col >= 0; col--) {
				let first = -1;
				let end = -1;
				for (let row = 0; row < screen.length; row++) {
					const ch = screen[row]![col] ?? "";
					if (ch === "█") {
						if (first < 0) first = row;
						end = row;
					} else if (ch === "│" && first >= 0) {
						end = row;
					}
				}
				if (first >= 0) {
					while (first > 0 && screen[first - 1]![col] === "│") first--;
					return { col, first, end };
				}
			}
			return null;
		};

		const choiceOptions = Array.from({ length: 18 }, (_, i) => ({
			value: `c${String(i).padStart(2, "0")}`,
			label: `Choice ${String(i).padStart(2, "0")}`,
		}));
		const multiOptions = Array.from({ length: 18 }, (_, i) => ({
			value: `m${String(i).padStart(2, "0")}`,
			label: `Multi ${String(i).padStart(2, "0")}`,
		}));
		const orderedOptions = Array.from({ length: 18 }, (_, i) => ({
			value: `o${String(i).padStart(2, "0")}`,
			label: `Ordered ${String(i).padStart(2, "0")}`,
		}));

		const focus = signal("opt-00");
		const editing = signal<TspPrefsProps["editing"]>(null);
		const multiValues = signal<string[]>(["m00"]);
		const orderedValues = signal<string[]>(["o00", "o01"]);
		const switchOn = signal(false);
		let prefsNode!: UiNode;
		const term = mount(
			() => ({
				layer: (
					<prefs
						ref={node => {
							prefsNode = node;
						}}
						title="Direct Prefs Keys"
						page="general"
						pages={[{ id: "general", label: "General" }]}
						sections={() => [
							{
								id: "main",
								title: "Main",
								rows: [
									{
										id: "opt-00",
										label: "Choice Setting",
										control: {
											k: "choice" as const,
											style: "menu" as const,
											value: "c00",
											options: choiceOptions,
										},
									},
									{
										id: "opt-01",
										label: "Multi Setting",
										control: { k: "multi" as const, values: multiValues(), options: multiOptions },
									},
									{
										id: "opt-02",
										label: "Ordered Multi Setting",
										control: {
											k: "multi" as const,
											ordered: true,
											values: orderedValues(),
											options: orderedOptions,
										},
									},
									{
										id: "opt-03",
										label: "Toggle Setting",
										control: { k: "switch" as const, on: switchOn() },
									},
									...Array.from({ length: 20 }, (_, i) => ({
										id: `opt-${String(i + 4).padStart(2, "0")}`,
										label: `Setting ${String(i + 4).padStart(2, "0")}`,
										control: { k: "switch" as const, on: false },
									})),
								],
							},
						]}
						focus={focus}
						editing={editing}
						onSelect={id => {
							const eq = id.indexOf("=");
							if (eq >= 0) editing.set({ row: id.slice(0, eq), option: id.slice(eq + 1) });
							else focus.set(id);
						}}
						onChange={event => {
							if (!("item" in event)) return;
							if (event.item === "opt-01" && Array.isArray(event.value))
								multiValues.set(event.value as string[]);
							else if (event.item === "opt-02" && Array.isArray(event.value))
								orderedValues.set(event.value as string[]);
							else if (event.item === "opt-03" && typeof event.value === "boolean") switchOn.set(event.value);
						}}
					/>
				),
			}),
			{ columns: 72, rows: 18 },
		);
		term.focus(prefsNode);
		term.render();

		// 1. List mode without onKey: bare modifiers and unrecognized keys keep PREFS_SCROLL pinned; real action keys clear it.
		const listBar = locateBar(term.screen());
		expect(listBar).not.toBeNull();
		const pinListBottom = () => {
			term.mouse({ action: "press", button: "left", row: listBar!.end, col: listBar!.col, mods: [] });
			term.mouse({ action: "release", button: "left", row: listBar!.end, col: listBar!.col, mods: [] });
			term.render();
			expect(term.screen().some(line => line.includes("Setting 23"))).toBe(true);
			expect(term.screen().some(line => line.includes("Choice Setting"))).toBe(false);
		};

		pinListBottom();
		for (const key of ["shift", "ctrl", "alt", "super", "f1"]) {
			term.press(key);
			term.render();
			expect(term.screen().some(line => line.includes("Setting 23"))).toBe(true);
			expect(term.screen().some(line => line.includes("Choice Setting"))).toBe(false);
		}
		term.press("down");
		term.render();
		expect(focus()).toBe("opt-01");
		expect(term.screen().some(line => line.includes("Multi Setting"))).toBe(true);
		expect(term.screen().some(line => line.includes("Setting 23"))).toBe(false);

		focus.set("opt-03");
		term.render();
		pinListBottom();
		term.press("space");
		term.render();
		expect(switchOn()).toBe(true);
		expect(term.screen().some(line => line.includes("Toggle Setting"))).toBe(true);
		expect(term.screen().some(line => line.includes("Setting 23"))).toBe(false);

		// 2. Open choice editor without onKey: bare modifiers and unrecognized keys keep PREFS_OPTION_SCROLL pinned.
		focus.set("opt-00");
		editing.set({ row: "opt-00", option: "c00" });
		term.render();
		const choiceBar = locateBar(term.screen());
		expect(choiceBar).not.toBeNull();
		term.mouse({ action: "press", button: "left", row: choiceBar!.end, col: choiceBar!.col, mods: [] });
		term.mouse({ action: "release", button: "left", row: choiceBar!.end, col: choiceBar!.col, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Choice 17"))).toBe(true);
		expect(term.screen().some(line => line.includes("Choice 00"))).toBe(false);

		for (const key of ["shift", "ctrl", "alt", "super", "f1"]) {
			term.press(key);
			term.render();
			expect(term.screen().some(line => line.includes("Choice 17"))).toBe(true);
			expect(term.screen().some(line => line.includes("Choice 00"))).toBe(false);
		}
		term.press("home");
		term.render();
		expect(term.screen().some(line => line.includes("Choice 00"))).toBe(true);
		expect(term.screen().some(line => line.includes("Choice 17"))).toBe(false);

		// 3. Open unordered multi editor without onKey: bare modifiers, unrecognized keys, and inactive reorder keys keep pin.
		focus.set("opt-01");
		editing.set({ row: "opt-01", option: "m00" });
		term.render();
		const multiBar = locateBar(term.screen());
		expect(multiBar).not.toBeNull();
		term.mouse({ action: "press", button: "left", row: multiBar!.end, col: multiBar!.col, mods: [] });
		term.mouse({ action: "release", button: "left", row: multiBar!.end, col: multiBar!.col, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Multi 17"))).toBe(true);
		expect(term.screen().some(line => line.includes("Multi 00"))).toBe(false);

		for (const key of ["shift", "ctrl", "alt", "super", "f1", "left", "right"]) {
			term.press(key);
			term.render();
			expect(term.screen().some(line => line.includes("Multi 17"))).toBe(true);
			expect(term.screen().some(line => line.includes("Multi 00"))).toBe(false);
		}
		term.press("1", { text: "1" });
		term.render();
		expect(term.screen().some(line => line.includes("Multi 17"))).toBe(true);
		expect(term.screen().some(line => line.includes("Multi 00"))).toBe(false);

		term.press("space");
		term.render();
		expect(multiValues()).toEqual([]);
		expect(term.screen().some(line => line.includes("Multi 00"))).toBe(true);
		expect(term.screen().some(line => line.includes("Multi 17"))).toBe(false);

		// 4. Open ordered multi editor without onKey: bare modifiers keep pin, ordered reorder keys clear it.
		focus.set("opt-02");
		editing.set({ row: "opt-02", option: "o00" });
		term.render();
		const orderedBar = locateBar(term.screen());
		expect(orderedBar).not.toBeNull();
		term.mouse({ action: "press", button: "left", row: orderedBar!.end, col: orderedBar!.col, mods: [] });
		term.mouse({ action: "release", button: "left", row: orderedBar!.end, col: orderedBar!.col, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("Ordered 17"))).toBe(true);
		expect(term.screen().some(line => line.includes("Ordered 00"))).toBe(false);

		for (const key of ["shift", "ctrl", "alt", "super", "f1"]) {
			term.press(key);
			term.render();
			expect(term.screen().some(line => line.includes("Ordered 17"))).toBe(true);
			expect(term.screen().some(line => line.includes("Ordered 00"))).toBe(false);
		}
		term.press("right");
		term.render();
		expect(orderedValues()).toEqual(["o01", "o00"]);
		expect(term.screen().some(line => line.includes("Ordered 00"))).toBe(true);
		expect(term.screen().some(line => line.includes("Ordered 17"))).toBe(false);
	});
});

describe("review regression coverage (wheel bursts, thumb click, prefs drag, list/menu/picker contracts)", () => {
	test("pinned picker wheel burst advances by two steps across two backend.dispatch() calls before one render", () => {
		const selected = signal("item-00");
		const items = Array.from({ length: 20 }, (_, i) => ({
			id: `item-${String(i).padStart(2, "0")}`,
			label: `Item ${String(i).padStart(2, "0")}`,
		}));
		const term = mount(
			() => ({
				layer: (
					<picker
						title="Burst Picker"
						items={items}
						selected={selected}
						term={{ maxRows: 6 }}
						onSelect={id => selected.set(id)}
					/>
				),
			}),
			{ columns: 50, rows: 14 },
		);

		const screen0 = term.screen();
		const row0 = screen0.findIndex(line => line.includes("Item 00"));
		const barCol = screen0[row0]!.indexOf("█");
		// Jump to start=3 (middle) so the picker is pinned, then move up to start=1.
		term.mouse({ action: "press", button: "left", row: row0 + 2, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: row0 + 2, col: barCol, mods: [] });
		term.render();
		const before = term.screen();
		const firstLineBefore = before[row0]!;
		const matchBefore = /Item (\d\d)/.exec(firstLineBefore);
		expect(matchBefore).not.toBeNull();
		const startBefore = Number(matchBefore![1]);

		// Dispatch two wheel-down reports before a single render.
		term.backend.dispatch({
			type: "mouse",
			mouse: { action: "press", button: "wheel-down", row: row0 + 1, col: 6, mods: [] },
		});
		term.backend.dispatch({
			type: "mouse",
			mouse: { action: "press", button: "wheel-down", row: row0 + 1, col: 6, mods: [] },
		});
		term.render();
		const firstLineAfter = term.screen()[row0]!;
		const matchAfter = /Item (\d\d)/.exec(firstLineAfter);
		expect(matchAfter).not.toBeNull();
		expect(Number(matchAfter![1])).toBe(startBefore + 2);
	});

	test("clicking a rounded scrollbar thumb without dragging preserves start=1 (20 items, 6 visible)", () => {
		const selected = signal("item-00");
		const items = Array.from({ length: 20 }, (_, i) => ({
			id: `item-${String(i).padStart(2, "0")}`,
			label: `Item ${String(i).padStart(2, "0")}`,
		}));
		const term = mount(
			() => ({
				layer: (
					<picker
						title="Thumb Click"
						items={items}
						selected={selected}
						term={{ maxRows: 6 }}
						onSelect={id => selected.set(id)}
					/>
				),
			}),
			{ columns: 50, rows: 14 },
		);

		const screen0 = term.screen();
		const row0 = screen0.findIndex(line => line.includes("Item 00"));
		const barCol = screen0[row0]!.indexOf("█");
		// Pin to bottom, then wheel up until start=1 (drawn thumb sits at row 0 due to rounding).
		term.mouse({ action: "press", button: "left", row: row0 + 5, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: row0 + 5, col: barCol, mods: [] });
		term.render();
		// Scroll up from start=14 to start=1 (13 wheel-up steps).
		for (let i = 0; i < 13; i++) {
			term.mouse({ action: "press", button: "wheel-up", row: row0 + 1, col: 6, mods: [] });
		}
		term.render();
		expect(term.screen()[row0]).toContain("Item 01");
		expect(term.screen()[row0]![barCol]).toBe("█");

		// Press and release at row 0 without vertical movement: must stay at Item 01 (not snap back to Item 00).
		term.mouse({ action: "press", button: "left", row: row0, col: barCol, mods: [] });
		term.mouse({ action: "drag", button: "left", row: row0, col: barCol - 2, mods: [] });
		term.mouse({ action: "release", button: "left", row: row0, col: barCol - 2, mods: [] });
		term.render();
		expect(term.screen()[row0]).toContain("Item 01");
		expect(term.screen().some(line => line.includes("Item 00"))).toBe(false);

		// Dragging down then back up to row 0 IS a drag and moves to Item 00.
		term.mouse({ action: "press", button: "left", row: row0, col: barCol, mods: [] });
		term.mouse({ action: "drag", button: "left", row: row0 + 2, col: barCol, mods: [] });
		term.mouse({ action: "drag", button: "left", row: row0, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: row0, col: barCol, mods: [] });
		term.render();
		expect(term.screen()[row0]).toContain("Item 00");
	});

	test("unfocused fullscreen wheel scrolls picker without leaving stuck hover highlight", () => {
		const selected = signal("item-00");
		const items = Array.from({ length: 12 }, (_, i) => ({
			id: `item-${String(i).padStart(2, "0")}`,
			label: `Item ${String(i).padStart(2, "0")}`,
		}));
		const term = mount(
			() => ({
				layer: (
					<picker
						title="Unfocused Wheel"
						items={items}
						selected={selected}
						term={{ maxRows: 6 }}
						onSelect={id => selected.set(id)}
					/>
				),
			}),
			{ columns: 50, rows: 14, screen: () => "fullscreen" },
		);

		const row2 = term.screen().findIndex(line => line.includes("Item 02"));
		expect(row2).toBeGreaterThan(-1);
		// Focus out, then deliver a wheel report: wheel must scroll, hover must stay clear.
		term.backend.dispatch({ type: "focus", focused: false });
		term.render();
		term.mouse({ action: "press", button: "wheel-down", row: row2, col: 6, mods: [] });
		term.render();
		expect(selected()).toBe("item-01");
		expect(term.rows()[row2]).not.toContain(selectedBgSgr);
	});

	test("prefs multi-select option drag released over scrollbar clears PREFS_DRAG", () => {
		const options = Array.from({ length: 18 }, (_, i) => ({
			value: `o${String(i).padStart(2, "0")}`,
			label: `Option ${String(i).padStart(2, "0")}`,
		}));
		const values = signal<string[]>(["o00", "o01", "o02"]);
		const changes: unknown[] = [];
		const term = mount(
			() => ({
				layer: (
					<prefs
						title="Prefs Drag Cleanup"
						page="general"
						pages={[{ id: "general", label: "General" }]}
						sections={[
							{
								id: "main",
								title: "Main",
								rows: [
									{
										id: "ordered",
										label: "Ordered",
										control: { k: "multi", ordered: true, values: values(), options },
									},
								],
							},
						]}
						focus="ordered"
						editing={{ row: "ordered", option: "o00" }}
						onChange={event => {
							changes.push(event.value);
							if (Array.isArray(event.value)) values.set(event.value as string[]);
						}}
					/>
				),
			}),
			{ columns: 70, rows: 18 },
		);

		const screen = term.screen();
		const row0 = screen.findIndex(line => line.includes("Option 00"));
		const row1 = screen.findIndex(line => line.includes("Option 01"));
		expect(row0).toBeGreaterThan(-1);
		expect(row1).toBeGreaterThan(-1);
		const barCol = screen[row0]!.indexOf("█");
		expect(barCol).toBeGreaterThan(0);

		// Press Option 00, drag onto Option 01 (arms reorder), drag onto scrollbar column, and release there.
		term.mouse({ action: "press", button: "left", row: row0, col: 8, mods: [] });
		term.mouse({ action: "drag", button: "left", row: row1, col: 8, mods: [] });
		term.mouse({ action: "drag", button: "left", row: row1, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: row1, col: barCol, mods: [] });
		term.render();
		expect(changes).toEqual([]);

		// A later right-button release (or even left release) over an option must not commit the canceled drag.
		term.mouse({ action: "release", button: "right", row: row1, col: 8, mods: [] });
		term.mouse({ action: "release", button: "left", row: row1, col: 8, mods: [] });
		term.render();
		expect(changes).toEqual([]);
		expect(values()).toEqual(["o00", "o01", "o02"]);
	});

	test("list widget preserves select-only clicks, disabled rules, hidden-child exclusion, and plain wheel pass-through", () => {
		// 1. Select-only list: clicking an already-selected enabled row still emits select; disabled does not re-fire.
		const selected1 = signal("a");
		const clicks1: string[] = [];
		const selectOnly = mount(
			() => ({
				dock: (
					<list
						selected={selected1}
						onSelect={item => {
							clicks1.push(item);
							selected1.set(item);
						}}
					>
						<item key="a" label="Alpha" />
						<item key="b" label="Beta" disabled />
					</list>
				),
			}),
			{ columns: 30, rows: 5, screen: () => "fullscreen" },
		);
		const rowOf = (t: TestTerminal, label: string) => t.screen().findIndex(line => line.includes(label));
		selectOnly.mouse({ action: "press", button: "left", row: rowOf(selectOnly, "Alpha"), col: 2, mods: [] });
		expect(clicks1).toEqual(["a"]);
		selectOnly.mouse({ action: "press", button: "left", row: rowOf(selectOnly, "Beta"), col: 2, mods: [] });
		expect(clicks1).toEqual(["a", "b"]);
		selectOnly.mouse({ action: "press", button: "left", row: rowOf(selectOnly, "Beta"), col: 2, mods: [] });
		expect(clicks1).toEqual(["a", "b"]);

		// 2. Hidden keyed children excluded from keyboard, wheel, Enter, and overflow stepIntoHidden; disabled skipped.
		const selected2 = signal("a");
		const events2: string[] = [];
		let listNode!: UiNode;
		const withHidden = mount(
			() => ({
				layer: (
					<list
						ref={node => {
							listNode = node;
						}}
						selected={selected2}
						max={2}
						onSelect={item => {
							events2.push(`select:${item}`);
							selected2.set(item);
						}}
						onActivate={item => events2.push(`activate:${item}`)}
					>
						<item key="a" label="Visible A" />
						<item key="h" label="Hidden Row" hidden />
						<item key="d" label="Disabled D" disabled />
						<item key="b" label="Visible B" />
					</list>
				),
			}),
			{ columns: 40, rows: 6 },
		);
		withHidden.focus(listNode);
		withHidden.render();
		expect(withHidden.screen().some(line => line.includes("Hidden Row"))).toBe(false);

		// Down skips both hidden "h" and disabled "d", landing on "b".
		withHidden.press("down");
		expect(selected2()).toBe("b");
		expect(events2).toEqual(["select:b"]);

		// Wheel up skips both disabled "d" and hidden "h", landing back on "a".
		withHidden.mouse({ action: "press", button: "wheel-up", row: rowOf(withHidden, "Visible B"), col: 2, mods: [] });
		expect(selected2()).toBe("a");
		expect(events2).toEqual(["select:b", "select:a"]);

		// Clicking overflow "… more" skips hidden "h" and disabled "d" to land on "b".
		const moreRow = withHidden.screen().findIndex(line => line.includes("more"));
		expect(moreRow).toBeGreaterThan(-1);
		withHidden.mouse({ action: "press", button: "left", row: moreRow, col: 2, mods: [] });
		expect(selected2()).toBe("b");

		// Even if external state points at a hidden key, Enter never activates it.
		selected2.set("h");
		withHidden.render();
		withHidden.press("enter");
		expect(events2.filter(e => e.startsWith("activate:"))).toEqual([]);

		// 3. Plain non-selectable list leaves wheel to fullscreen transcript.
		const many = Array.from({ length: 20 }, (_, i) => `line ${i}`);
		const plain = mount(
			() => ({
				main: [
					<rows lines={many} />,
					<list>
						<item key="x" label="Plain bullet" />
					</list>,
				],
				dock: <rows lines={["draft"]} />,
			}),
			{ columns: 30, rows: 6, screen: () => "fullscreen" },
		);
		const bulletRow = rowOf(plain, "Plain bullet");
		expect(bulletRow).toBeGreaterThanOrEqual(0);
		expect(plain.backend.following).toBe(true);
		plain.mouse({ action: "press", button: "wheel-up", row: bulletRow, col: 2, mods: [] });
		expect(plain.backend.following).toBe(false);
	});

	test("open menu handles wheel over headers, separators, and disabled rows without making them clickable", () => {
		const active = signal<string | undefined>("first");
		const actions: string[] = [];
		const toggles: boolean[] = [];
		const transcript = Array.from({ length: 30 }, (_, i) => `transcript row ${i}`);
		const term = mount(
			() => ({
				main: <rows lines={transcript} />,
				dock: (
					<menu
						text="Actions"
						open={true}
						active={active}
						items={[
							{ header: "Section Header" },
							{ id: "first", label: "First Action" },
							"-",
							{ id: "disabled", label: "Disabled Action", disabled: true },
							{ id: "second", label: "Second Action" },
						]}
						onSelect={id => active.set(id)}
						onAction={act => actions.push(act)}
						onToggle={collapsed => toggles.push(collapsed)}
					/>
				),
			}),
			{ columns: 50, rows: 14, screen: () => "fullscreen" },
		);

		const screen = term.screen();
		const headerRow = screen.findIndex(line => line.includes("Section Header"));
		const sepRow = screen.findIndex(line => line.includes("├──"));
		const disabledRow = screen.findIndex(line => line.includes("Disabled Action"));
		expect(headerRow).toBeGreaterThan(-1);
		expect(sepRow).toBeGreaterThan(-1);
		expect(disabledRow).toBeGreaterThan(-1);
		expect(term.backend.following).toBe(true);

		// Wheel over header, separator, and disabled row steps active item without scrolling transcript.
		term.mouse({ action: "press", button: "wheel-down", row: headerRow, col: 4, mods: [] });
		expect(active()).toBe("second");
		expect(term.backend.following).toBe(true);
		term.mouse({ action: "press", button: "wheel-up", row: sepRow, col: 4, mods: [] });
		expect(active()).toBe("first");
		expect(term.backend.following).toBe(true);
		term.mouse({ action: "press", button: "wheel-down", row: disabledRow, col: 4, mods: [] });
		expect(active()).toBe("second");
		expect(term.backend.following).toBe(true);

		// Left-clicking header, separator, or disabled row does not trigger action, toggle, or select.
		const beforeActive = active();
		for (const row of [headerRow, sepRow, disabledRow]) {
			term.mouse({ action: "press", button: "left", row, col: 4, mods: [] });
		}
		expect(actions).toEqual([]);
		expect(toggles).toEqual([]);
		expect(active()).toBe(beforeActive);
	});

	test("picker wheel after same-frame query change does not revive stale pin, and clicking first visible option keeps it in place for confirmation", () => {
		const query = signal("");
		const selected = signal("item-00");
		const activated: string[] = [];
		const makeItems = (prefix: string) =>
			Array.from({ length: 20 }, (_, i) => ({
				id: `item-${String(i).padStart(2, "0")}`,
				label: `${prefix} ${String(i).padStart(2, "0")}`,
			}));
		const items = signal(makeItems("Alpha"));
		const term = mount(
			() => ({
				layer: (
					<picker
						title="Query + Click"
						query={query}
						items={items}
						selected={selected}
						term={{ maxRows: 6 }}
						onSelect={id => selected.set(id)}
						onActivate={id => activated.push(id)}
					/>
				),
			}),
			{ columns: 50, rows: 14 },
		);

		const screen0 = term.screen();
		const row0 = screen0.findIndex(line => line.includes("Alpha 00"));
		const barCol = screen0[row0]!.indexOf("█");
		// Pin to bottom (start = 14 -> items 14..19 visible).
		term.mouse({ action: "press", button: "left", row: row0 + 5, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: row0 + 5, col: barCol, mods: [] });
		term.render();
		expect(term.screen()[row0]).toContain("Alpha 14");

		// 1. Item 12: clicking first visible option (Alpha 14) keeps it at row0 so a second click at row0 activates it.
		term.mouse({ action: "press", button: "left", row: row0, col: 6, mods: [] });
		term.render();
		expect(selected()).toBe("item-14");
		expect(term.screen()[row0]).toContain("Alpha 14");
		term.mouse({ action: "press", button: "left", row: row0, col: 6, mods: [] });
		term.render();
		expect(activated).toEqual(["item-14"]);

		// After clicking back to selection-following, wheel moves selection cleanly.
		term.mouse({ action: "press", button: "wheel-down", row: row0, col: 6, mods: [] });
		term.render();
		expect(selected()).toBe("item-15");

		// 2. Item 8: pin again with selected=item-00, then in ONE frame change query (same count & selected) + wheel-down before render.
		selected.set("item-00");
		term.render();
		term.mouse({ action: "press", button: "left", row: row0 + 5, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: row0 + 5, col: barCol, mods: [] });
		term.render();
		expect(term.screen()[row0]).toContain("Alpha 14");

		query.set("beta");
		items.set(makeItems("Beta"));
		term.backend.dispatch({
			type: "mouse",
			mouse: { action: "press", button: "wheel-down", row: row0 + 1, col: 6, mods: [] },
		});
		term.render();
		// Must NOT revive stale start=14/15 under the new query; wheel must advance selection from item-00 -> item-01.
		expect(selected()).toBe("item-01");
		expect(term.screen().some(line => line.includes("Beta 01"))).toBe(true);
		expect(term.screen().some(line => line.includes("Beta 15"))).toBe(false);
	});
});
