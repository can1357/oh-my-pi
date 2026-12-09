/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type {
	ExtensionAskDialogQuestion,
	ExtensionAskDialogResult,
} from "../../../../src/modes/view-model/overlays/ask-dialog";
import { AskDialog, AskDialogModel, OTHER_OPTION } from "../../../../src/ui/overlays/panels/ask-dialog";
import { HookEditor } from "../../../../src/ui/overlays/panels/hook-dialogs";
import { bgOpen } from "../../../../src/ui/styles/messages/fill";
import "../../../../src/ui/styles/panels/ask-dialog";
import "../../../../src/ui/styles/panels/hook-dialogs";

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

describe("ask dialog mouse support", () => {
	it("highlights hovered rows, toggles multi-select checkboxes, and handles folded questions and pills", async () => {
		const submitted: ExtensionAskDialogResult[] = [];
		const prompts: string[] = [];
		let claimed = 0;
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Pick multiple",
				multi: true,
				options: [{ label: "Alpha" }, { label: "Beta" }, { label: "Gamma" }],
			},
			{
				id: "q2",
				question: "Final step?",
				options: [{ label: "Ship" }, { label: "Hold" }],
			},
		];
		const model = new AskDialogModel(
			questions,
			{
				onSubmit: result => submitted.push(result),
				onCancel: () => {},
				onPrompt: async prompt => {
					prompts.push(prompt.title);
					return "typed custom";
				},
			},
			{
				claimKeys: () => {
					claimed += 1;
				},
				terminalRows: () => 28,
			},
		);
		const term = createTestTerminal(() => ({ dock: <AskDialog model={model} /> }), {
			columns: 80,
			rows: 24,
			theme: loadThemeSync("dark"),
		});
		try {
			term.render();
			const betaRow = rowOf(term, "Beta");
			const before = term.rows()[betaRow]!;
			mouse(term, "move", betaRow, 8, "none");
			expect(term.rows()[betaRow]).not.toBe(before);
			mouse(term, "move", 0, 2, "none");
			expect(term.rows()[betaRow]).toBe(before);

			click(term, rowOf(term, "Alpha"));
			click(term, rowOf(term, "Gamma"));
			expect([...model.states[0]!.selected]).toEqual(["Alpha", "Gamma"]);
			expect(submitted).toEqual([]);
			expect(claimed).toBeGreaterThanOrEqual(2);

			click(term, rowOf(term, "Alpha"));
			expect([...model.states[0]!.selected]).toEqual(["Gamma"]);

			click(term, rowOf(term, OTHER_OPTION));
			await Bun.sleep(5);
			expect(prompts).toEqual(["Custom answer"]);
			expect(model.states[0]!.customInput).toBe("typed custom");
			expect(model.current).toBe(1);

			click(term, rowOf(term, "Pick multiple"));
			expect(model.current).toBe(0);

			const holdRow = rowOf(term, "Hold");
			click(term, holdRow, term.screen()[holdRow]!.indexOf("Hold"));
			expect(model.current).toBe(0);
			expect([...model.states[1]!.selected]).toEqual(["Hold"]);

			click(term, rowOf(term, "Final step?"));
			expect(model.current).toBe(1);
			click(term, rowOf(term, "Ship"));
			expect(submitted).toHaveLength(1);
			const first = submitted[0]!;
			expect(first.kind).toBe("submit");
			if (first.kind === "submit") {
				expect(first.results[0]!.selectedOptions).toEqual(["Gamma"]);
				expect(first.results[0]!.customInput).toBe("typed custom");
				expect(first.results[1]!.selectedOptions).toEqual(["Ship"]);
			}
		} finally {
			term.dispose();
		}
	});

	it("suppresses hover highlights and ignores clicks after the model closes", () => {
		let claimed = 0;
		const model = new AskDialogModel(
			[
				{ id: "q1", question: "Pick one", options: [{ label: "Alpha" }, { label: "Beta" }] },
				{ id: "q2", question: "Second?", options: [{ label: "Ship" }, { label: "Hold" }] },
			],
			{ onSubmit: () => {}, onCancel: () => {}, onPrompt: async () => undefined },
			{
				claimKeys: () => {
					claimed += 1;
				},
				terminalRows: () => 24,
			},
		);
		const term = createTestTerminal(() => ({ dock: <AskDialog model={model} /> }), {
			columns: 80,
			rows: 24,
			theme: loadThemeSync("dark"),
		});
		try {
			term.render();
			click(term, rowOf(term, "Alpha"));
			click(term, rowOf(term, "Ship"));
			expect(model.closed).toBe(true);

			const selectedBgOpen = bgOpen(loadThemeSync("dark"), "selectedBg");
			const closedHoldRow = rowOf(term, "Hold");
			const closedHoldBefore = term.rows()[closedHoldRow]!;
			const closedFoldRow = rowOf(term, "Pick one");
			const closedFoldBefore = term.rows()[closedFoldRow]!;
			mouse(term, "move", closedHoldRow, 8, "none");
			expect(term.rows()[closedHoldRow]).toBe(closedHoldBefore);
			expect(term.rows()[closedHoldRow]!).not.toContain(selectedBgOpen);
			mouse(term, "move", closedFoldRow, 8, "none");
			expect(term.rows()[closedFoldRow]).toBe(closedFoldBefore);
			expect(term.rows()[closedFoldRow]!).not.toContain(selectedBgOpen);

			const claimedAfterClose = claimed;
			click(term, 1, 4);
			expect(claimed).toBe(claimedAfterClose);
		} finally {
			term.dispose();
		}
	});

	it("preserves hover selectedBg fill across swatch resets and toggles Ctrl+O expand on click", () => {
		const theme = loadThemeSync("dark");
		const selectedBgOpen = bgOpen(theme, "selectedBg");
		const longQuestion = Array.from(
			{ length: 6 },
			(_, i) => `Long question line ${i} with enough words to wrap cleanly.`,
		).join(" ");
		const longDesc =
			"Line one of description with details. Line two of description with details. Line three of description overflowing past two rows. Line four extra details.";
		const options = [
			{ label: "First option #ff00aa", description: longDesc },
			...Array.from({ length: 6 }, (_, i) => ({
				label: `Option ${i + 2}`,
				description: `Description ${i + 2} ${"word ".repeat(14)}`,
			})),
		];
		const model = new AskDialogModel(
			[{ id: "long", question: longQuestion, options }],
			{ onSubmit: () => {}, onCancel: () => {}, onPrompt: async () => undefined },
			{ terminalRows: () => 18 },
		);
		const term = createTestTerminal(() => ({ dock: <AskDialog model={model} /> }), {
			columns: 44,
			rows: 18,
			theme,
		});
		try {
			term.render();
			expect(model.revealable).toBe(true);
			expect(model.expanded).toBe(false);

			const optRow = rowOf(term, "First option");
			mouse(term, "move", optRow, 6, "none");
			expect(term.rows()[optRow]!).toContain(`\x1b[49m${selectedBgOpen}`);
			expect(term.rows()[optRow + 1]!).toContain(selectedBgOpen);

			const expandRow = rowOf(term, "expand");
			click(term, expandRow, term.screen()[expandRow]!.indexOf("expand"));
			expect(model.expanded).toBe(true);
			expect(term.screen().join("\n")).toContain("collapse");

			const collapseRow = rowOf(term, "collapse");
			click(term, collapseRow, term.screen()[collapseRow]!.indexOf("collapse"));
			expect(model.expanded).toBe(false);
		} finally {
			term.dispose();
		}
	});

	it("avoids wheel deadzone after collapsing expanded descriptions", () => {
		const longQuestion = Array.from(
			{ length: 6 },
			(_, i) => `Long question line ${i} with enough words to wrap cleanly.`,
		).join(" ");
		const options = Array.from({ length: 7 }, (_, i) => ({
			label: `Option ${i + 1}`,
			description: `Description ${i + 1} ${"word ".repeat(16)}`,
		}));
		const model = new AskDialogModel(
			[{ id: "long", question: longQuestion, options }],
			{ onSubmit: () => {}, onCancel: () => {}, onPrompt: async () => undefined },
			{ terminalRows: () => 18 },
		);
		const term = createTestTerminal(() => ({ dock: <AskDialog model={model} /> }), {
			columns: 44,
			rows: 18,
			theme: loadThemeSync("dark"),
		});
		try {
			term.render();
			const expandRow = rowOf(term, "expand");
			click(term, expandRow, term.screen()[expandRow]!.indexOf("expand"));
			expect(model.expanded).toBe(true);

			for (let i = 0; i < 20; i++) mouse(term, "press", expandRow + 1, 6, "wheel-down");
			const expandedOffset = model.scrollOffset;
			expect(expandedOffset).toBeGreaterThan(5);

			model.expanded = false;
			model.touch();
			term.render();
			const collapsedMax = model.scrollOffset;
			expect(collapsedMax).toBeLessThan(expandedOffset);

			const bodyRow = rowOf(term, "Ask") + 2;
			mouse(term, "press", bodyRow, 6, "wheel-up");
			expect(model.scrollOffset).toBe(collapsedMax - 1);
		} finally {
			term.dispose();
		}
	});

	it("does not steal focus or mutate state when clicked while an Other/Note prompt editor is active", async () => {
		const promptActive = signal(false);
		let resolvePrompt: ((value: string | undefined) => void) | undefined;
		let claimed = 0;
		const longQuestion = Array.from(
			{ length: 6 },
			(_, i) => `Detailed prompt sentence ${i} wrapping multiple rows.`,
		).join(" ");
		const model = new AskDialogModel(
			[
				{ id: "q1", question: longQuestion, options: [{ label: "Alpha" }, { label: "Beta" }] },
				{ id: "q2", question: "Second question", options: [{ label: "Done" }] },
			],
			{
				onSubmit: () => {},
				onCancel: () => {},
				onPrompt: () => {
					const { promise, resolve } = Promise.withResolvers<string | undefined>();
					resolvePrompt = resolve;
					promptActive.set(true);
					return promise;
				},
			},
			{
				claimKeys: () => {
					claimed += 1;
					const askNode = term.surface.dock()[0];
					if (askNode) term.focus(askNode);
				},
				terminalRows: () => 26,
			},
		);
		const term = createTestTerminal(
			() => ({
				dock: [
					<AskDialog model={model} />,
					<col>
						{() =>
							promptActive() ? (
								<HookEditor
									title="Custom answer"
									options={{ promptStyle: true }}
									onSubmit={text => {
										promptActive.set(false);
										resolvePrompt?.(text);
									}}
									onCancel={() => {
										promptActive.set(false);
										resolvePrompt?.(undefined);
									}}
								/>
							) : null
						}
					</col>,
				],
			}),
			{ columns: 70, rows: 26, theme: loadThemeSync("dark") },
		);
		try {
			term.render();
			// Clicking Other opens the sibling HookEditor in the dock.
			const selectedBgOpen = bgOpen(loadThemeSync("dark"), "selectedBg");
			click(term, rowOf(term, OTHER_OPTION));
			term.render();
			expect(promptActive()).toBe(true);
			expect(model.promptActive).toBe(true);

			// Host focuses the HookEditor's editor node (matching ExtensionUiController).
			const hookEditorNode = term.surface.dock()[1]!;
			const findEditor = (node: typeof hookEditorNode): typeof hookEditorNode | undefined => {
				if (node.kind === "editor") return node;
				for (const child of node.children()) {
					const hit = findEditor(child);
					if (hit) return hit;
				}
				return undefined;
			};
			const editorNode = findEditor(hookEditorNode)!;
			expect(editorNode).toBeDefined();
			term.focus(editorNode);
			term.render();

			// Hovering AskDialog rows, expand hint, or folded question while promptActive renders no hover highlight.
			const otherRow = rowOf(term, OTHER_OPTION);
			expect(term.rows()[otherRow]!).not.toContain(selectedBgOpen);
			const alphaRow = rowOf(term, "Alpha");
			const alphaBefore = term.rows()[alphaRow]!;
			const expandRow = rowOf(term, "expand");
			const expandBefore = term.rows()[expandRow]!;
			const secondRow = rowOf(term, "Second question");
			const secondBefore = term.rows()[secondRow]!;

			mouse(term, "move", alphaRow, 8, "none");
			expect(term.rows()[alphaRow]).toBe(alphaBefore);
			expect(term.rows()[alphaRow]!).not.toContain(selectedBgOpen);
			mouse(term, "move", expandRow, term.screen()[expandRow]!.indexOf("expand"), "none");
			expect(term.rows()[expandRow]).toBe(expandBefore);
			expect(term.rows()[expandRow]!).not.toContain(selectedBgOpen);
			mouse(term, "move", secondRow, 6, "none");
			expect(term.rows()[secondRow]).toBe(secondBefore);
			expect(term.rows()[secondRow]!).not.toContain(selectedBgOpen);

			const claimedBefore = claimed;
			const expandedBefore = model.expanded;
			// Clicking AskDialog border, expand hint, option row, folded question, or wheel must not steal focus or mutate state.
			click(term, rowOf(term, "Ask"), 3);
			click(term, expandRow, term.screen()[expandRow]!.indexOf("expand"));
			click(term, alphaRow, 8);
			click(term, secondRow, 6);
			mouse(term, "press", expandRow, 6, "wheel-down");

			expect(claimed).toBe(claimedBefore);
			expect(model.expanded).toBe(expandedBefore);
			expect(model.current).toBe(0);
			expect([...model.states[0]!.selected]).toEqual([]);
			expect(term.surface.focused()).toBe(editorNode);

			// Keyboard input still goes directly to HookEditor and submits customInput.
			term.type("from hook editor");
			term.press("enter");
			await Bun.sleep(5);
			term.render();
			expect(promptActive()).toBe(false);
			expect(model.promptActive).toBe(false);
			expect(model.states[0]!.customInput).toBe("from hook editor");

			// Once the prompt closes, hovering AskDialog highlights rows again.
			const doneRow = rowOf(term, "Done");
			mouse(term, "move", doneRow, 8, "none");
			expect(term.rows()[doneRow]!).toContain(selectedBgOpen);
		} finally {
			term.dispose();
		}
	});

	it("scrolls overflowing options with wheel, unhides collapsed bar on click, and blocks fullscreen transcript penetration", () => {
		const transcript = Array.from({ length: 40 }, (_, i) => `transcript row ${i}`);
		const options = Array.from({ length: 16 }, (_, i) => ({ label: `Choice ${i}` }));
		const model = new AskDialogModel(
			[{ id: "many", question: "Pick one", options }],
			{ onSubmit: () => {}, onCancel: () => {}, onPrompt: async () => undefined },
			{ terminalRows: () => 18 },
		);
		const term = createTestTerminal(
			() => ({
				main: <rows lines={transcript} />,
				dock: <AskDialog model={model} />,
			}),
			{
				columns: 70,
				rows: 18,
				screen: () => "fullscreen",
				theme: loadThemeSync("dark"),
			},
		);
		try {
			term.render();
			expect(term.backend.following).toBe(true);
			const initialScroll = model.scrollOffset;
			const choiceRow = rowOf(term, "Choice 0");
			mouse(term, "press", choiceRow, 8, "wheel-down");
			mouse(term, "press", choiceRow, 8, "wheel-down");
			expect(model.scrollOffset).toBeGreaterThan(initialScroll);
			// Wheel over the ask card did not scroll the fullscreen transcript behind it.
			expect(term.backend.following).toBe(true);

			// Clicking the border or question title consumes the click without starting transcript selection.
			const titleRow = rowOf(term, "Ask");
			click(term, titleRow, 3);
			expect(term.backend.following).toBe(true);

			// Hidden bar unhides on click.
			model.hidden = true;
			model.touch();
			term.render();
			const hiddenRow = rowOf(term, "Ask hidden:");
			click(term, hiddenRow, 4);
			expect(model.hidden).toBe(false);
		} finally {
			term.dispose();
		}
	});
});
