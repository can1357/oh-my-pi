/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { type Signal, signal, type UiEvent } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { createTestTerminal, type TestTerminal, type TestTerminalOptions } from "@oh-my-pi/pi-tui/testing/terminal";
import { TranscriptWheel } from "../../src/term/transcript-wheel";

let term: TestTerminal;
let copied: string[];

function mount(lines: readonly string[] | Signal<readonly string[]>, options: TestTerminalOptions = {}) {
	copied = [];
	const layer = signal(false);
	term = createTestTerminal(
		() => ({
			main: <rows lines={lines} />,
			dock: <rows lines={["draft"]} />,
			layer: () =>
				layer() ? (
					<overlay modal>
						<rows lines={["dialog"]} />
					</overlay>
				) : undefined,
		}),
		{ columns: 20, rows: 6, screen: () => "fullscreen", copySelection: text => copied.push(text), ...options },
	);
	return layer;
}

function mouse(
	action: MouseEvent["action"],
	row: number,
	col: number,
	button: MouseEvent["button"] = "left",
	mods: MouseEvent["mods"] = [],
): void {
	term.mouse({ action, row, col, button, mods });
}

function click(row: number, col: number): void {
	mouse("press", row, col);
	mouse("release", row, col);
}

const many = Array.from({ length: 20 }, (_, i) => `line ${i}`);

afterEach(() => {
	term?.dispose();
	vi.useRealTimers();
});

