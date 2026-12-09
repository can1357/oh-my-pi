/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { HookEditor, HookInput } from "../../../../src/ui/overlays/panels/hook-dialogs";
import { PlanReview } from "../../../../src/ui/overlays/panels/plan-review";
import { PlanReviewModel } from "../../../../src/ui/overlays/panels/plan-review-model";
import { PlanSave } from "../../../../src/ui/overlays/panels/plan-save";
import { SelectCard } from "../../../../src/ui/overlays/panels/select-card";
import { HookSelector } from "../../../../src/ui/overlays/pickers/hook-selector";
import { bgOpen } from "../../../../src/ui/styles/messages/fill";
import "../../../../src/ui/styles/panels/hook-dialogs";
import "../../../../src/ui/styles/panels/plan-review";
import "../../../../src/ui/styles/panels/plan-save";
import "../../../../src/ui/styles/panels/select-card";
import "../../../../src/ui/styles/pickers/hook";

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

describe("hook selector, select card, hook prompts, plan save, and plan review mouse support", () => {
	it("supports click, hover, slider arrows, and wheel skipping disabled items in HookSelector card mode", () => {
		const theme = loadThemeSync("dark");
		const cursorGlyph = theme.symbols.symbol("nav.cursor");
		const picked: string[] = [];
		const sliderChanges: number[] = [];
		const transcript = Array.from({ length: 40 }, (_, i) => `transcript ${i}`);

		const cardTerm = createTestTerminal(
			() => ({
				main: <rows lines={transcript} />,
				dock: (
					<HookSelector
						title="Confirm action"
						options={["Yes", "Disabled", "No"]}
						disabledIndices={[1]}
						inline
						slider={{
							caption: "Tier",
							index: 0,
							segments: [{ label: "fast" }, { label: "smart" }, { label: "max" }],
							onChange: index => sliderChanges.push(index),
						}}
						onSelect={label => picked.push(label)}
						onCancel={() => {}}
					/>
				),
			}),
			{ columns: 70, rows: 22, screen: () => "fullscreen", theme },
		);
		try {
			cardTerm.focus(cardTerm.surface.dock()[0]!);
			cardTerm.render();
			const yesRow = rowOf(cardTerm, "Yes");
			const noRow = rowOf(cardTerm, "No");
			expect(cardTerm.screen()[yesRow]).toContain(cursorGlyph);
			expect(cardTerm.screen()[noRow]).not.toContain(cursorGlyph);

			const beforeNo = cardTerm.rows()[noRow]!;
			mouse(cardTerm, "move", noRow, 8, "none");
			expect(cardTerm.rows()[noRow]).not.toBe(beforeNo);

			click(cardTerm, rowOf(cardTerm, "Disabled"));
			expect(picked).toEqual([]);

			const sliderRow = rowOf(cardTerm, "smart");
			click(cardTerm, sliderRow, cardTerm.screen()[sliderRow]!.indexOf("▸"));
			expect(sliderChanges).toEqual([1]);
			click(cardTerm, sliderRow, cardTerm.screen()[sliderRow]!.indexOf("max"));
			expect(sliderChanges).toEqual([1, 2]);
			click(cardTerm, sliderRow, cardTerm.screen()[sliderRow]!.indexOf("◂"));
			expect(sliderChanges).toEqual([1, 2, 1]);

			mouse(cardTerm, "press", noRow, 8, "wheel-down");
			expect(cardTerm.backend.following).toBe(true);
			expect(cardTerm.screen()[noRow]).toContain(cursorGlyph);
			expect(cardTerm.screen()[yesRow]).not.toContain(cursorGlyph);

			mouse(cardTerm, "press", noRow, 8, "wheel-up");
			expect(cardTerm.screen()[yesRow]).toContain(cursorGlyph);
			expect(cardTerm.screen()[noRow]).not.toContain(cursorGlyph);

			mouse(cardTerm, "press", noRow, 8, "wheel-down");
			expect(cardTerm.screen()[noRow]).toContain(cursorGlyph);
			cardTerm.press("enter");
			cardTerm.render();
			expect(picked).toEqual(["No"]);

			click(cardTerm, yesRow);
			expect(picked).toEqual(["No", "Yes"]);
		} finally {
			cardTerm.dispose();
		}
	});

	it("skips disabled items on wheel, ignores disabled clicks, and blocks penetration in HookSelector picker mode", () => {
		const theme = loadThemeSync("dark");
		const cursorGlyph = theme.symbols.symbol("nav.cursor");
		const transcript = Array.from({ length: 40 }, (_, i) => `transcript ${i}`);
		const pickerPicked: string[] = [];
		const copied: string[] = [];
		const pickerTerm = createTestTerminal(
			() => ({
				main: <rows lines={transcript} />,
				dock: (
					<HookSelector
						title="Choose"
						options={["First", "Blocked", "Third"]}
						disabledIndices={[1]}
						onSelect={label => pickerPicked.push(label)}
						onCancel={() => {}}
					/>
				),
			}),
			{
				columns: 70,
				rows: 22,
				screen: () => "fullscreen",
				copySelection: text => copied.push(text),
				theme,
			},
		);
		try {
			pickerTerm.render();
			const firstRow = rowOf(pickerTerm, "First");
			const blockedRow = rowOf(pickerTerm, "Blocked");
			const thirdRow = rowOf(pickerTerm, "Third");
			expect(pickerTerm.screen()[firstRow]).toContain(cursorGlyph);

			// Clicking a disabled row in HookSelector picker mode does not highlight or pick it.
			click(pickerTerm, blockedRow);
			expect(pickerTerm.screen()[firstRow]).toContain(cursorGlyph);
			expect(pickerPicked).toEqual([]);

			// Non-item drag/press over the HookSelector picker frame blocks penetration.
			const titleRow = rowOf(pickerTerm, "Choose");
			mouse(pickerTerm, "press", titleRow, 4, "left");
			mouse(pickerTerm, "drag", titleRow, 16, "left");
			mouse(pickerTerm, "release", titleRow, 16, "left");
			expect(copied).toEqual([]);
			expect(pickerTerm.backend.copySelection()).toBe(false);

			// Wheel down skips Blocked and lands on Third without scrolling transcript; clicking Third activates it.
			mouse(pickerTerm, "press", firstRow, 8, "wheel-down");
			expect(pickerTerm.backend.following).toBe(true);
			expect(pickerTerm.screen()[thirdRow]).toContain(cursorGlyph);
			click(pickerTerm, thirdRow);
			expect(pickerPicked).toEqual(["Third"]);
		} finally {
			pickerTerm.dispose();
		}
	});

	it("preserves selectedBg across hex swatch resets and compact truncated descriptions in HookSelector", () => {
		const theme = loadThemeSync("dark");
		const selectedBgOpen = bgOpen(theme, "selectedBg");
		const ellipsis = theme.symbols.ellipsis;
		const term = createTestTerminal(
			() => ({
				dock: (
					<HookSelector
						title="Pick color"
						maxVisible={4}
						options={[
							{
								label: "Primary #ff00aa tail",
								description: "word ".repeat(30).trim(),
							},
							{
								label: "Secondary #00aaff end",
								description: "detail ".repeat(30).trim(),
							},
						]}
						onSelect={() => {}}
						onCancel={() => {}}
					/>
				),
			}),
			{ columns: 42, rows: 16, theme },
		);
		try {
			term.render();
			const primaryRow = rowOf(term, "Primary");
			const primaryRaw = term.rows()[primaryRow]!;
			expect(primaryRaw).toContain("#ff00aa");
			expect(primaryRaw).toContain(`\x1b[49m${selectedBgOpen}`);
			expect(primaryRaw.indexOf(`\x1b[49m${selectedBgOpen}`)).toBeLessThan(primaryRaw.indexOf("tail"));

			const descRow = rowOf(term, ellipsis);
			const descRaw = term.rows()[descRow]!;
			expect(descRaw).toContain(`\x1b[0m${selectedBgOpen}${ellipsis}`);

			const secondaryRow = rowOf(term, "Secondary");
			const beforeHover = term.rows()[secondaryRow]!;
			mouse(term, "move", secondaryRow, 8, "none");
			const hoveredRaw = term.rows()[secondaryRow]!;
			expect(hoveredRaw).not.toBe(beforeHover);
			expect(hoveredRaw).toContain("#00aaff");
			expect(hoveredRaw).toContain(`\x1b[49m${selectedBgOpen}`);
			expect(hoveredRaw.indexOf(`\x1b[49m${selectedBgOpen}`)).toBeLessThan(hoveredRaw.indexOf("end"));
		} finally {
			term.dispose();
		}
	});

	it("supports hover, wheel scrolling, and drag anti-penetration in SelectCard, and focuses input in input-only omp.overlay cards", () => {
		const theme = loadThemeSync("dark");
		const selectedBgOpen = bgOpen(theme, "selectedBg");
		const transcript = Array.from({ length: 40 }, (_, i) => `transcript ${i}`);
		const picked: string[] = [];
		const selectCopied: string[] = [];
		const items = Array.from({ length: 12 }, (_, i) => ({
			value: `v${i}`,
			label: `Item ${i} with a long label that truncates cleanly`,
		}));
		const selectTerm = createTestTerminal(
			() => ({
				main: <rows lines={transcript} />,
				dock: (
					<SelectCard
						title="Debug menu"
						items={items}
						maxVisible={4}
						onPick={v => picked.push(v)}
						onCancel={() => {}}
					/>
				),
			}),
			{
				columns: 36,
				rows: 16,
				screen: () => "fullscreen",
				copySelection: text => selectCopied.push(text),
				theme,
			},
		);
		try {
			selectTerm.render();
			const item0Row = rowOf(selectTerm, "Item 0");
			const item1Row = rowOf(selectTerm, "Item 1");
			mouse(selectTerm, "move", item0Row, 6, "none");
			const hoveredItem0 = selectTerm.rows()[item0Row]!;
			expect(hoveredItem0).toContain(selectedBgOpen);
			expect(hoveredItem0).not.toMatch(/\x1b\[(?:0|49)m(?! \x1b\[38;)/);

			const before = selectTerm.rows()[item1Row]!;
			mouse(selectTerm, "move", item1Row, 6, "none");
			const hoveredRaw = selectTerm.rows()[item1Row]!;
			expect(hoveredRaw).not.toBe(before);
			expect(hoveredRaw).toContain(selectedBgOpen);

			const selectTitleRow = rowOf(selectTerm, "Debug menu");
			mouse(selectTerm, "press", selectTitleRow, 4, "left");
			mouse(selectTerm, "drag", item1Row, 18, "left");
			mouse(selectTerm, "release", item1Row, 18, "left");
			expect(selectCopied).toEqual([]);
			expect(selectTerm.backend.copySelection()).toBe(false);

			for (let i = 0; i < 6; i++) mouse(selectTerm, "press", item1Row, 6, "wheel-down");
			expect(selectTerm.screen().join("\n")).toContain("Item 6");
			expect(selectTerm.backend.following).toBe(true);

			click(selectTerm, rowOf(selectTerm, "Item 6"));
			expect(picked).toEqual(["v6"]);
		} finally {
			selectTerm.dispose();
		}

		// An omp.overlay card without a list (e.g., Rename Session) focuses its input on click.
		const renameTerm = createTestTerminal(
			() => ({
				dock: (
					<card head="Rename Session" role="omp.overlay">
						<col gap="sm" role="omp.form.field">
							<text spans={[{ t: "Rename session", s: "strong" }]} />
							<input text="old-name" cursor={8} prompt="> " />
						</col>
					</card>
				),
			}),
			{ columns: 50, rows: 12, theme },
		);
		try {
			renameTerm.render();
			expect(renameTerm.surface.focused()).toBeNull();
			click(renameTerm, rowOf(renameTerm, "Rename Session"), 4);
			expect(renameTerm.surface.focused()?.kind).toBe("input");
		} finally {
			renameTerm.dispose();
		}
	});

	it("blocks penetration and focuses fields on click in HookInput, HookEditor, and PlanSave", () => {
		const theme = loadThemeSync("dark");
		const transcript = Array.from({ length: 40 }, (_, i) => `transcript ${i}`);

		const inputCopied: string[] = [];
		const inputTerm = createTestTerminal(
			() => ({
				main: <rows lines={transcript} />,
				dock: <HookInput title="Enter token" onSubmit={() => {}} onCancel={() => {}} />,
			}),
			{
				columns: 60,
				rows: 16,
				screen: () => "fullscreen",
				copySelection: text => inputCopied.push(text),
				theme,
			},
		);
		try {
			inputTerm.render();
			const titleRow = rowOf(inputTerm, "Enter token");
			mouse(inputTerm, "press", titleRow, 6, "wheel-up");
			expect(inputTerm.backend.following).toBe(true);
			mouse(inputTerm, "press", titleRow, 4, "left");
			mouse(inputTerm, "drag", titleRow + 2, 16, "left");
			mouse(inputTerm, "release", titleRow + 2, 16, "left");
			expect(inputCopied).toEqual([]);
			expect(inputTerm.backend.copySelection()).toBe(false);
			click(inputTerm, titleRow + 2, 6);
			expect(inputTerm.surface.focused()?.kind).toBe("input");
		} finally {
			inputTerm.dispose();
		}

		const editorCopied: string[] = [];
		const editorTerm = createTestTerminal(
			() => ({
				main: <rows lines={transcript} />,
				dock: <HookEditor title="Custom answer" onSubmit={() => {}} onCancel={() => {}} />,
			}),
			{
				columns: 60,
				rows: 16,
				screen: () => "fullscreen",
				copySelection: text => editorCopied.push(text),
				theme,
			},
		);
		try {
			editorTerm.render();
			const titleRow = rowOf(editorTerm, "Custom answer");
			mouse(editorTerm, "press", titleRow, 6, "wheel-up");
			expect(editorTerm.backend.following).toBe(true);
			mouse(editorTerm, "press", titleRow, 4, "left");
			mouse(editorTerm, "drag", titleRow + 2, 16, "left");
			mouse(editorTerm, "release", titleRow + 2, 16, "left");
			expect(editorCopied).toEqual([]);
			expect(editorTerm.backend.copySelection()).toBe(false);
			click(editorTerm, titleRow + 2, 6);
			expect(editorTerm.surface.focused()?.kind).toBe("editor");
		} finally {
			editorTerm.dispose();
		}

		const planSaveCopied: string[] = [];
		const savedPaths: Array<{ path: string } | undefined> = [];
		const planSaveTerm = createTestTerminal(
			() => ({
				main: <rows lines={transcript} />,
				dock: <PlanSave suggestedPath={() => "PLAN.md"} onDone={result => savedPaths.push(result)} />,
			}),
			{
				columns: 60,
				rows: 16,
				screen: () => "fullscreen",
				copySelection: text => planSaveCopied.push(text),
				theme,
			},
		);
		try {
			planSaveTerm.render();
			expect(planSaveTerm.surface.focused()).toBeNull();
			const saveTitleRow = rowOf(planSaveTerm, "Save plan");
			mouse(planSaveTerm, "press", saveTitleRow, 6, "wheel-up");
			expect(planSaveTerm.backend.following).toBe(true);
			mouse(planSaveTerm, "press", saveTitleRow, 4, "left");
			mouse(planSaveTerm, "drag", saveTitleRow + 2, 16, "left");
			mouse(planSaveTerm, "release", saveTitleRow + 2, 16, "left");
			expect(planSaveCopied).toEqual([]);
			expect(planSaveTerm.backend.copySelection()).toBe(false);

			click(planSaveTerm, saveTitleRow + 1, 8);
			expect(planSaveTerm.surface.focused()?.kind).toBe("input");
			planSaveTerm.type("docs/plan.md");
			planSaveTerm.press("enter");
			planSaveTerm.render();
			expect(savedPaths).toEqual([{ path: "docs/plan.md" }]);
		} finally {
			planSaveTerm.dispose();
		}
	});

	it("supports clicking model slider arrows/segments, narrow truncation guards, and options in PlanReview", () => {
		const theme = loadThemeSync("dark");
		const picked: string[] = [];
		const sliderPicked: number[] = [];
		const size = { columns: 80, rows: 24 };
		const model = new PlanReviewModel(
			"# My Plan\n\n## Step 1\nDo work.\n\n## Step 2\nVerify.",
			{
				promptTitle: "Approve plan?",
				options: [
					{ id: "execute", label: "Approve and execute" },
					{ id: "keep", label: "Approve and keep context" },
				],
				slider: {
					caption: "Model",
					index: 0,
					segments: [
						{ label: "fast", detail: "Small" },
						{ label: "smart", detail: "Large" },
						{ label: "reasoning-max", detail: "Deep" },
						{ label: "ultra-extended", detail: "Largest" },
					],
					onChange: index => sliderPicked.push(index),
				},
				cancelKey: "escape",
			},
			{ onPick: id => picked.push(id), onCancel: () => {} },
			{ theme: () => theme, size: () => size },
		);
		const term = createTestTerminal(
			() => ({
				layer: (
					<overlay modal size="full">
						<PlanReview model={model} />
					</overlay>
				),
			}),
			{ columns: 80, rows: 24, theme },
		);
		try {
			term.render();
			const sliderRow = rowOf(term, "smart");
			click(term, sliderRow, term.screen()[sliderRow]!.indexOf("▸"));
			expect(model.sliderIndex).toBe(1);
			click(term, sliderRow, term.screen()[sliderRow]!.indexOf("reasoning-max"));
			expect(model.sliderIndex).toBe(2);
			click(term, sliderRow, term.screen()[sliderRow]!.indexOf("◂"));
			expect(model.sliderIndex).toBe(1);
			expect(sliderPicked).toEqual([1, 2, 1]);

			// In a narrow terminal where the slider line truncates with an ellipsis, clicking the ellipsis or right border does not switch tiers.
			size.columns = 34;
			term.resize(34, 24);
			term.render();
			const narrowSliderRow = rowOf(term, "Model");
			const narrowLine = term.screen()[narrowSliderRow]!;
			expect(narrowLine).toContain("…");
			const ellipsisCol = narrowLine.indexOf("…");
			const changesBeforeNarrow = sliderPicked.length;
			click(term, narrowSliderRow, ellipsisCol);
			click(term, narrowSliderRow, 33);
			expect(model.sliderIndex).toBe(1);
			expect(sliderPicked.length).toBe(changesBeforeNarrow);
			// Clicking visible ◂ still works even when the right end is truncated.
			click(term, narrowSliderRow, narrowLine.indexOf("◂"));
			expect(model.sliderIndex).toBe(0);

			// Restore width, hover and click option.
			size.columns = 80;
			term.resize(80, 24);
			term.render();
			const keepRow = rowOf(term, "Approve and keep context");
			mouse(term, "move", keepRow, 8, "none");
			expect(model.hovered).toBe(1);
			click(term, keepRow, 8);
			expect(picked).toEqual(["keep"]);
		} finally {
			term.dispose();
		}
	});
});
