/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { HtmlFormResult } from "../../../src/tools/html-form/data";
import { parseHtmlForm } from "../../../src/tools/html-form/parse";
import { HtmlFormDialog, HtmlFormModel, SwipeDeckDialog, SwipeDeckModel } from "../../../src/ui/forms/html-form";
import { bgOpen } from "../../../src/ui/styles/messages/fill";
import "../../../src/ui/styles/panels/ask-dialog";

function rowOf(term: TestTerminal, needle: string): number {
	term.render();
	const row = term.screen().findIndex(line => line.includes(needle));
	expect(row).toBeGreaterThanOrEqual(0);
	return row;
}

function mouse(
	term: TestTerminal,
	action: MouseEvent["action"],
	row: number,
	col: number,
	button: MouseEvent["button"] = "left",
): void {
	term.mouse({ action, row, col, button, mods: [] });
	term.render();
}

function click(term: TestTerminal, row: number, col = 6): void {
	mouse(term, "press", row, col, "left");
	mouse(term, "release", row, col, "left");
}

describe("html form ask dialog mouse support", () => {
	it("clicks radio/checkbox options, focuses Other free-text row from unfocused draft state, and clicks Submit", () => {
		const html = `
			<form>
				<fieldset data-other>
					<legend>Language</legend>
					<label><input type="radio" name="lang" value="ts" checked> TypeScript</label>
					<label><input type="radio" name="lang" value="rs"> Rust</label>
				</fieldset>
				<fieldset>
					<legend>Extras</legend>
					<label><input type="checkbox" name="extras" value="tests"> Tests</label>
					<label><input type="checkbox" name="extras" value="docs"> Docs</label>
				</fieldset>
			</form>
		`;
		const submitted: HtmlFormResult[] = [];
		let claimed = 0;
		const model = new HtmlFormModel(
			parseHtmlForm(html),
			{
				onSubmit: result => submitted.push(result),
				onCancel: () => {},
				claimKeys: () => {
					claimed += 1;
					model.focused.set(true);
				},
			},
			{ focused: false },
		);
		const term = createTestTerminal(() => ({ dock: <HtmlFormDialog model={model} terminalRows={() => 24} /> }), {
			columns: 70,
			rows: 22,
			theme: loadThemeSync("dark"),
		});
		try {
			term.focus(term.surface.dock()[0]!);
			term.render();

			// Hover highlights option row across the full inner width.
			const selectedBgOpen = bgOpen(loadThemeSync("dark"), "selectedBg");
			const rustRow = rowOf(term, "Rust");
			const before = term.rows()[rustRow]!;
			mouse(term, "move", rustRow, 8, "none");
			expect(term.rows()[rustRow]).not.toBe(before);
			expect(term.rows()[rustRow]!).toContain(selectedBgOpen);

			// Clicking Rust selects it and claims keyboard focus.
			click(term, rustRow);
			expect(claimed).toBe(1);
			expect(model.focused()).toBe(true);
			expect(model.data().lang).toBe("rs");

			// Release focus (simulating a composer draft), then click Other row to focus free-text input.
			model.focused.set(false);
			term.render();
			const otherRow = rowOf(term, "Other:");
			click(term, otherRow);
			expect(model.focused()).toBe(true);
			expect(model.row()).toBe(-1);
			term.type("Zig");
			term.render();
			expect(model.data().lang).toBe("Zig");

			// Click a folded option pill directly on Extras without opening Extras first.
			const docsPillRow = rowOf(term, "Docs");
			const docsPillCol = term.screen()[docsPillRow]!.indexOf("Docs");
			click(term, docsPillRow, docsPillCol);
			expect(model.active()).toBe(0);
			expect(model.data().extras).toEqual(["docs"]);

			// Click folded Extras question to open it, toggle both checkboxes, then click Submit.
			click(term, rowOf(term, "Extras"));
			expect(model.active()).toBe(1);
			click(term, rowOf(term, "Tests"));
			expect(model.data().extras).toEqual(["tests", "docs"]);
			// Toggle Tests back off.
			click(term, rowOf(term, "Tests"));
			expect(model.data().extras).toEqual(["docs"]);

			// Click Submit button.
			const submitRow = rowOf(term, "Submit");
			const submitCol = term.screen()[submitRow]!.indexOf("Submit");
			click(term, submitRow, submitCol);
			expect(submitted).toHaveLength(1);
			expect(submitted[0]!.data).toEqual({ lang: "Zig", extras: ["docs"] });
		} finally {
			term.dispose();
		}
	});

	it("handles select wheel skipping disabled options, blocks underlying hits under dropdown/note overlays, focuses textarea, and clicks Cancel", () => {
		const html = `
			<form>
				<label>Region
					<select name="region">
						<option value="us" selected>US</option>
						<option value="dis" disabled>Blocked</option>
						<option value="eu">EU</option>
						<option value="ap">AP</option>
					</select>
				</label>
				<label>Notes <textarea name="notes" placeholder="add details"></textarea></label>
			</form>
		`;
		const actions: string[] = [];
		const model = new HtmlFormModel(
			parseHtmlForm(html),
			{
				onSubmit: () => actions.push("submit"),
				onCancel: () => actions.push("cancel"),
				onAction: id => actions.push(id),
				claimKeys: () => model.focused.set(true),
			},
			{ actions: [{ id: "decline", label: "Decline" }] },
		);
		const term = createTestTerminal(() => ({ dock: <HtmlFormDialog model={model} terminalRows={() => 24} /> }), {
			columns: 70,
			rows: 22,
			theme: loadThemeSync("dark"),
		});
		try {
			term.focus(term.surface.dock()[0]!);
			term.render();

			// Record the row/col of the folded Notes row and Cancel button before opening the dropdown overlay.
			const foldedNotesRow = rowOf(term, "Notes");
			const buttonsRowBefore = rowOf(term, "Cancel");
			const cancelColBefore = term.screen()[buttonsRowBefore]!.indexOf("Cancel");
			expect(cancelColBefore).toBeGreaterThan(15);

			// Open dropdown by clicking trigger; wheel-down skips disabled "Blocked" and lands on EU (index 2).
			const triggerRow = rowOf(term, "US");
			click(term, triggerRow);
			expect(model.dropdown()).toBe(0);
			mouse(term, "press", triggerRow + 1, 8, "wheel-down");
			expect(model.dropdown()).toBe(2);
			mouse(term, "press", triggerRow + 1, 8, "wheel-up");
			expect(model.dropdown()).toBe(0);

			// Hovering and clicking empty space to the right of the dropdown on covered rows must not hit underlying folded field or buttons.
			const rightOfDropdownCol = cancelColBefore;
			mouse(term, "move", foldedNotesRow, rightOfDropdownCol, "none");
			expect(term.backend.environment.hover?.()?.act).toBeUndefined();
			mouse(term, "move", buttonsRowBefore, rightOfDropdownCol, "none");
			expect(term.backend.environment.hover?.()?.act).toBeUndefined();
			click(term, buttonsRowBefore, rightOfDropdownCol);
			expect(model.dropdown()).toBeUndefined();
			expect(model.active()).toBe(0);
			expect(actions).toEqual([]);

			// Re-open dropdown and pick AP.
			click(term, triggerRow);
			const apRow = rowOf(term, "AP");
			click(term, apRow);
			expect(model.dropdown()).toBeUndefined();
			expect(model.data().region).toBe("ap");

			// Opening a note overlay on the select field disables underlying field/button hits (clicking Cancel area keeps note open).
			model.startNote(0);
			term.render();
			expect(model.note()).toBeDefined();
			mouse(term, "move", buttonsRowBefore, cancelColBefore, "none");
			expect(term.backend.environment.hover?.()?.act).toBeUndefined();
			click(term, buttonsRowBefore, cancelColBefore);
			click(term, foldedNotesRow, 6);
			expect(model.note()).toBeDefined();
			expect(actions).toEqual([]);
			model.keepNote();
			term.render();

			// Click folded multiline textarea field to open, focus, and type into it.
			click(term, rowOf(term, "Notes"));
			expect(model.active()).toBe(1);
			model.focused.set(false);
			term.render();
			click(term, rowOf(term, "add details"));
			expect(model.focused()).toBe(true);
			term.type("line one");
			term.render();
			expect(model.data().notes).toBe("line one");

			// Click Decline button.
			const btnRow = rowOf(term, "Decline");
			click(term, btnRow, term.screen()[btnRow]!.indexOf("Decline"));
			expect(actions).toEqual(["decline"]);
		} finally {
			term.dispose();
		}

		// Click Cancel button on an active form.
		let cancelled = 0;
		const cancelModel = new HtmlFormModel(
			parseHtmlForm(html),
			{
				onSubmit: () => {},
				onCancel: () => {
					cancelled += 1;
				},
				claimKeys: () => cancelModel.focused.set(true),
			},
			{ actions: [{ id: "decline", label: "Decline" }] },
		);
		const cancelTerm = createTestTerminal(
			() => ({ dock: <HtmlFormDialog model={cancelModel} terminalRows={() => 24} /> }),
			{
				columns: 70,
				rows: 22,
				theme: loadThemeSync("dark"),
			},
		);
		try {
			cancelTerm.focus(cancelTerm.surface.dock()[0]!);
			cancelTerm.render();
			const cancelRow = rowOf(cancelTerm, "Cancel");
			click(cancelTerm, cancelRow, cancelTerm.screen()[cancelRow]!.indexOf("Cancel"));
			expect(cancelled).toBe(1);
		} finally {
			cancelTerm.dispose();
		}
	});

	it("suppresses hover highlights and hits on uncovered folded fields and Submit button while a select dropdown is open", () => {
		const theme = loadThemeSync("dark");
		const selectedBgOpen = bgOpen(theme, "selectedBg");
		const html = `
			<form>
				<fieldset>
					<legend>Environment</legend>
					<label><input type="radio" name="env" value="dev" checked> Dev</label>
					<label><input type="radio" name="env" value="prod"> Prod</label>
				</fieldset>
				<label>Region
					<select name="region">
						<option value="us" selected>US</option>
						<option value="eu">EU</option>
					</select>
				</label>
				<label>Summary <input type="text" name="summary"></label>
				<label>Owner <input type="text" name="owner"></label>
			</form>
		`;
		const actions: string[] = [];
		const model = new HtmlFormModel(parseHtmlForm(html), {
			onSubmit: () => actions.push("submit"),
			onCancel: () => actions.push("cancel"),
			claimKeys: () => model.focused.set(true),
		});
		const term = createTestTerminal(() => ({ dock: <HtmlFormDialog model={model} terminalRows={() => 28} /> }), {
			columns: 70,
			rows: 26,
			theme,
		});
		try {
			term.focus(term.surface.dock()[0]!);
			term.render();

			// Open field 1 (<select>) and expand its dropdown overlay.
			click(term, rowOf(term, "Region"));
			expect(model.active()).toBe(1);
			const triggerRow = rowOf(term, "US");
			click(term, triggerRow);
			expect(model.dropdown()).toBe(0);

			// Field 0 (above the dropdown) and Submit button (below the dropdown) are visible outside the dropdown rows.
			const envRow = rowOf(term, "Environment");
			const prodPillRow = rowOf(term, "Prod");
			const prodPillCol = term.screen()[prodPillRow]!.indexOf("Prod");
			const submitRow = rowOf(term, "Submit");
			const submitCol = term.screen()[submitRow]!.indexOf("Submit");
			const envRawBefore = term.rows()[envRow]!;
			const prodRawBefore = term.rows()[prodPillRow]!;
			const submitRawBefore = term.rows()[submitRow]!;

			// Hovering uncovered folded field, its pill, and Submit produces no hover act/item and no highlight repaint.
			mouse(term, "move", envRow, 8, "none");
			expect(term.backend.environment.hover?.()?.act).toBeUndefined();
			expect(term.backend.environment.hover?.()?.item).toBeUndefined();
			expect(term.rows()[envRow]).toBe(envRawBefore);
			expect(term.rows()[envRow]!).not.toContain(selectedBgOpen);

			mouse(term, "move", prodPillRow, prodPillCol, "none");
			expect(term.backend.environment.hover?.()?.act).toBeUndefined();
			expect(term.rows()[prodPillRow]).toBe(prodRawBefore);

			mouse(term, "move", submitRow, submitCol, "none");
			expect(term.backend.environment.hover?.()?.act).toBeUndefined();
			expect(term.backend.environment.hover?.()?.item).toBeUndefined();
			expect(term.rows()[submitRow]).toBe(submitRawBefore);
			expect(term.rows()[submitRow]!).not.toContain(selectedBgOpen);

			// Hovering an enabled dropdown option and the select trigger still highlights normally.
			const euRow = rowOf(term, "EU");
			mouse(term, "move", euRow, 6, "none");
			expect(term.backend.environment.hover?.()?.item).toBe("dropdown:1:1");
			expect(term.rows()[euRow]!).toContain(selectedBgOpen);

			mouse(term, "move", triggerRow, 6, "none");
			expect(term.backend.environment.hover?.()?.item).toBe("dropdown-toggle:1");
			expect(term.rows()[triggerRow]!).toContain(selectedBgOpen);

			// Clicking the uncovered folded field closes the dropdown without switching active field.
			click(term, envRow, 8);
			expect(model.dropdown()).toBeUndefined();
			expect(model.active()).toBe(1);

			// Re-open dropdown and click Submit: closes the dropdown without submitting.
			click(term, triggerRow, 6);
			expect(model.dropdown()).toBe(0);
			click(term, submitRow, submitCol);
			expect(model.dropdown()).toBeUndefined();
			expect(model.active()).toBe(1);
			expect(actions).toEqual([]);

			// Once closed, hovering folded field and Submit highlights them again.
			mouse(term, "move", envRow, 8, "none");
			expect(term.backend.environment.hover?.()?.act).toBe("open:0");
			expect(term.rows()[envRow]!).toContain(selectedBgOpen);

			mouse(term, "move", submitRow, submitCol, "none");
			expect(term.backend.environment.hover?.()?.act).toBe("submit");
			expect(term.rows()[submitRow]!).toContain(selectedBgOpen);
		} finally {
			term.dispose();
		}
	});

	it("resets wheel scroll when opening a select dropdown, avoids wheel deadzone on resize, and blocks truncated action clicks", () => {
		const theme = loadThemeSync("dark");
		const selectedBgOpen = bgOpen(theme, "selectedBg");
		const extraFields = Array.from(
			{ length: 10 },
			(_, i) => `<label>Extra Field ${i} <input type="text" name="f${i}"></label>`,
		).join("");
		const html = `
			<form>
				<label>Long Select Field Title
					<select name="sel">
						<option value="a" selected>Very long option label for truncation testing in narrow widths</option>
						<option value="b">Second option</option>
						<option value="c">Third option</option>
					</select>
				</label>
				${extraFields}
			</form>
		`;
		const actions: string[] = [];
		const termRows = signal(14);
		const model = new HtmlFormModel(
			parseHtmlForm(html),
			{
				onSubmit: () => actions.push("submit"),
				onCancel: () => actions.push("cancel"),
				onAction: id => actions.push(id),
				claimKeys: () => {
					model.focused.set(true);
				},
			},
			{ actions: [{ id: "longact", label: "VeryLongCustomAction" }] },
		);
		const term = createTestTerminal(() => ({ dock: <HtmlFormDialog model={model} terminalRows={termRows} /> }), {
			columns: 30,
			rows: 14,
			theme,
		});
		try {
			term.focus(term.surface.dock()[0]!);
			term.render();

			// Hovering a select trigger when narrow enough to truncate preserves selectedBg across \x1b[0m.
			term.resize(14, 14);
			term.render();
			const narrowTriggerRow = rowOf(term, "‹");
			mouse(term, "move", narrowTriggerRow, 4, "none");
			expect(term.rows()[narrowTriggerRow]!).toContain(`\x1b[0m${selectedBgOpen}`);
			term.resize(30, 14);
			term.render();
			const triggerRow = rowOf(term, "Very long");

			// Scroll down slightly, then click trigger: wheel scroll resets so dropdown is visible.
			mouse(term, "press", triggerRow, 6, "wheel-down");
			expect(model.painted!.offset).toBe(1);
			expect(model.freeScroll).toBe(true);
			const triggerAfterScroll = rowOf(term, "Very long");
			click(term, triggerAfterScroll, 6);
			expect(model.freeScroll).toBe(false);
			expect(model.scroll()).toBe(0);
			expect(model.dropdown()).toBe(0);
			expect(term.screen().join("\n")).toContain("Second option");
			click(term, rowOf(term, "Very long"), 6);
			expect(model.dropdown()).toBeUndefined();

			// Scroll all the way to the bottom where truncated action buttons sit; clicking the ellipsis does not fire truncated actions.
			for (let i = 0; i < 40; i++) mouse(term, "press", 3, 6, "wheel-down");
			const bottomOffset = model.painted!.offset;
			expect(bottomOffset).toBeGreaterThan(5);
			const btnRow = rowOf(term, "Submit");
			const btnLine = term.screen()[btnRow]!;
			expect(btnLine).toContain("…");
			click(term, btnRow, btnLine.indexOf("…"));
			expect(actions).toEqual([]);

			// Grow terminal height so maxOffset shrinks; a single wheel-up moves immediately with no deadzone.
			termRows.set(28);
			term.resize(50, 28);
			term.render();
			const paintedAtBottom = model.painted!.offset;
			expect(paintedAtBottom).toBeLessThan(bottomOffset);
			mouse(term, "press", 4, 6, "wheel-up");
			expect(model.painted!.offset).toBe(paintedAtBottom - 1);
		} finally {
			term.dispose();
		}
	});

	it("unhides html form bar in a tight dock on click", () => {
		const html = `<form><label>Name <input type="text" name="name"></label></form>`;
		let claimed = 0;
		const model = new HtmlFormModel(parseHtmlForm(html), {
			onSubmit: () => {},
			onCancel: () => {},
			claimKeys: () => {
				claimed += 1;
				model.focused.set(true);
			},
		});
		const term = createTestTerminal(() => ({ dock: <HtmlFormDialog model={model} terminalRows={() => 2} /> }), {
			columns: 50,
			rows: 2,
			theme: loadThemeSync("dark"),
		});
		try {
			model.hidden.set(true);
			term.render();
			const hiddenRow = rowOf(term, "hidden:");
			const claimedBeforeUnhide = claimed;
			click(term, hiddenRow, 4);
			expect(model.hidden()).toBe(false);
			expect(claimed).toBeGreaterThan(claimedBeforeUnhide);
		} finally {
			term.dispose();
		}
	});

	it("scrolls overflowing options with wheel and prevents click/wheel penetration into fullscreen transcript", () => {
		const options = Array.from(
			{ length: 18 },
			(_, i) => `<label><input type="radio" name="opt" value="v${i}"> Option ${i}</label>`,
		).join("");
		const html = `<form><fieldset><legend>Many</legend>${options}</fieldset></form>`;
		const transcript = Array.from({ length: 40 }, (_, i) => `transcript line ${i}`);
		const model = new HtmlFormModel(parseHtmlForm(html), {
			onSubmit: () => {},
			onCancel: () => {},
			claimKeys: () => model.focused.set(true),
		});
		const term = createTestTerminal(
			() => ({
				main: <rows lines={transcript} />,
				dock: <HtmlFormDialog model={model} terminalRows={() => 16} />,
			}),
			{ columns: 70, rows: 16, screen: () => "fullscreen", theme: loadThemeSync("dark") },
		);
		try {
			term.focus(term.surface.dock()[0]!);
			term.render();
			expect(term.backend.following).toBe(true);
			expect(term.screen().join("\n")).toContain("Option 0");
			expect(term.screen().join("\n")).not.toContain("Option 15");

			const optRow = rowOf(term, "Option 0");
			for (let i = 0; i < 10; i++) mouse(term, "press", optRow, 8, "wheel-down");
			expect(term.screen().join("\n")).toContain("Option 15");
			expect(term.backend.following).toBe(true);

			// Clicking Option 15 after scrolling selects it.
			click(term, rowOf(term, "Option 15"));
			expect(model.data().opt).toBe("v15");

			// Non-option click on border stays inside the form without affecting transcript.
			const borderRow = rowOf(term, "Ask");
			click(term, borderRow, 3);
			expect(term.backend.following).toBe(true);
		} finally {
			term.dispose();
		}
	});

	it("resets swipe deck countdown on hover, click, wheel, and tight-dock unhide", () => {
		const html = `<form><booldeck yes="Keep" no="Drop"><card name="a"><p>First card?</p></card><card name="b"><p>Second card?</p></card></booldeck></form>`;
		const transcript = Array.from({ length: 40 }, (_, i) => `transcript ${i}`);
		const timedOut: Record<string, unknown>[] = [];
		let claimed = 0;
		const clock = signal(1_000);
		const termRows = signal(22);
		const model = new SwipeDeckModel(parseHtmlForm(html), {
			onSubmit: () => {},
			onCancel: () => {},
			onTimeout: data => timedOut.push(data),
			claimKeys: () => {
				claimed += 1;
				model.focused.set(true);
			},
		});
		const term = createTestTerminal(
			() => ({
				main: <rows lines={transcript} />,
				dock: <SwipeDeckDialog model={model} terminalRows={termRows} timeout={5_000} now={clock} />,
			}),
			{ columns: 70, rows: 22, screen: () => "fullscreen", theme: loadThemeSync("dark") },
		);
		try {
			term.render();
			const keysRow = rowOf(term, "Keep");
			const keepCol = term.screen()[keysRow]!.indexOf("Keep");
			const keysRawBefore = term.rows()[keysRow]!;
			mouse(term, "move", keysRow, keepCol, "none");
			expect(term.rows()[keysRow]).not.toBe(keysRawBefore);

			clock.set(5_000);
			term.render();
			expect(timedOut).toEqual([]);
			const claimedBeforeBg = claimed;
			click(term, rowOf(term, "Ask"), 4);
			expect(claimed).toBe(claimedBeforeBg + 1);
			clock.set(9_000);
			term.render();
			expect(timedOut).toEqual([]);

			mouse(term, "press", keysRow, 10, "wheel-up");
			expect(term.backend.following).toBe(true);
			clock.set(13_000);
			term.render();
			expect(timedOut).toEqual([]);

			model.hidden.set(true);
			termRows.set(2);
			term.resize(70, 2);
			term.render();
			const hiddenRow = rowOf(term, "hidden:");
			const claimedBeforeUnhide = claimed;
			click(term, hiddenRow, 4);
			expect(model.hidden()).toBe(false);
			expect(claimed).toBe(claimedBeforeUnhide + 1);
			termRows.set(22);
			term.resize(70, 22);
			term.render();
			clock.set(17_000);
			term.render();
			expect(timedOut).toEqual([]);
		} finally {
			term.dispose();
		}
	});

	it("supports swipe deck verdict clicks and blocks truncated ellipsis clicks", () => {
		const html = `<form><booldeck yes="Keep" no="Drop"><card name="a"><p>First card?</p></card><card name="b"><p>Second card?</p></card></booldeck></form>`;
		const submitted: Record<string, unknown>[] = [];
		const model = new SwipeDeckModel(parseHtmlForm(html), {
			onSubmit: data => submitted.push(data),
			onCancel: () => {},
			claimKeys: () => model.focused.set(true),
		});
		const term = createTestTerminal(
			() => ({
				dock: <SwipeDeckDialog model={model} terminalRows={() => 22} />,
			}),
			{ columns: 20, rows: 22, theme: loadThemeSync("dark") },
		);
		try {
			term.render();
			const narrowKeysRow = term.screen().findIndex(line => line.includes("Drop") && line.includes("…"));
			expect(narrowKeysRow).toBeGreaterThanOrEqual(0);
			click(term, narrowKeysRow, term.screen()[narrowKeysRow]!.indexOf("…"));
			expect(model.verdicts()).toEqual([]);

			term.resize(70, 22);
			term.render();
			const skipRow = rowOf(term, "skip");
			click(term, skipRow, term.screen()[skipRow]!.indexOf("skip"));
			expect(model.verdicts()).toEqual(["skip"]);

			const undoRow = rowOf(term, "undo");
			click(term, undoRow, term.screen()[undoRow]!.indexOf("undo"));
			expect(model.verdicts()).toEqual([]);

			const yesRow = rowOf(term, "Keep");
			click(term, yesRow, term.screen()[yesRow]!.indexOf("Keep"));
			expect(model.verdicts()).toEqual(["yes"]);

			const dropRow = rowOf(term, "Drop");
			click(term, dropRow, term.screen()[dropRow]!.indexOf("Drop"));
			expect(model.verdicts()).toEqual(["yes", "no"]);

			const sendRow = rowOf(term, "send");
			click(term, sendRow, term.screen()[sendRow]!.indexOf("send"));
			expect(submitted).toEqual([{ a: true, b: false }]);
		} finally {
			term.dispose();
		}
	});
});