describe("fullscreen transcript pointer", () => {
	it("reverse-drags complete graphemes across styled/link boundaries and copies only plain selected rows", () => {
		const link = "\x1b]8;;https://example.test\x1b\\";
		mount([`A${link}👩‍💻\x1b]8;;\x1b\\Z`, "\x1b[33m中é.\x1b[0m"]);
		mouse("press", 1, 2);
		mouse("drag", 0, 2); // the second cell of the ZWJ grapheme
		expect(term.rows()[0]).toContain("\x1b[7m👩‍💻\x1b[27m");
		expect(copied).toEqual([]);
		mouse("release", 0, 2, "none");
		expect(copied).toEqual(["👩‍💻Z\n中é"]);
		expect(term.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("👩‍💻Z\n中é");
	});

	it("treats repeated clicks on a path as word then row, and a timed-out single click as no selection", () => {
		mount(["see src/a-b.ts now"]);
		click(0, 6);
		click(0, 9); // same path, different physical cell
		click(0, 8);
		expect(copied).toEqual(["src/a-b.ts", "see src/a-b.ts now"]);
		term.tick(501);
		click(0, 9);
		expect(term.backend.copySelection()).toBe(false);
	});

	it("keeps the press word when a double-click drag reverses across it", () => {
		mount(["one two three"], { copyOnSelect: () => false });
		click(0, 5);
		mouse("press", 0, 6);
		mouse("drag", 0, 10);
		mouse("release", 0, 1);
		expect(copied).toEqual([]);
		expect(term.backend.copySelection()).toBe(true);
		expect(copied).toEqual(["one two"]);
	});

	it("moves the selection end by grapheme, line edge and preferred column without moving its anchor", () => {
		mount(["a中bc", "éfg"], { copyOnSelect: () => false });
		expect(term.backend.extendSelection("up")).toBe(false);
		mouse("press", 0, 1);
		mouse("release", 0, 2);
		term.backend.extendSelection("right");
		term.backend.copySelection();
		term.backend.extendSelection("down");
		term.backend.copySelection();
		term.backend.extendSelection("up");
		term.backend.extendSelection("line-start");
		term.backend.copySelection();
		term.backend.extendSelection("line-end");
		term.backend.copySelection();
		expect(copied).toEqual(["中b", "中bc\néfg", "a", "中bc"]);
		expect(term.backend.extendSelection("clear")).toBe(true);
		expect(term.backend.copySelection()).toBe(false);
	});

	it("never copies or adjusts through a modal or after a lost release; width changes invalidate stale endpoints", () => {
		const layer = mount(["transcript"], { copyOnSelect: () => false });
		mouse("press", 0, 0);
		mouse("drag", 0, 4);
		layer.set(true);
		expect(term.backend.copySelection()).toBe(false); // even before the modal paints
		expect(term.backend.extendSelection("right")).toBe(false);
		mouse("release", 0, 5);
		layer.set(false);
		term.render();
		expect(term.backend.copySelection()).toBe(false);
		mouse("press", 0, 0);
		mouse("drag", 0, 2);
		term.backend.dispatch({ type: "focus", focused: false });
		mouse("release", 0, 5);
		expect(term.backend.copySelection()).toBe(false);
		term.backend.dispatch({ type: "focus", focused: true });
		mouse("press", 0, 0);
		mouse("release", 0, 5);
		term.resize(15, 6);
		expect(term.backend.copySelection()).toBe(false);
	});

	it("retains a completed selection across focus changes but never copies replacement content or captures inline input", () => {
		const lines = signal<readonly string[]>(["old text"]);
		const screen = signal<"fullscreen" | "inline">("fullscreen");
		mount(lines, { rows: 4, screen, copyOnSelect: () => false });
		mouse("press", 0, 0);
		mouse("release", 0, 2);
		term.backend.dispatch({ type: "focus", focused: false });
		expect(term.backend.copySelection()).toBe(false);
		term.backend.dispatch({ type: "focus", focused: true });
		expect(term.backend.copySelection()).toBe(true);
		lines.set(["new text"]); // The selection is still painted, but no longer denotes this text.
		expect(term.backend.copySelection()).toBe(false);
		screen.set("inline");
		term.render();
		mouse("press", 0, 0);
		mouse("release", 0, 2);
		expect(term.backend.copySelection()).toBe(false);
		expect(copied).toEqual(["old"]);
	});

	it("extends a held drag offscreen, including hidden document rows but excluding the dock, then stops", () => {
		vi.useFakeTimers();
		mount(many);
		term.backend.scroll("start");
		term.render();
		mouse("press", 1, 0);
		mouse("drag", 5, 8);
		vi.advanceTimersByTime(51);
		term.render();
		expect(term.screen()[0]).toStartWith("line 1 ");
		mouse("release", 5, 8);
		expect(copied).toEqual(["line 1\nline 2\nline 3\nline 4\nline 5"]);
		const stopped = term.screen();
		vi.advanceTimersByTime(200);
		term.render();
		expect(term.screen()).toEqual(stopped);
	});

	it("maps a track click and a captured drag outside the gutter to absolute positions and resumes following at the bottom", () => {
		mount(many);
		expect(term.screen()[4]).toEndWith("┃");
		mouse("press", 0, 19);
		expect(term.screen()[0]).toStartWith("line 0 ");
		expect(term.screen()[0]).toEndWith("█");
		mouse("drag", 3, 2);
		expect(term.screen()[0]).toStartWith("line 11 ");
		mouse("release", 5, 2);
		expect(term.backend.following).toBe(true);
		expect(term.screen()[4]).toEndWith("┃");
		expect(copied).toEqual([]);
	});

	it("routes the wheel over the dock, supports Alt ×5 and a fixed live override without spending a transcript row on a redundant indicator", () => {
		const fixed = signal(0);
		mount(many, { wheelLines: fixed });
		mouse("press", 5, 0, "wheel-up");
		expect(term.screen()[0]).toStartWith("line 14 ");
		mouse("press", 5, 0, "wheel-up", ["alt"]);
		expect(term.screen()[0]).toStartWith("line 9 ");
		fixed.set(3);
		mouse("press", 5, 0, "wheel-up");
		expect(term.screen()[0]).toStartWith("line 6 ");
		expect(term.screen()[4]).toStartWith("line 10 ");
		click(4, 1);
		expect(term.backend.following).toBe(false);
	});

	it("accelerates discrete notches (not sub-5ms bursts or the first event after reversing) and ramps OS-accelerated input", () => {
		const wheel = new TranscriptWheel(true);
		expect([0, 50, 52, 72, 400].map(t => wheel.lines(-1, t, 0))).toEqual([1, 2, 1, 2, 1]);
		expect(wheel.lines(1, 420, 0)).toBe(1);
		// OS-accelerated input ramps during a sustained gesture and restarts after a pause or reversal.
		const smooth = new TranscriptWheel(false);
		const sustained = Array.from({ length: 20 }, (_, i) => smooth.lines(-1, i * 16, 0));
		expect(sustained.slice(0, 4)).toEqual([1, 1, 1, 1]);
		expect(sustained[6]).toBe(2);
		expect(sustained.at(-1)).toBe(6);
		expect(smooth.lines(-1, 400, 0)).toBe(1);
		expect(smooth.lines(1, 410, 0)).toBe(1);
	});

	it("copies the visible OSC 66 payload rather than the terminal sequence or its hyperlink target", () => {
		mount(["A\x1b]66;s=2;Hi\x1b\\Z", ""]);
		mouse("press", 0, 2);
		mouse("release", 0, 5);
		expect(copied).toEqual(["HiZ"]);
	});

	it("dispatches a TSP toggle event on clean release without breaking drag, multi-click, selection clear, or modifiers", () => {
		copied = [];
		const collapsed = signal(true);
		const events: UiEvent[] = [];
		term = createTestTerminal(
			() => ({
				main: [
					<card
						key="c1"
						head="Card One"
						collapsible
						collapsed={collapsed}
						preview={{ lines: 1 }}
						onToggle={(next, event) => {
							events.push(event);
							collapsed.set(next);
						}}
					>
						<rows lines={["alpha beta gamma", "line two", "line three"]} />
					</card>,
				],
				dock: <rows lines={["draft"]} />,
			}),
			{ columns: 40, rows: 10, screen: () => "fullscreen", copySelection: text => copied.push(text) },
		);

		// Press alone must not toggle; release completes the clean click.
		mouse("press", 0, 4);
		expect(collapsed()).toBe(true);
		expect(events).toEqual([]);
		mouse("release", 0, 4);
		expect(collapsed()).toBe(false);
		expect(events).toEqual([{ type: "toggle", key: "", collapsed: false }]);

		// A rapid second click on the chevron prefix toggles back immediately, while double/triple-click on header text selects words/rows.
		term.tick(120);
		click(0, 4);
		expect(collapsed()).toBe(true);
		expect(events.at(-1)).toEqual({ type: "toggle", key: "", collapsed: true });
		const cardWordCol = term.screen()[0]!.indexOf("Card") + 1;
		term.tick(600);
		click(0, cardWordCol);
		click(0, cardWordCol);
		expect(copied.at(-1)).toBe("Card");
		expect(collapsed()).toBe(true);
		click(0, cardWordCol);
		expect(copied.at(-1)).toContain("Card One");
		expect(collapsed()).toBe(true);
		term.backend.extendSelection("clear");
		term.render();

		// Clicking the collapsed `… N more lines` hint expands again.
		const hintRow = term.screen().findIndex(line => line.includes("more line"));
		expect(hintRow).toBeGreaterThan(0);
		click(hintRow, 4);
		expect(collapsed()).toBe(false);

		// Dragging across the header selects text and never triggers toggle.
		const beforeDrag = events.length;
		mouse("press", 0, 3);
		mouse("drag", 0, 10);
		mouse("release", 0, 10);
		expect(events.length).toBe(beforeDrag);
		expect(collapsed()).toBe(false);
		expect(copied.at(-1)).toContain("Card");

		// Clicking the header while a selection is active clears the selection first without toggling.
		expect(term.backend.copySelection()).toBe(true);
		click(0, 4);
		expect(events.length).toBe(beforeDrag);
		expect(collapsed()).toBe(false);
		expect(term.backend.copySelection()).toBe(false);

		// Dragging out and returning to the starting cell before release still counts as moved (no toggle).
		mouse("press", 0, 4);
		mouse("drag", 0, 8);
		mouse("drag", 0, 4);
		mouse("release", 0, 4);
		expect(events.length).toBe(beforeDrag);
		expect(collapsed()).toBe(false);

		// Double-clicking a word and triple-clicking a body row select text without toggling.
		const bodyRow = term.screen().findIndex(line => line.includes("alpha beta gamma"));
		expect(bodyRow).toBeGreaterThan(0);
		const wordCol = term.screen()[bodyRow]!.indexOf("beta") + 1;
		term.tick(600);
		click(bodyRow, wordCol);
		click(bodyRow, wordCol);
		expect(copied.at(-1)).toBe("beta");
		click(bodyRow, wordCol);
		expect(copied.at(-1)).toContain("alpha beta gamma");
		expect(events.length).toBe(beforeDrag);
		expect(collapsed()).toBe(false);

		// Clear selection, then modified or non-left clicks must never toggle.
		term.backend.extendSelection("clear");
		term.render();
		mouse("press", 0, 4, "left", ["ctrl"]);
		mouse("release", 0, 4, "left", ["ctrl"]);
		mouse("press", 0, 4, "right");
		mouse("release", 0, 4, "right");
		mouse("press", 0, 4, "left");
		mouse("release", 0, 4, "left", ["shift"]);
		expect(events.length).toBe(beforeDrag);
		expect(collapsed()).toBe(false);
	});

	it("anchors the viewport when expanding a block at the tail and resumes following on collapse", () => {
		const collapsed = signal(true);
		const tallLines = Array.from({ length: 16 }, (_, i) => `detail ${i}`);
		term = createTestTerminal(
			() => ({
				main: [
					<rows lines={Array.from({ length: 12 }, (_, i) => `above ${i}`)} />,
					<section
						key="sec"
						head="Details"
						collapsible
						collapsed={collapsed}
						onToggle={next => collapsed.set(next)}
					>
						<rows lines={tallLines} />
					</section>,
					<rows lines={["tail 0", "tail 1"]} />,
				],
				dock: <rows lines={["draft"]} />,
			}),
			{ columns: 30, rows: 10, screen: () => "fullscreen" },
		);

		expect(term.backend.following).toBe(true);
		const headerRow = term.screen().findIndex(line => line.includes("Details"));
		expect(headerRow).toBeGreaterThanOrEqual(0);

		// Expand: the clicked header stays at the exact same screen row instead of jumping offscreen.
		click(headerRow, 0);
		expect(collapsed()).toBe(false);
		expect(term.screen()[headerRow]).toContain("Details");
		expect(term.screen().some(line => line.includes("detail 0"))).toBe(true);

		// Click the exact same coordinates to collapse back; tail-following resumes automatically.
		click(headerRow, 0);
		expect(collapsed()).toBe(true);
		expect(term.backend.following).toBe(true);
		expect(term.screen().some(line => line.includes("tail 1"))).toBe(true);
	});

	it("does not register toggle targets on untruncated preview body rows or misalign narrow borderless cards/tools", () => {
		const cardBareCollapsed = signal(true);
		const cardBoxedCollapsed = signal(true);
		const toolInlineCollapsed = signal(true);
		const toolCardCollapsed = signal(true);
		term = createTestTerminal(
			() => ({
				main: [
					<card
						key="bare"
						head="Bare Card"
						variant="bare"
						collapsible
						collapsed={cardBareCollapsed}
						preview={{ lines: 5 }}
						onToggle={next => cardBareCollapsed.set(next)}
					>
						<rows lines={["bare body 1", "bare body 2"]} />
					</card>,
					<card
						key="boxed"
						head="Boxed Card"
						collapsible
						collapsed={cardBoxedCollapsed}
						preview={{ lines: 5 }}
						onToggle={next => cardBoxedCollapsed.set(next)}
					>
						<rows lines={["boxed body 1", "boxed body 2"]} />
					</card>,
					<tool
						key="tinline"
						name="demo"
						title="Inline Tool"
						status="done"
						frame="inline"
						collapsible
						collapsed={toolInlineCollapsed}
						preview={{ lines: 5 }}
						onToggle={next => toolInlineCollapsed.set(next)}
					>
						<rows lines={["inline body 1", "inline body 2"]} />
					</tool>,
					<tool
						key="tcard"
						name="demo"
						title="Card Tool"
						status="done"
						frame="card"
						collapsible
						collapsed={toolCardCollapsed}
						preview={{ lines: 5 }}
						onToggle={next => toolCardCollapsed.set(next)}
					>
						<rows lines={["card body 1", "card body 2"]} />
					</tool>,
				],
				dock: <rows lines={["draft"]} />,
			}),
			{ columns: 40, rows: 30, screen: () => "fullscreen" },
		);

		// None of the four blocks truncated their preview: clicking the last body line must not toggle any of them.
		const bareLast = term.screen().findIndex(line => line.includes("bare body 2"));
		click(bareLast, 3);
		expect(cardBareCollapsed()).toBe(true);

		const boxedLast = term.screen().findIndex(line => line.includes("boxed body 2"));
		click(boxedLast, 3);
		expect(cardBoxedCollapsed()).toBe(true);

		const inlineLast = term.screen().findIndex(line => line.includes("inline body 2"));
		click(inlineLast, 3);
		expect(toolInlineCollapsed()).toBe(true);

		const cardLast = term.screen().findIndex(line => line.includes("card body 2"));
		click(cardLast, 3);
		expect(toolCardCollapsed()).toBe(true);

		// Clicking each header chevron/icon still toggles cleanly.
		click(
			term.screen().findIndex(line => line.includes("Bare Card")),
			0,
		);
		expect(cardBareCollapsed()).toBe(false);
		click(
			term.screen().findIndex(line => line.includes("Inline Tool")),
			0,
		);
		expect(toolInlineCollapsed()).toBe(false);
		term.dispose();

		// Narrow width (< 4 cells): boxRows drops top/bottom borders; only an actual truncated hint row toggles.
		const narrowCard = signal(true);
		const narrowTool = signal(true);
		term = createTestTerminal(
			() => ({
				main: [
					<card
						key="nc"
						head="Narrow"
						collapsible
						collapsed={narrowCard}
						preview={{ lines: 1 }}
						onToggle={next => narrowCard.set(next)}
					>
						<rows lines={["aaa", "bbb", "ccc"]} />
					</card>,
					<tool
						key="nt"
						name="demo"
						title="Narrow"
						status="done"
						frame="card"
						collapsible
						collapsed={narrowTool}
						preview={{ lines: 5 }}
						onToggle={next => narrowTool.set(next)}
					>
						<rows lines={["xxx", "yyy"]} />
					</tool>,
				],
				dock: <rows lines={["d"]} />,
			}),
			{ columns: 3, rows: 12, scrollbar: () => false, screen: () => "fullscreen" },
		);

		// Row 0 is body line "aaa" (no top border): clicking it must not expand; row 1 is the truncated hint.
		click(0, 0);
		expect(narrowCard()).toBe(true);
		click(1, 0);
		expect(narrowCard()).toBe(false);
		// Once expanded without borders, clicking row 0 must not fall back to toggling.
		click(0, 0);
		expect(narrowCard()).toBe(false);

		// Untruncated narrow tool has no borders and no hint: clicking its body rows must not toggle.
		const toolStart = term.screen().findIndex(line => line.includes("xxx"));
		expect(toolStart).toBeGreaterThan(0);
		click(toolStart, 0);
		click(toolStart + 1, 0);
		expect(narrowTool()).toBe(true);
	});

	it("scopes row child toggles to their column ranges and preserves horizontal offsets inside containers", () => {
		const leftCollapsed = signal(true);
		const rightCollapsed = signal(true);
		const rightOnlyCollapsed = signal(true);
		const nestedLeft = signal(true);
		const nestedRight = signal(true);
		term = createTestTerminal(
			() => ({
				main: [
					<row key="pair" gap="sm">
						<section
							key="left"
							basis={12}
							head="Left"
							collapsible
							collapsed={leftCollapsed}
							onToggle={next => leftCollapsed.set(next)}
						>
							<rows lines={["left body"]} />
						</section>
						<section
							key="right"
							basis={12}
							head="Right"
							collapsible
							collapsed={rightCollapsed}
							onToggle={next => rightCollapsed.set(next)}
						>
							<rows lines={["right body"]} />
						</section>
					</row>,
					<row key="mixed" gap="sm">
						<text key="static" basis={12} text="StaticText" />
						<section
							key="onlyRight"
							basis={12}
							head="RightOnly"
							collapsible
							collapsed={rightOnlyCollapsed}
							onToggle={next => rightOnlyCollapsed.set(next)}
						>
							<rows lines={["only right"]} />
						</section>
					</row>,
					<card key="outer" head="Outer">
						<row key="inner" gap="sm">
							<section
								key="nl"
								basis={10}
								head="NLeft"
								collapsible
								collapsed={nestedLeft}
								onToggle={next => nestedLeft.set(next)}
							>
								<rows lines={["nl body"]} />
							</section>
							<section
								key="nr"
								basis={10}
								head="NRight"
								collapsible
								collapsed={nestedRight}
								onToggle={next => nestedRight.set(next)}
							>
								<rows lines={["nr body"]} />
							</section>
						</row>
					</card>,
				],
				dock: <rows lines={["draft"]} />,
			}),
			{ columns: 40, rows: 16, screen: () => "fullscreen" },
		);

		// Pair row: columns 0..11 belong to Left, column 12 is the 1-cell gap, columns 13..24 belong to Right.
		click(0, 12);
		expect(leftCollapsed()).toBe(true);
		expect(rightCollapsed()).toBe(true);

		click(0, 0);
		expect(leftCollapsed()).toBe(false);
		expect(rightCollapsed()).toBe(true);

		click(0, 13);
		expect(leftCollapsed()).toBe(false);
		expect(rightCollapsed()).toBe(false);

		// Mixed row: clicking StaticText on the left must not trigger RightOnly on the right.
		const mixedRow = term.screen().findIndex(line => line.includes("StaticText"));
		expect(mixedRow).toBeGreaterThan(0);
		click(mixedRow, 2);
		expect(rightOnlyCollapsed()).toBe(true);
		const rightOnlyCol = term.screen()[mixedRow]!.indexOf("RightOnly");
		click(mixedRow, rightOnlyCol - 2);
		expect(rightOnlyCollapsed()).toBe(false);

		// Boxed outer card shifts child row columns right by 2 ("│ "): clicking NLeft vs NRight chevrons hits each accurately.
		const nestedRow = term.screen().findIndex(line => line.includes("NLeft"));
		expect(nestedRow).toBeGreaterThan(0);
		const nlCol = term.screen()[nestedRow]!.indexOf("NLeft");
		const nrCol = term.screen()[nestedRow]!.indexOf("NRight");
		click(nestedRow, nlCol - 2);
		expect(nestedLeft()).toBe(false);
		expect(nestedRight()).toBe(true);
		click(nestedRow, nrCol - 2);
		expect(nestedRight()).toBe(false);
	});

	it("respects explicit empty toggles, ignores inline mode clicks, and rejects unmounted stale nodes", () => {
		defineRolePainter("card", "test.empty-toggles", () => ({
			rows: ["plain row 0", "plain row 1"],
			toggles: [],
		}));
		const emptyCollapsed = signal(false);
		const inlineCollapsed = signal(true);
		const mounted = signal(true);
		const staleEvents: boolean[] = [];

		// 1. Explicit empty toggles: [] suppresses backend fallback on collapsible root nodes.
		term = createTestTerminal(
			() => ({
				main: [
					<card
						key="empty"
						role="test.empty-toggles"
						collapsible
						collapsed={emptyCollapsed}
						onToggle={next => emptyCollapsed.set(next)}
					/>,
				],
				dock: <rows lines={["draft"]} />,
			}),
			{ columns: 30, rows: 8, screen: () => "fullscreen" },
		);
		click(0, 2);
		expect(emptyCollapsed()).toBe(false);
		term.dispose();

		// 2. Inline screen mode never dispatches fullscreen click toggles.
		term = createTestTerminal(
			() => ({
				main: [
					<card
						key="inline"
						head="Inline Card"
						collapsible
						collapsed={inlineCollapsed}
						onToggle={next => inlineCollapsed.set(next)}
					>
						<rows lines={["body"]} />
					</card>,
				],
				dock: <rows lines={["draft"]} />,
			}),
			{ columns: 30, rows: 8, screen: () => "inline" },
		);
		click(0, 2);
		expect(inlineCollapsed()).toBe(true);
		term.dispose();

		// 3. Unmounting a block between press and release (before next render) must not dispatch toggle to stale node.
		term = createTestTerminal(
			() => ({
				main: () =>
					mounted()
						? [
								<section
									key="live"
									head="Removable"
									collapsible
									collapsed
									onToggle={next => staleEvents.push(next)}
								>
									<rows lines={["body"]} />
								</section>,
							]
						: [<rows lines={["replaced"]} />],
				dock: <rows lines={["draft"]} />,
			}),
			{ columns: 30, rows: 8, screen: () => "fullscreen" },
		);
		mouse("press", 0, 2);
		mounted.set(false);
		mouse("release", 0, 2);
		expect(staleEvents).toEqual([]);
	});

	it("keeps the viewport anchored when toggling replaces the top root node or mutates the anchored block", () => {
		// 1. Root node replacement at main[0] (mirrors ReadGroupBlock / PresentedBlock switching root kinds).
		const expanded = signal(false);
		const tallLines = Array.from({ length: 20 }, (_, i) => `expanded line ${i}`);
		term = createTestTerminal(
			() => ({
				main: [
					() =>
						expanded() ? (
							<section
								key="full"
								head="Full Header"
								collapsible
								collapsed={false}
								onToggle={next => expanded.set(!next)}
							>
								<rows lines={tallLines} />
							</section>
						) : (
							<card
								key="compact"
								head="Compact Header"
								collapsible
								collapsed
								onToggle={next => expanded.set(!next)}
							/>
						),
				],
				dock: <rows lines={["draft"]} />,
			}),
			{ columns: 30, rows: 8, screen: () => "fullscreen" },
		);

		expect(term.backend.following).toBe(true);
		click(0, 3);
		expect(expanded()).toBe(true);
		// Viewport stays anchored at row 0 of the replacement node instead of jumping to the bottom.
		expect(term.screen()[0]).toContain("Full Header");
		expect(term.screen().some(line => line.includes("expanded line 0"))).toBe(true);
		expect(term.screen().some(line => line.includes("expanded line 19"))).toBe(false);

		// Clicking row 0 chevron again replaces the root back to compact and resumes tail-following.
		click(0, 0);
		expect(expanded()).toBe(false);
		expect(term.backend.following).toBe(true);
		expect(term.screen()[0]).toContain("Compact Header");
		term.dispose();

		// 2. Pre-toggle anchor capture when window.top is midway through a block that mutates on toggle, then resizes.
		const secCollapsed = signal(true);
		const intro = Array.from({ length: 8 }, (_, i) => `intro-paragraph-${i} alpha beta gamma delta`);
		const details = Array.from({ length: 12 }, (_, i) => `detail-row-${i}`);
		term = createTestTerminal(
			() => ({
				main: [
					<col key="combo">
						<rows lines={intro} />
						<section
							key="s"
							head="Toggle Here"
							collapsible
							collapsed={secCollapsed}
							onToggle={next => secCollapsed.set(next)}
						>
							<rows lines={details} />
						</section>
					</col>,
				],
				dock: <rows lines={["draft"]} />,
			}),
			{ columns: 50, rows: 8, screen: () => "fullscreen" },
		);

		expect(term.backend.following).toBe(true);
		const topBefore = term.screen()[0]!.trim();
		const toggleRow = term.screen().findIndex(line => line.includes("Toggle Here"));
		expect(toggleRow).toBeGreaterThan(0);

		click(toggleRow, 0);
		expect(secCollapsed()).toBe(false);
		expect(term.screen()[0]!.trim()).toBe(topBefore);

		// Resizing width remaps using the pre-toggle basis captured before the section expanded.
		term.resize(30, 8);
		expect(term.screen()[0]).toContain(topBefore.slice(0, 18));
	});

	it("toggles cleanly when target row text refreshes between press and release, and ignores shifted blocks", () => {
		copied = [];
		const heading = signal("⠋ Working · 10");
		const collapsed = signal(true);
		const prefixRow = signal(false);
		const secondCollapsed = signal(true);

		term = createTestTerminal(
			() => ({
				main: () => [
					...(prefixRow() ? [<rows key="inserted" lines={["inserted banner"]} />] : []),
					<section
						key="animated"
						head={heading}
						collapsible
						collapsed={collapsed}
						onToggle={next => collapsed.set(next)}
					>
						<rows lines={["animated body"]} />
					</section>,
					<section
						key="second"
						head="Second Block"
						collapsible
						collapsed={secondCollapsed}
						onToggle={next => secondCollapsed.set(next)}
					>
						<rows lines={["second body"]} />
					</section>,
				],
				dock: <rows lines={["draft"]} />,
			}),
			{ columns: 40, rows: 10, screen: () => "fullscreen", copySelection: text => copied.push(text) },
		);

		// 1. Prefix change (spinner/pulse glyph change) between press and release still toggles without copying.
		const row0Before = term.screen()[0]!;
		mouse("press", 0, 0);
		heading.set("⠙ Working · 10");
		term.render();
		expect(term.screen()[0]).not.toBe(row0Before);
		mouse("release", 0, 0);
		expect(collapsed()).toBe(false);
		expect(copied).toEqual([]);

		// 2. Suffix change (token/timer growth) between press and release still toggles back without copying.
		const row0Expanded = term.screen()[0]!;
		mouse("press", 0, 0);
		heading.set("⠙ Working · 42 · 35.0 toks/s");
		term.render();
		expect(term.screen()[0]).not.toBe(row0Expanded);
		mouse("release", 0, 0);
		expect(collapsed()).toBe(true);
		expect(copied).toEqual([]);

		// 3. Simultaneous prefix + suffix change between press and release still toggles without copying.
		mouse("press", 0, 0);
		heading.set("⠹ Working · 99 · 50.0 toks/s");
		term.render();
		mouse("release", 0, 0);
		expect(collapsed()).toBe(false);
		expect(copied).toEqual([]);
		click(0, 0);
		expect(collapsed()).toBe(true);

		// 4. Inserting a block above pushes the first collapsible block into the screen row where Second Block was:
		// stationary release at that row must NOT toggle either block or copy text.
		const secondRow = term.screen().findIndex(line => line.includes("Second Block"));
		expect(secondRow).toBeGreaterThan(0);
		mouse("press", secondRow, 0);
		prefixRow.set(true);
		term.render();
		expect(term.screen()[secondRow]).toContain("Working");
		mouse("release", secondRow, 0);
		expect(collapsed()).toBe(true);
		expect(secondCollapsed()).toBe(true);
		expect(copied).toEqual([]);
	});
});
